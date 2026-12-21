import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../../src/env";
import { callerKey, twilioSignature, verifyWsToken } from "../../src/twilio";
import { voiceWebhook } from "../../src/webhook";

/** Just enough D1 for the webhook: the usage counters and the callers lookup. */
class FakeD1 {
  usage = new Map<string, number>();
  callers = new Map<string, Record<string, unknown>>();
  callerReads = 0;
  island: { kind: string; n: number; at: number }[] = [];
  prepare(sql: string) {
    const db = this;
    return {
      bind(...args: unknown[]) {
        return {
          async all<T>(): Promise<{ results: T[] }> {
            if (!sql.includes("FROM island_events")) throw new Error(`unexpected SQL: ${sql}`);
            const sums = new Map<string, number>();
            for (const e of db.island) if (e.at > Number(args[0])) sums.set(e.kind, (sums.get(e.kind) ?? 0) + e.n);
            return { results: [...sums].map(([kind, n]) => ({ kind, n }) as T) };
          },
          async first<T>(): Promise<T | null> {
            if (sql.startsWith("INSERT INTO usage")) {
              const k = `${args[0]}|${args[1]}`;
              const n = (db.usage.get(k) ?? 0) + Number(args[2]);
              db.usage.set(k, n);
              return { n } as T;
            }
            if (sql.startsWith("SELECT n FROM usage")) {
              const n = db.usage.get(`${args[0]}|${args[1]}`);
              return n === undefined ? null : ({ n } as T);
            }
            if (sql.includes("FROM callers")) {
              db.callerReads++;
              return (db.callers.get(String(args[0])) as T) ?? null;
            }
            throw new Error(`unexpected SQL: ${sql}`);
          },
        };
      },
    };
  }
  count(key: string): number {
    const day = new Date().toISOString().slice(0, 10);
    return this.usage.get(`${day}|${key}`) ?? 0;
  }
}

const URL_ = "https://merrow.example/twiml";
const SIM_URL = "https://merrow.example/sim/twiml";
const ASHA = "+15550100001";
const AUTH = "twilio-auth-token";

let db: FakeD1;
let ashaKey: string;
/** Other callers the fake live island reports as on the line. */
let others = 0;
const fakeIsland = {
  idFromName: () => "merrow",
  get: () => ({ count: async () => others }),
} as unknown as Env["ISLAND"];
function env(over: Partial<Env> = {}): Env {
  return {
    DB: db as unknown as D1Database,
    CALLS: {} as Env["CALLS"],
    ISLAND: fakeIsland,
    MODEL: "m",
    FALLBACK_MODEL: "f",
    TTS_PROVIDER: "ElevenLabs",
    VOICE: "v",
    LANGUAGE: "en-US",
    MAX_CALLS_PER_CALLER: "3",
    MAX_CALLS_GLOBAL: "5",
    MAX_CALLS_UNVERIFIED: "4",
    MAX_CALLS_SIM: "2",
    SIM_NEURON_BUDGET: "100",
    NEURON_BUDGET: "1000",
    NEURON_SOFT_BUDGET: "800",
    SILENCE_MS: "8000",
    WRAP_TURNS: "8",
    MAX_CALL_SECONDS: "300",
    WS_SECRET: "ws-secret",
    HASH_SALT: "salt",
    ...over,
  };
}

async function post(e: Env, params: Record<string, string>, opts: { sign?: string; url?: string } = {}) {
  const url = opts.url ?? URL_;
  const headers: Record<string, string> = {};
  if (opts.sign) headers["X-Twilio-Signature"] = await twilioSignature(opts.sign, url, params);
  const req = new Request(url, { method: "POST", body: new URLSearchParams(params), headers });
  return voiceWebhook(req, e, new URL(url), url === SIM_URL ? "sim" : "twilio");
}

const call = (from = ASHA) => ({ CallSid: `CA${"a".repeat(32)}`, From: from, To: "+15550109999" });

/** Response body with XML entities decoded (non-consuming). */
async function body(res: Response): Promise<string> {
  return (await res.clone().text())
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

async function claims(res: Response) {
  const t = /\/ws\?t=([^"&]+)/.exec(await res.clone().text())?.[1] ?? "";
  return verifyWsToken("ws-secret", t, Math.floor(Date.now() / 1000));
}

beforeEach(async () => {
  others = 0;
  db = new FakeD1();
  ashaKey = await callerKey("salt", ASHA);
  db.callers.set(ashaKey, {
    name: "Asha",
    chapter: 1,
    calls: 2,
    facts: '["maths exam on Friday"]',
    keepsakes: '["Pebble the puffin"]',
    last_summary: null,
  });
});

describe("voice webhook: method", () => {
  it("refuses GET with 405 whether or not the token is set", async () => {
    for (const e of [env(), env({ TWILIO_AUTH_TOKEN: AUTH })]) {
      const res = await voiceWebhook(new Request(`${URL_}?From=${ASHA}`), e, new URL(`${URL_}?From=${ASHA}`), "twilio");
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }
    expect(db.callerReads).toBe(0);
    expect(db.usage.size).toBe(0);
  });
});

describe("voice webhook: no auth token yet", () => {
  it("never personalises from an unverified From number and reads no memory", async () => {
    const res = await post(env(), call());
    const text = await body(res);
    expect(res.status).toBe(200);
    expect(text).toContain("hasn't rung in eleven years");
    expect(text).not.toContain("Asha");
    expect(text).not.toContain("Pebble");
    expect(db.callerReads).toBe(0);
    const c = await claims(res);
    expect(c?.k).toBeNull();
    expect(c?.b).toBe("unverified");
    expect(c?.c.startsWith("UNV")).toBe(true); // an unsigned request never picks the call's Durable Object
  });

  it("counts unsigned calls in their own bucket, so a flood cannot close the signed line", async () => {
    for (let i = 0; i < 4; i++) expect((await post(env(), call(`+1555020000${i}`))).status).toBe(200);
    const flooded = await body(await post(env(), call("+15550200009")));
    expect(flooded).toContain("line's very busy");
    expect(db.count("calls")).toBe(0);
    // Once Lokesh sets the token, signed calls have their full bucket.
    const res = await post(env({ TWILIO_AUTH_TOKEN: AUTH }), call(), { sign: AUTH });
    expect(await body(res)).toContain("Asha! You rang back!");
  });

  it("does not touch the real caller's per-caller counter", async () => {
    for (let i = 0; i < 3; i++) await post(env(), call());
    expect(db.count(`calls:${ashaKey}`)).toBe(0);
    expect(db.count(`calls:u:${ashaKey}`)).toBe(3);
  });
});

describe("voice webhook: auth token set", () => {
  const e = () => env({ TWILIO_AUTH_TOKEN: AUTH });

  it("rejects an unsigned request before any counter or memory read", async () => {
    const res = await post(e(), call());
    expect(res.status).toBe(403);
    expect(db.usage.size).toBe(0);
    expect(db.callerReads).toBe(0);
  });

  it("rejects a signature made with another key or for other params", async () => {
    expect((await post(e(), call(), { sign: "wrong" })).status).toBe(403);
    const params = call();
    const sig = await twilioSignature(AUTH, URL_, { ...params, From: "+15550109998" });
    const req = new Request(URL_, {
      method: "POST",
      body: new URLSearchParams(params),
      headers: { "X-Twilio-Signature": sig },
    });
    expect((await voiceWebhook(req, e(), new URL(URL_), "twilio")).status).toBe(403);
  });

  it("personalises a correctly signed call", async () => {
    const res = await post(e(), call(), { sign: AUTH });
    expect(await body(res)).toContain("Asha! You rang back! Pebble the puffin says hello");
    const c = await claims(res);
    expect(c?.k).toBe(ashaKey);
    expect(c?.b).toBe("phone");
    expect(c?.c).toBe(`CA${"a".repeat(32)}`);
  });

  it("per-caller cap is checked first: a capped caller uses no shared slot", async () => {
    for (let i = 0; i < 3; i++) await post(e(), call(), { sign: AUTH });
    for (let i = 0; i < 10; i++) {
      expect(await body(await post(e(), call(), { sign: AUTH }))).toContain("rung a lot today");
    }
    expect(db.count("calls")).toBe(3);
    expect(await body(await post(e(), call("+15550300001"), { sign: AUTH }))).toContain("<ConversationRelay");
  });
});

describe("voice webhook: simulator door", () => {
  const sim = (id: string) => ({ SimId: id, From: ASHA });

  it("ignores From and keys memory by the sim id only", async () => {
    const res = await post(env(), sim("abcdefghijklmnop"), { url: SIM_URL });
    expect(await body(res)).toContain("hasn't rung in eleven years");
    const c = await claims(res);
    expect(c?.b).toBe("sim");
    expect(c?.k).not.toBe(ashaKey);
    expect(c?.k).toBeTruthy();
  });

  it("requires a well-formed sim id", async () => {
    expect((await post(env(), sim("short"), { url: SIM_URL })).status).toBe(400);
    expect((await post(env(), { From: ASHA }, { url: SIM_URL })).status).toBe(400);
  });

  it("has its own call bucket and neuron ceiling", async () => {
    await post(env(), sim("aaaaaaaaaaaaaaaa"), { url: SIM_URL });
    await post(env(), sim("bbbbbbbbbbbbbbbb"), { url: SIM_URL });
    expect(await body(await post(env(), sim("cccccccccccccccc"), { url: SIM_URL }))).toContain("line's very busy");
    expect(db.count("calls")).toBe(0);
    expect(db.count("calls:unverified")).toBe(0);

    db = new FakeD1();
    const day = new Date().toISOString().slice(0, 10);
    db.usage.set(`${day}|neurons:sim`, 1000); // 100 neurons in tenths: the sim ceiling
    expect(await body(await post(env(), sim("dddddddddddddddd"), { url: SIM_URL }))).toContain("line's very busy");
    expect(await body(await post(env(), call()))).toContain("<ConversationRelay");
  });
});

describe("voice webhook: shared island", () => {
  const e = () => env({ TWILIO_AUTH_TOKEN: AUTH });
  beforeEach(() => {
    const now = Date.now();
    db.callers.set(ashaKey, { ...(db.callers.get(ashaKey) ?? {}), last_call_at: now - 3_600_000 });
    db.island.push(
      { kind: "lamp", n: 1, at: now - 60_000 },
      { kind: "bell", n: 4, at: now - 30_000 },
      { kind: "bell", n: 5, at: now - 20_000 },
      { kind: "puffin", n: 1, at: now - 7_200_000 }, // before Asha's last call: not news to her
      { kind: "Asha's secret", n: 1, at: now - 10_000 }, // not an allowed kind: ignored
    );
  });

  it("a returning signed caller hears what others did since their last call", async () => {
    const res = await post(e(), call(), { sign: AUTH });
    const text = await body(res);
    expect(text).toContain(
      "Since you last rang, someone helped keep Old Bess burning through the storm, and the signal bell rang nine times from the far shore.",
    );
    expect(text).not.toContain("puffin chick");
    expect(text).not.toContain("secret");
    expect((await claims(res))?.n).toMatch(/^Since you last rang/);
  });

  it("first-time and unverified callers get no island news", async () => {
    const fresh = await body(await post(e(), call("+15550400001"), { sign: AUTH }));
    expect(fresh).not.toContain("Since you last rang");
    const unsigned = await post(env(), call());
    expect(await body(unsigned)).not.toContain("Since you last rang");
    expect((await claims(unsigned))?.n).toBeUndefined();
  });

  it("plays the storm before Wick picks up, unless switched off", async () => {
    expect(await body(await post(e(), call(), { sign: AUTH }))).toContain(
      "<Response><Play>https://merrow.example/audio/storm.mp3</Play><Connect>",
    );
    expect(await body(await post(env({ INTRO_SOUND: "off" }), call()))).not.toContain("<Play>");
  });
});

describe("voice webhook: live island", () => {
  it("tells the caller someone else is on the line, and how to reach them", async () => {
    others = 1;
    const res = await post(env({ TWILIO_AUTH_TOKEN: AUTH }), call(), { sign: AUTH });
    const xml = await body(res);
    expect(xml).toMatch(/someone else is on the line to the island right now/);
    expect(xml).toMatch(/Press a key to ring the signal bell/);
    expect((await claims(res))?.o).toBe(1);
  });
  it("says nothing about it when the island is empty", async () => {
    const res = await post(env({ TWILIO_AUTH_TOKEN: AUTH }), call(), { sign: AUTH });
    expect(await body(res)).not.toMatch(/switchboard/);
    expect((await claims(res))?.o).toBeUndefined();
  });
  it("a slow or broken island never holds up the greeting", async () => {
    const broken = { idFromName: () => "x", get: () => ({ count: () => new Promise(() => {}) }) };
    const t0 = Date.now();
    const res = await post(env({ TWILIO_AUTH_TOKEN: AUTH, ISLAND: broken as unknown as Env["ISLAND"] }), call(), {
      sign: AUTH,
    });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(await body(res)).toMatch(/Asha! You rang back!/);
  });
});

describe("voice webhook: film recording", () => {
  it("records only a signed call from a FILM_NUMBERS number", async () => {
    const e = env({ TWILIO_AUTH_TOKEN: AUTH, FILM_NUMBERS: "+91 98765 43210, +15550100001" });
    const xml = await body(await post(e, call(), { sign: AUTH }));
    expect(xml).toMatch(
      /<Start><Recording name="film" channels="dual" track="both" trim="do-not-trim" recordingStatusCallback="https:\/\/merrow.example\/twilio\/recording"/,
    );
    expect(xml.indexOf("<Start>")).toBeLessThan(xml.indexOf("<Connect>"));
    const other = await body(await post(e, call("+15550100002"), { sign: AUTH }));
    expect(other).not.toMatch(/<Recording/);
  });
  it("never records an unsigned or simulator call, or anyone when unset", async () => {
    expect(await body(await post(env({ FILM_NUMBERS: ASHA }), call()))).not.toMatch(/<Recording/);
    expect(await body(await post(env({ TWILIO_AUTH_TOKEN: AUTH }), call(), { sign: AUTH }))).not.toMatch(/<Recording/);
    const sim = await post(env({ FILM_NUMBERS: ASHA }), { SimId: "s".repeat(20), From: ASHA }, { url: SIM_URL });
    expect(await body(sim)).not.toMatch(/<Recording/);
  });
});

import { describe, expect, it } from "vitest";
import { hedge, type StreamResult } from "../../src/llm";

function fake(words: string[], firstDelay: number, gap = 5): StreamResult & { cancelled: () => boolean } {
  let cancelled = false;
  const usage = { input: 100, output: 0 };
  async function* tokens(): AsyncGenerator<string, void, void> {
    await new Promise((r) => setTimeout(r, firstDelay));
    for (const w of words) {
      if (cancelled) return;
      usage.output++;
      yield w;
      await new Promise((r) => setTimeout(r, gap));
    }
  }
  return {
    tokens: tokens(),
    usage,
    cancel: () => {
      cancelled = true;
    },
    cancelled: () => cancelled,
  };
}

function failing(afterMs: number): StreamResult {
  async function* tokens(): AsyncGenerator<string, void, void> {
    await new Promise((r) => setTimeout(r, afterMs));
    if (afterMs >= 0) throw new Error("3040: capacity temporarily exceeded");
    yield* [];
  }
  return { tokens: tokens(), usage: { input: 100, output: 0 }, cancel: () => {} };
}

async function collect(s: StreamResult): Promise<string> {
  let out = "";
  for await (const t of s.tokens) out += t;
  return out;
}

describe("hedged requests", () => {
  it("keeps the primary when it answers before the hedge deadline", async () => {
    let fallbackStarted = false;
    const h = hedge(
      () => fake(["a", "b"], 10),
      () => {
        fallbackStarted = true;
        return fake(["x"], 0);
      },
      200,
    );
    expect(await collect(h)).toBe("ab");
    expect(h.winner()).toBe("primary");
    expect(fallbackStarted).toBe(false);
  });

  it("switches to the fallback when the primary stalls, and cancels the primary", async () => {
    const slow = fake(["a", "b"], 1000);
    const h = hedge(
      () => slow,
      () => fake(["x", "y"], 10),
      50,
    );
    const t0 = Date.now();
    expect(await collect(h)).toBe("xy");
    expect(Date.now() - t0).toBeLessThan(500);
    expect(h.winner()).toBe("fallback");
    expect(slow.cancelled()).toBe(true);
    expect(h.usages().fallback?.output).toBe(2);
  });

  it("still uses the primary if it wins the race after the hedge starts", async () => {
    const fb = fake(["x"], 1000);
    const h = hedge(
      () => fake(["a"], 80),
      () => fb,
      30,
    );
    expect(await collect(h)).toBe("a");
    expect(h.winner()).toBe("primary");
    expect(fb.cancelled()).toBe(true);
  });

  it("fails over to the fallback at once when the primary errors before its first token", async () => {
    let fallbackStarted = 0;
    const t0 = Date.now();
    const h = hedge(
      () => failing(5),
      () => {
        fallbackStarted = Date.now() - t0;
        return fake(["x", "y"], 5);
      },
      1500,
    );
    expect(await collect(h)).toBe("xy");
    expect(h.winner()).toBe("fallback");
    expect(fallbackStarted).toBeLessThan(200); // not after the 1.5 s hedge delay
  });

  it("an erroring fallback does not beat a slow primary that does answer", async () => {
    const h = hedge(
      () => fake(["a", "b"], 150),
      () => failing(5),
      30,
    );
    expect(await collect(h)).toBe("ab");
    expect(h.winner()).toBe("primary");
  });

  it("a stalled primary that then errors hands over to the fallback", async () => {
    const h = hedge(
      () => failing(60),
      () => fake(["x"], 120),
      30,
    );
    expect(await collect(h)).toBe("x");
    expect(h.winner()).toBe("fallback");
  });

  it("throws when both models fail, so the caller hears the in-character line", async () => {
    const h = hedge(
      () => failing(5),
      () => failing(5),
      1500,
    );
    await expect(collect(h)).rejects.toThrow(/capacity/);
  });
});

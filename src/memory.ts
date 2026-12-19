// Per-caller memory and daily caps in D1. Callers are keyed by an HMAC of their number.

import { type CallerMemory, CHAPTERS, NEW_CALLER } from "./story";

interface CallerRow {
  name: string | null;
  chapter: number;
  calls: number;
  facts: string;
  keepsakes: string;
  last_summary: string | null;
  last_call_at: number | null;
}

function parseList(s: string | null | undefined): string[] {
  try {
    const v = JSON.parse(s ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export async function loadCaller(db: D1Database, key: string | null): Promise<CallerMemory> {
  if (!key) return { ...NEW_CALLER };
  const row = await db
    .prepare("SELECT name, chapter, calls, facts, keepsakes, last_summary, last_call_at FROM callers WHERE id = ?")
    .bind(key)
    .first<CallerRow>();
  if (!row) return { ...NEW_CALLER };
  return {
    name: row.name,
    chapter: row.chapter,
    calls: row.calls,
    facts: parseList(row.facts),
    keepsakes: parseList(row.keepsakes),
    lastSummary: row.last_summary,
    lastCallAt: row.last_call_at ?? null,
  };
}

export interface CallOutcome {
  name: string | null;
  facts: string[];
  keepsakes: string[];
  summary: string | null;
  /** The caller really took part (enough turns) so the story moves on. */
  advance: boolean;
}

const MAX_FACTS = 8;
const MAX_KEEPSAKES = 6;

/** Newest first, de-duplicated case-insensitively, capped. */
export function mergeList(old: string[], fresh: string[], cap: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of [...fresh, ...old]) {
    const t = item.replace(/\s+/g, " ").trim().slice(0, 120);
    const k = t.toLowerCase();
    if (!t || seen.has(k)) continue;
    seen.add(k);
    out.push(t);
    if (out.length >= cap) break;
  }
  return out;
}

export function applyOutcome(m: CallerMemory, o: CallOutcome): CallerMemory {
  return {
    name: o.name ?? m.name,
    chapter: o.advance ? Math.min(m.chapter + 1, CHAPTERS.length) : m.chapter,
    calls: m.calls + 1,
    facts: mergeList(m.facts, o.facts, MAX_FACTS),
    keepsakes: mergeList(m.keepsakes, o.keepsakes, MAX_KEEPSAKES),
    lastSummary: o.summary ?? m.lastSummary,
  };
}

export async function saveCaller(db: D1Database, key: string, m: CallerMemory, now: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO callers (id, name, chapter, calls, facts, keepsakes, last_summary, last_call_at, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
       ON CONFLICT(id) DO UPDATE SET name = ?2, chapter = ?3, calls = ?4, facts = ?5, keepsakes = ?6,
         last_summary = ?7, last_call_at = ?8`,
    )
    .bind(key, m.name, m.chapter, m.calls, JSON.stringify(m.facts), JSON.stringify(m.keepsakes), m.lastSummary, now)
    .run();
}

export interface Progress {
  name?: string | null;
  facts?: string[];
  keepsakes?: string[];
}

/**
 * Mid-call save: merges what Wick has learned so far into the caller's row without touching
 * the call count or chapter (those move once, at the end of the call). Idempotent: merging the
 * same facts twice changes nothing, so the end-of-call save can safely repeat them.
 */
export async function saveProgress(db: D1Database, key: string, p: Progress, now: number): Promise<CallerMemory> {
  const m = await loadCaller(db, key);
  const next: CallerMemory = {
    ...m,
    name: p.name ?? m.name,
    facts: mergeList(m.facts, p.facts ?? [], MAX_FACTS),
    keepsakes: mergeList(m.keepsakes, p.keepsakes ?? [], MAX_KEEPSAKES),
  };
  await saveCaller(db, key, next, now);
  return next;
}

export async function forgetCaller(db: D1Database, key: string): Promise<void> {
  await db.prepare("DELETE FROM callers WHERE id = ?").bind(key).run();
}

export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** Atomic counter: returns the value after adding `by`. */
export async function bump(db: D1Database, day: string, key: string, by: number): Promise<number> {
  const row = await db
    .prepare(
      "INSERT INTO usage (day, key, n) VALUES (?1, ?2, ?3) ON CONFLICT(day, key) DO UPDATE SET n = n + ?3 RETURNING n",
    )
    .bind(day, key, by)
    .first<{ n: number }>();
  return row?.n ?? by;
}

export async function readCounter(db: D1Database, day: string, key: string): Promise<number> {
  const row = await db.prepare("SELECT n FROM usage WHERE day = ? AND key = ?").bind(day, key).first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * Which daily bucket a call counts against. Only "phone" requests carry a verified Twilio
 * signature, so only they can read or write a caller's memory; the other two can never
 * exhaust the phone callers' budget.
 *   phone       signed by Twilio (TWILIO_AUTH_TOKEN set and the signature checks out)
 *   unverified  no auth token configured yet: the From number cannot be trusted
 *   sim         the terminal simulator (POST /sim/twiml), keyed by its own random id
 */
export type Bucket = "phone" | "unverified" | "sim";

export interface Caps {
  perCaller: number;
  /** Calls per UTC day for the whole bucket. */
  bucket: number;
  /** Daily estimated neurons for everything; past it, no bucket admits new calls. */
  neuronBudget: number;
  /** Daily neurons the simulator alone may spend (sim bucket only). */
  simNeuronBudget?: number;
}

export type Admission = "ok" | "caller-cap" | "closed";

/** Counter names. Phone keys keep their original names so live counters carry over. */
export function counterKeys(bucket: Bucket, key: string | null): { bucket: string; caller: string | null } {
  if (bucket === "phone") return { bucket: "calls", caller: key ? `calls:${key}` : null };
  const p = bucket === "sim" ? "s" : "u";
  return { bucket: `calls:${bucket}`, caller: key ? `calls:${p}:${key}` : null };
}

/**
 * Counts the call against today's caps before any paid work starts. The per-caller cap is
 * checked first, so a caller who is over their own limit never uses up a bucket slot that
 * someone else could have had. Neurons are stored as integers in tenths to keep the counter exact.
 */
export async function admit(
  db: D1Database,
  bucket: Bucket,
  key: string | null,
  caps: Caps,
  now: number,
): Promise<Admission> {
  const day = utcDay(now);
  const neuronsTenths = await readCounter(db, day, "neurons");
  if (neuronsTenths / 10 >= caps.neuronBudget) return "closed";
  if (bucket === "sim" && caps.simNeuronBudget !== undefined) {
    const sim = await readCounter(db, day, "neurons:sim");
    if (sim / 10 >= caps.simNeuronBudget) return "closed";
  }
  const names = counterKeys(bucket, key);
  if (names.caller) {
    const mine = await bump(db, day, names.caller, 1);
    if (mine > caps.perCaller) return "caller-cap";
  }
  const total = await bump(db, day, names.bucket, 1);
  if (total > caps.bucket) return "closed";
  return "ok";
}

export async function addNeurons(db: D1Database, now: number, amount: number, bucket?: Bucket): Promise<number> {
  const tenths = Math.round(amount * 10);
  if (bucket === "sim") await bump(db, utcDay(now), "neurons:sim", tenths);
  return (await bump(db, utcDay(now), "neurons", tenths)) / 10;
}

export async function neuronsToday(db: D1Database, now: number): Promise<number> {
  return (await readCounter(db, utcDay(now), "neurons")) / 10;
}

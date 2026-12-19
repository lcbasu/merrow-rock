// The shared island. What one caller does changes Merrow Rock for the next caller:
// "since you last rang, someone kept Old Bess burning through the storm".
//
// Safety by construction: an event is one of a fixed set of kinds plus a count, decided by
// code from the call's state, never by the model and never from caller text. So no name,
// number or anything a caller said can ever reach another caller. Reads are filtered
// through the same allow-list, so even a tampered row can only ever render fixed text.

export const ISLAND_KINDS = ["dawn", "lampSent", "lamp", "odette", "boat", "puffin", "bell", "newVoice"] as const;
export type IslandKind = (typeof ISLAND_KINDS)[number];
export type IslandCounts = Partial<Record<IslandKind, number>>;

export function isIslandKind(k: unknown): k is IslandKind {
  return typeof k === "string" && (ISLAND_KINDS as readonly string[]).includes(k);
}

/** The chapter a caller just finished (story index) -> the world event it leaves behind. */
const CHAPTER_EVENT: Record<number, IslandKind> = { 1: "boat", 2: "lamp", 3: "odette", 4: "lampSent", 5: "dawn" };

export interface CallFacts {
  /** Story chapter index the call played. */
  chapter: number;
  /** This was the caller's first call (or an anonymous caller). */
  firstCall: boolean;
  /** The caller took part enough for the story to move on. */
  advanced: boolean;
  puffinNamed: boolean;
  bellRings: number;
}

/** Pure: which anonymous events a finished call leaves on the island. */
export function eventsForCall(f: CallFacts): { kind: IslandKind; n: number }[] {
  const out: { kind: IslandKind; n: number }[] = [];
  if (f.firstCall && f.advanced) out.push({ kind: "newVoice", n: 1 });
  const ch = CHAPTER_EVENT[f.chapter];
  if (f.advanced && ch) out.push({ kind: ch, n: 1 });
  if (f.puffinNamed) out.push({ kind: "puffin", n: 1 });
  if (f.bellRings > 0) out.push({ kind: "bell", n: Math.min(f.bellRings, 30) });
  return out;
}

const WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const count = (n: number) => WORDS[n] ?? "dozens of";
const many = (n: number) => (n <= 12 ? count(n) : "dozens of");

const PHRASE: Record<IslandKind, (n: number) => string> = {
  dawn: (n) =>
    n === 1
      ? "another name was painted on the lighthouse wall"
      : `${many(n)} more names went up on the lighthouse wall`,
  lampSent: (n) =>
    n === 1
      ? "one of Odette's glowing lamps was sent out across the sea"
      : `${many(n)} of Odette's lamps went out across the sea`,
  lamp: (n) =>
    n === 1
      ? "someone helped keep Old Bess burning through the storm"
      : `${many(n)} callers helped keep Old Bess burning through the storm`,
  odette: (n) =>
    n === 1 ? "someone helped make Odette feel at home" : `${many(n)} callers helped make Odette feel at home`,
  boat: (n) =>
    n === 1
      ? "someone helped signal a little boat home through the fog"
      : `${many(n)} callers helped signal little boats home through the fog`,
  puffin: (n) =>
    n === 1 ? "someone named a new puffin chick" : `${many(n)} new puffin chicks got their names from the far shore`,
  bell: (n) =>
    n === 1
      ? "the signal bell rang once from the far shore"
      : n === 2
        ? "the signal bell rang twice from the far shore"
        : `the signal bell rang ${many(n)} times from the far shore`,
  newVoice: (n) => (n === 1 ? "a new voice rang the old telephone" : `${many(n)} new voices rang the old telephone`),
};

/**
 * Pure: one or two sentences of island news, most dramatic first, or "" when nothing happened.
 * Only allow-listed kinds and positive counts are used; everything else is ignored.
 */
export function islandNews(counts: IslandCounts, max = 2): string {
  const parts = ISLAND_KINDS.filter((k) => (counts[k] ?? 0) > 0)
    .slice(0, max)
    .map((k) => PHRASE[k](Math.floor(counts[k] as number)));
  if (!parts.length) return "";
  const body = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
  return `Since you last rang, ${body}.`;
}

/** Belt and braces: island news must be plain fixed-vocabulary text (no digits, @, URLs). */
export function safeNews(s: string): string {
  return /^[A-Za-z ,.'-]{0,240}$/.test(s) ? s : "";
}

const KEEP_MS = 14 * 86_400_000;

export async function recordEvents(
  db: D1Database,
  events: { kind: IslandKind; n: number }[],
  now: number,
): Promise<void> {
  if (!events.length) return;
  await db.batch([
    ...events.map((e) => db.prepare("INSERT INTO island_events (kind, n, at) VALUES (?, ?, ?)").bind(e.kind, e.n, now)),
    db.prepare("DELETE FROM island_events WHERE at < ?").bind(now - KEEP_MS),
  ]);
}

/** Counts per kind since `since` (epoch ms), allow-listed. One indexed query. */
export async function eventsSince(db: D1Database, since: number): Promise<IslandCounts> {
  const { results } = await db
    .prepare("SELECT kind, SUM(n) AS n FROM island_events WHERE at > ? GROUP BY kind")
    .bind(since)
    .all<{ kind: string; n: number }>();
  const out: IslandCounts = {};
  for (const r of results ?? []) if (isIslandKind(r.kind) && r.n > 0) out[r.kind] = r.n;
  return out;
}

// Text helpers for a spoken conversation. Pure functions, unit-tested.

export type Intent = "gibberish" | "goodbye" | "forget" | "talk";

const GOODBYE =
  /\b(good ?bye|bye( bye)?|see you|see ya|gotta go|got to go|have to go|need to go|talk (to you )?later|hang(ing)? up|good ?night)\b/i;
const FORGET = /\b(forget (about )?me|forget everything|delete (my|me|everything)|erase (me|my))\b/i;

/** Classify a final transcript. Speech-to-text gives us words, so "gibberish" means nothing usable. */
export function classify(utterance: string): Intent {
  const text = utterance.trim();
  if (isGibberish(text)) return "gibberish";
  if (FORGET.test(text)) return "forget";
  if (GOODBYE.test(text) && wordCount(text) <= 12) return "goodbye";
  return "talk";
}

export function isGibberish(text: string): boolean {
  const letters = text.replace(/[^\p{L}]/gu, "");
  if (letters.length < 2) return true;
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  if (words.length === 0) return true;
  // One noise token repeated, e.g. "uh uh uh" or "hmm".
  const filler = new Set(["uh", "um", "hmm", "hm", "mm", "er", "ah", "eh", "uhh", "umm", "mhm"]);
  if (words.every((w) => filler.has(w))) return true;
  return false;
}

export function wordCount(text: string): number {
  return (text.match(/\S+/g) ?? []).length;
}

/** Rough speaking time for TTS at a relaxed storytelling pace (~2.6 words a second). */
export function speechMs(text: string): number {
  return Math.round((wordCount(text) / 2.6) * 1000) + 600;
}

/**
 * Removes what must never be spoken: markdown, emoji, and stage directions such as
 * *chuckles* or (laughs). Stateful so it works across streamed token boundaries.
 */
export class SpokenFilter {
  private depth = 0;
  private closer: string[] = [];

  push(token: string): string {
    let out = "";
    for (const ch of token) {
      if (this.depth > 0) {
        if (ch === this.closer[this.closer.length - 1]) {
          this.closer.pop();
          this.depth--;
        } else if (ch === "*" || ch === "(" || ch === "[") {
          this.closer.push(ch === "(" ? ")" : ch === "[" ? "]" : "*");
          this.depth++;
        }
        continue;
      }
      if (ch === "*" || ch === "(" || ch === "[") {
        this.closer.push(ch === "(" ? ")" : ch === "[" ? "]" : "*");
        this.depth++;
        continue;
      }
      if (ch === "#" || ch === "_" || ch === "`" || ch === "~") continue;
      if (/\p{Extended_Pictographic}/u.test(ch)) continue;
      out += ch;
    }
    return out;
  }
}

/** Collapse whitespace so history and memory stay tidy. */
export function tidy(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

const NAME_PATTERNS = [
  /\bmy name(?:'s| is)\s+([\p{L}][\p{L}'-]{1,20})/iu,
  /\bcall me\s+([\p{L}][\p{L}'-]{1,20})/iu,
  /\b(?:this is|it's|it is|i'm|i am)\s+([\p{L}][\p{L}'-]{1,20})(?:\s+(?:here|speaking|calling))?\s*[.!]?$/iu,
];
const NOT_NAMES = new Set([
  "fine",
  "good",
  "okay",
  "ok",
  "great",
  "well",
  "tired",
  "here",
  "sorry",
  "not",
  "just",
  "so",
  "very",
  "doing",
  "back",
  "calling",
  "the",
  "a",
  "me",
  "you",
  "happy",
  "sad",
  "alright",
  "all",
  "hungry",
  "busy",
  "going",
  "still",
  "really",
  "pretty",
]);

/** Cheap, deterministic name capture ("my name is Asha", "call me Sam", "it's Priya."). */
export function extractName(utterance: string): string | null {
  const text = utterance.trim();
  for (const re of NAME_PATTERNS) {
    const m = re.exec(text);
    const raw = m?.[1];
    if (!raw) continue;
    if (NOT_NAMES.has(raw.toLowerCase())) continue;
    return raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
  }
  return null;
}

/** Strip a model's JSON answer out of surrounding prose or code fences. */
export function parseJsonObject(text: string): Record<string, unknown> | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const v = JSON.parse(text.slice(start, end + 1));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

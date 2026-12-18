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

const W = "([\\p{L}][\\p{L}'-]{1,20})";
// What may follow a self-introduction: end of turn, a pause word, or more about the caller.
const AFTER =
  "(?=\\s*$|[\\s,.!?;]+(?:here|speaking|calling|from|and|by|i|i'm|im|it's|its|nice|hi|hello|hey|wick|sir|again|on|over|the|thanks|thank)\\b|\\s*[,.!?;])";
const NAME_PATTERNS: RegExp[] = [
  new RegExp(`\\bmy name(?:'s|s| is)\\s+${W}`, "iu"),
  new RegExp(`\\b(?:call me|i go by|name's|names)\\s+${W}`, "iu"),
  new RegExp(`\\b(?:this is|it's|its|it is|i'm|im|i am)\\s+${W}${AFTER}`, "iu"),
  // "lokesh here", "hi wick lokesh here"
  new RegExp(`^(?:(?:hi|hello|hey|yeah|yes|oh|okay|ok)[\\s,]+)*(?:wick[\\s,]+)?${W}\\s+here\\b`, "iu"),
];

/** Words that follow "I'm"/"it's"/"this is" but are not names. */
const NOT_NAMES = new Set(
  (
    "fine good okay ok great well tired here sorry not just so very doing back calling the a an me you happy sad " +
    "alright all hungry busy going still really pretty wick home ready sure glad excited nervous worried scared cold " +
    "hot bored lost new from in at on with your my his her their our it that this what who why how there also always " +
    "actually only about trying looking thinking feeling getting coming working driving walking sitting talking " +
    "listening waiting curious interested okay-ish good-ish kinda kind sort one gonna wanna like amazing awesome " +
    "fantastic wonderful terrible awful exhausted sleepy confused hmm um uh yeah yes no nope maybe probably definitely " +
    "puffin lighthouse keeper storm mister miss mr mrs ms doctor dr"
  ).split(/\s+/),
);

function properCase(raw: string): string {
  return raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
}

function plausibleName(raw: string | undefined): string | null {
  if (!raw) return null;
  const w = raw.toLowerCase();
  if (NOT_NAMES.has(w) || w.endsWith("ing") || w.length < 2) return null;
  return properCase(raw);
}

/** Wick's last line asked who is calling, so a short answer is probably just a name. */
export function askedForName(lastAssistant: string): boolean {
  return /\b(your name|who (have i|'ve i|do i have|am i|is this|'s this|is calling|'s calling)|who('s| is) (on the line|there)|what (should|shall|do) i call you|name, friend)\b/i.test(
    lastAssistant,
  );
}

/**
 * Deterministic name capture from speech-to-text, which may be lowercase and unpunctuated:
 * "my name is lokesh", "i'm lokesh from bangalore", "this is lokesh calling", "lokesh here",
 * or just "lokesh" (or "it's lokesh") right after Wick asked who is on the line.
 */
export function extractName(utterance: string, lastAssistant = ""): string | null {
  const text = utterance.trim().replace(/\s+/g, " ");
  for (const re of NAME_PATTERNS) {
    const name = plausibleName(re.exec(text)?.[1]);
    if (name) return name;
  }
  if (askedForName(lastAssistant)) {
    const words = text
      .toLowerCase()
      .replace(/[^\p{L}\s'-]/gu, " ")
      .split(/\s+/)
      .filter(Boolean)
      .filter(
        (w) =>
          ![
            "hi",
            "hello",
            "hey",
            "wick",
            "yeah",
            "yes",
            "oh",
            "well",
            "um",
            "uh",
            "it's",
            "its",
            "just",
            "sir",
            "mister",
            "keeper",
          ].includes(w),
      );
    if (words.length >= 1 && words.length <= 2) return plausibleName(words[0]);
  }
  return null;
}

/** "my name is" at the very end of a turn: the name usually arrives in the next prompt. */
export function nameCutOff(utterance: string): boolean {
  return /\b(my name(?:'s| is)|call me|i'm|i am|this is)\s*[.,]?\s*$/i.test(utterance.trim());
}

const BACKCHANNEL = new Set([
  "yeah",
  "yes",
  "yep",
  "ok",
  "okay",
  "mm",
  "mhm",
  "mm-hmm",
  "uh-huh",
  "right",
  "sure",
  "oh",
  "wow",
  "aha",
  "ah",
  "hmm",
  "huh",
  "cool",
  "nice",
  "alright",
  "i",
  "see",
  "got",
  "it",
  "uh",
  "huh",
  "true",
  "really",
]);

/** A turn made only of listening noises ("yeah", "uh huh", "okay right"). */
export function isBackchannel(text: string): boolean {
  const words = text.toLowerCase().match(/[\p{L}-]+/gu) ?? [];
  return words.length > 0 && words.length <= 3 && words.every((w) => BACKCHANNEL.has(w));
}

/**
 * Share of the caller's words that also appear in what Wick just said. A speakerphone can feed
 * Wick's own voice back into the caller's microphone; that transcript should not be a turn.
 */
export function echoOverlap(utterance: string, wickSaid: string): number {
  const words = utterance.toLowerCase().match(/\p{L}{3,}/gu) ?? [];
  if (words.length < 3) return 0;
  const said = new Set(wickSaid.toLowerCase().match(/\p{L}{3,}/gu) ?? []);
  return words.filter((w) => said.has(w)).length / words.length;
}

/** "let's call it biscuit", "name him pickle", "how about mango" after Wick asks for a puffin name. */
export function extractPuffinName(utterance: string, lastAssistant: string): string | null {
  if (!/puffin/i.test(lastAssistant) || !/\bname\b/i.test(lastAssistant)) return null;
  const re = new RegExp(
    `\\b(?:call (?:it|him|her|them|the puffin)|name (?:it|him|her|them|the puffin)|let'?s go with|how about|go with|let'?s call (?:it|him|her)?)\\s+${W}`,
    "iu",
  );
  const hit = plausibleName(re.exec(utterance)?.[1]);
  if (hit) return hit;
  const words = utterance.toLowerCase().match(/\p{L}+/gu) ?? [];
  if (words.length === 1) return plausibleName(words[0]);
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

import { describe, expect, it } from "vitest";
import { applyOutcome, mergeList } from "../../src/memory";
import { CHAPTERS, chapterFor, EPILOGUE, greeting, NEW_CALLER, systemPrompt, wrapUpDirective } from "../../src/story";

describe("greeting", () => {
  it("introduces Wick to a new caller", () => {
    expect(greeting(NEW_CALLER)).toMatch(/I'm Wick, the keeper/);
  });
  it("welcomes a returning caller by name with a keepsake and the new chapter", () => {
    const g = greeting({ ...NEW_CALLER, name: "Asha", calls: 1, chapter: 1, keepsakes: ["Pebble the puffin"] });
    expect(g).toBe(
      "Asha! You rang back! Pebble the puffin says hello, by the way. The fog's rolled in thick tonight, and that little light is still bobbing out there.",
    );
  });
  it("works without a name", () => {
    expect(greeting({ ...NEW_CALLER, calls: 2, chapter: 2 })).toMatch(/^It's you again/);
  });
});

describe("systemPrompt", () => {
  it("carries memory and the chapter goal", () => {
    const p = systemPrompt({
      ...NEW_CALLER,
      name: "Asha",
      calls: 2,
      chapter: 2,
      facts: ["has a maths exam on Friday"],
      keepsakes: ["Pebble the puffin"],
      lastSummary: "They helped signal the boat.",
    });
    expect(p).toContain("Their name is Asha.");
    expect(p).toContain("has a maths exam on Friday");
    expect(p).toContain("Pebble the puffin");
    expect(p).toContain(CHAPTERS[2]?.goal);
    expect(p).toContain("under 45 words");
  });
  it("falls through to the epilogue after the last chapter", () => {
    expect(chapterFor(CHAPTERS.length)).toBe(EPILOGUE);
    expect(wrapUpDirective({ ...NEW_CALLER, chapter: 99 })).toContain(EPILOGUE.cliffhanger);
  });
  it("stays short enough to keep first-token latency low", () => {
    expect(systemPrompt(NEW_CALLER).length).toBeLessThan(3200);
  });
});

describe("memory merge", () => {
  it("puts new facts first, de-duplicates and caps", () => {
    expect(mergeList(["a", "B"], ["b", "c"], 3)).toEqual(["b", "c", "a"]);
  });
  it("advances the story only when the caller took part", () => {
    const m = { ...NEW_CALLER, chapter: 1, calls: 1 };
    const base = { name: null, facts: [], keepsakes: [], summary: null };
    expect(applyOutcome(m, { ...base, advance: true }).chapter).toBe(2);
    expect(applyOutcome(m, { ...base, advance: false }).chapter).toBe(1);
    expect(applyOutcome({ ...m, chapter: CHAPTERS.length }, { ...base, advance: true }).chapter).toBe(CHAPTERS.length);
    expect(applyOutcome(m, { ...base, name: "Sam", advance: false }).calls).toBe(2);
  });
});

describe("story pacing", () => {
  it("opens a returning call by asking about something the caller shared", async () => {
    const { beatFor } = await import("../../src/story");
    const m = { ...NEW_CALLER, calls: 1, chapter: 1, facts: ["sister's wedding speech next week"] };
    expect(beatFor(m, 1)).toContain("sister's wedding speech next week");
    expect(beatFor(m, 2)).toBe(CHAPTERS[1]?.beats[0]);
    expect(beatFor(m, 99)).toBe(CHAPTERS[1]?.beats.at(-1));
  });
  it("plays chapter beats in order on a first call", async () => {
    const { beatFor } = await import("../../src/story");
    expect(beatFor(NEW_CALLER, 1)).toBe(CHAPTERS[0]?.beats[0]);
    expect(beatFor(NEW_CALLER, 2)).toMatch(/puffin/);
  });
  it("every chapter has beats", () => {
    for (const c of [...CHAPTERS, EPILOGUE]) expect(c.beats.length).toBeGreaterThanOrEqual(4);
  });
});

describe("live island greeting", () => {
  it("adds the switchboard line before the question on a first call", () => {
    const g = greeting(NEW_CALLER, "", 1);
    expect(g).toMatch(
      /someone else is on the line to the island right now\. Press a key to ring the signal bell, and they'll hear it\. Who have I got on the line\?$/,
    );
  });
  it("counts several callers in words, after the island news", () => {
    const g = greeting(
      { ...NEW_CALLER, name: "Asha", calls: 1, chapter: 1 },
      "Since you last rang, someone named a new puffin chick.",
      3,
    );
    expect(g).toMatch(
      /puffin chick\. And funny thing, the old switchboard says three other callers are on the line right now\./,
    );
  });
  it("is unchanged with nobody else on the line", () => {
    expect(greeting(NEW_CALLER, "", 0)).toBe(greeting(NEW_CALLER));
  });
});

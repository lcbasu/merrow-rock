import { describe, expect, it } from "vitest";
import { eventsForCall, ISLAND_KINDS, type IslandCounts, islandNews, safeNews } from "../../src/island";
import { CHAPTERS, cueFor, greeting, NEW_CALLER } from "../../src/story";

describe("island events", () => {
  const base = { chapter: 0, firstCall: true, advanced: true, puffinNamed: false, bellRings: 0 };
  it("a first call that took part leaves a new voice; puffins and bells add up", () => {
    expect(eventsForCall(base)).toEqual([{ kind: "newVoice", n: 1 }]);
    expect(eventsForCall({ ...base, puffinNamed: true, bellRings: 50 })).toEqual([
      { kind: "newVoice", n: 1 },
      { kind: "puffin", n: 1 },
      { kind: "bell", n: 30 },
    ]);
  });
  it("finishing a chapter leaves that chapter's event; a hang-up leaves nothing", () => {
    expect(eventsForCall({ ...base, chapter: 2, firstCall: false })).toEqual([{ kind: "lamp", n: 1 }]);
    expect(eventsForCall({ ...base, chapter: 5, firstCall: false })).toEqual([{ kind: "dawn", n: 1 }]);
    expect(eventsForCall({ ...base, chapter: 2, firstCall: false, advanced: false })).toEqual([]);
  });
});

describe("island news", () => {
  it("is empty when nothing happened", () => {
    expect(islandNews({})).toBe("");
  });
  it("leads with the most dramatic two events and counts in words", () => {
    expect(islandNews({ bell: 3, puffin: 2, dawn: 1 })).toBe(
      "Since you last rang, another name was painted on the lighthouse wall, and two new puffin chicks got their names from the far shore.",
    );
    expect(islandNews({ newVoice: 40 })).toBe("Since you last rang, dozens of new voices rang the old telephone.");
  });
  it("ignores kinds outside the allow-list and non-positive counts", () => {
    expect(islandNews({ Asha: 3, bell: 0 } as IslandCounts)).toBe("");
  });
  it("every phrase passes the safety filter: fixed words only, no digits", () => {
    for (const k of ISLAND_KINDS) {
      for (const n of [1, 2, 12, 13, 999]) {
        const s = islandNews({ [k]: n });
        expect(safeNews(s)).toBe(s);
        expect(s).not.toMatch(/\d/);
      }
    }
    expect(safeNews("call +1 555 0100")).toBe("");
    expect(safeNews("mail a@b.c")).toBe("");
  });
  it("sits between the keepsake and the chapter reopen in a returning greeting", () => {
    const m = { ...NEW_CALLER, name: "Asha", calls: 1, chapter: 1, keepsakes: ["Pebble the puffin"] };
    const news = islandNews({ lamp: 1 });
    expect(greeting(m, news)).toBe(
      `Asha! You rang back! Pebble the puffin says hello, by the way. ${news} ${CHAPTERS[1]?.reopen}`,
    );
  });
});

describe("sound cues", () => {
  it("the storm plays on the beats where it hits", () => {
    expect(cueFor(NEW_CALLER, 4)).toBe("storm"); // chapter 1, beat 4: the wind rattles the windows
    expect(cueFor(NEW_CALLER, 1)).toBeNull();
    expect(cueFor({ ...NEW_CALLER, chapter: 2, calls: 2 }, 1)).toBe("storm"); // chapter 3 opens on the storm
  });
});

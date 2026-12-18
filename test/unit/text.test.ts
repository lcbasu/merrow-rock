import { describe, expect, it } from "vitest";
import { classify, extractName, isGibberish, parseJsonObject, SpokenFilter, speechMs } from "../../src/text";

describe("classify", () => {
  it("spots noise and empty transcripts", () => {
    expect(classify("")).toBe("gibberish");
    expect(classify("uh um hmm")).toBe("gibberish");
    expect(classify("...")).toBe("gibberish");
    expect(isGibberish("Hello")).toBe(false);
  });
  it("spots goodbyes only in short turns", () => {
    expect(classify("Okay, bye Wick!")).toBe("goodbye");
    expect(classify("I have to go now, good night")).toBe("goodbye");
    expect(classify("My grandmother used to say goodbye to the sea every single evening from her porch")).toBe("talk");
  });
  it("spots forget requests", () => {
    expect(classify("Please forget me")).toBe("forget");
    expect(classify("delete everything you know")).toBe("forget");
  });
});

describe("extractName", () => {
  it("captures common phrasings", () => {
    expect(extractName("Hi, my name is asha")).toBe("Asha");
    expect(extractName("You can call me Sam.")).toBe("Sam");
    expect(extractName("It's Priya.")).toBe("Priya");
    expect(extractName("I'm Ravi")).toBe("Ravi");
  });
  it("ignores adjectives", () => {
    expect(extractName("I'm tired")).toBeNull();
    expect(extractName("I am fine.")).toBeNull();
    expect(extractName("I'm going to the shop later today")).toBeNull();
  });
});

describe("SpokenFilter", () => {
  it("drops stage directions split across tokens", () => {
    const f = new SpokenFilter();
    const out = ["Ah", " *chuck", "les* well", " (sighs) the", " lamp", " **is** lit", " 🌊!"]
      .map((t) => f.push(t))
      .join("");
    expect(out.replace(/\s+/g, " ")).toBe("Ah well the lamp is lit !");
  });
  it("keeps ordinary punctuation", () => {
    expect(new SpokenFilter().push("Well, isn't that grand? Yes!")).toBe("Well, isn't that grand? Yes!");
  });
});

describe("misc", () => {
  it("estimates speech time", () => {
    expect(speechMs("one two three four five six seven eight nine ten")).toBeGreaterThan(3000);
  });
  it("parses JSON out of chatter", () => {
    expect(parseJsonObject('Sure! ```json\n{"name":"Asha","facts":[]}\n```')).toEqual({ name: "Asha", facts: [] });
    expect(parseJsonObject("no json here")).toBeNull();
  });
});

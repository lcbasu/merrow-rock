import { describe, expect, it } from "vitest";
import { greeting, NEW_CALLER } from "../../src/story";
import { echoOverlap, extractName, extractPuffinName, isBackchannel, nameCutOff } from "../../src/text";

const ASK =
  "Hello? Hello! Goodness, this old telephone hasn't rung in eleven years. You've reached Merrow Rock lighthouse, I'm Wick, the keeper. Who have I got on the line?";

describe("extractName on Deepgram-style transcripts (lowercase, little punctuation)", () => {
  it.each([
    ["my name is lokesh", "Lokesh"],
    ["hi wick my name is lokesh and i'm calling from bangalore", "Lokesh"],
    ["i'm lokesh", "Lokesh"],
    ["hi i'm lokesh from bangalore", "Lokesh"],
    ["this is lokesh", "Lokesh"],
    ["hello this is lokesh calling from india", "Lokesh"],
    ["lokesh here", "Lokesh"],
    ["hi wick lokesh here", "Lokesh"],
    ["it's lokesh", "Lokesh"],
    ["Hey Wick, it's Lokesh.", "Lokesh"],
    ["my name's priya", "Priya"],
    ["you can call me sam", "Sam"],
    ["i go by max", "Max"],
  ])("%s", (said, name) => {
    expect(extractName(said)).toBe(name);
  });

  it("takes a bare one-word answer right after Wick asks who is calling", () => {
    expect(extractName("lokesh", ASK)).toBe("Lokesh");
    expect(extractName("oh hi it's lokesh", ASK)).toBe("Lokesh");
    expect(extractName("Lokesh.", "What's your name, friend from the far shore?")).toBe("Lokesh");
    // ...but not out of context
    expect(extractName("lokesh")).toBeNull();
    expect(extractName("yes", ASK)).toBeNull();
  });

  it("joins a name split across two prompts", () => {
    expect(nameCutOff("hi wick my name is")).toBe(true);
    expect(extractName("lokesh", "what's your name")).toBe("Lokesh");
  });

  it.each([
    "i'm good",
    "i'm doing well thanks",
    "i'm calling from bangalore",
    "i'm going to the shop later today",
    "it's raining here",
    "this is amazing",
    "i am tired",
    "it's wick right",
  ])("does not mistake %s for a name", (said) => {
    expect(extractName(said)).toBeNull();
  });
});

describe("puffin name capture", () => {
  const asked = "I have a tiny visitor here, a soaked little puffin. Would you like to name it for me?";
  it.each([
    ["let's call it biscuit", "Biscuit"],
    ["call him pickle", "Pickle"],
    ["how about mango", "Mango"],
    ["biscuit", "Biscuit"],
  ])("%s", (said, n) => {
    expect(extractPuffinName(said, asked)).toBe(n);
  });
  it("ignores names when Wick did not ask about the puffin", () => {
    expect(extractPuffinName("biscuit", "How was your day?")).toBeNull();
  });
});

describe("turn-taking helpers", () => {
  it("recognises listening noises", () => {
    expect(isBackchannel("uh huh")).toBe(true);
    expect(isBackchannel("yeah okay")).toBe(true);
    expect(isBackchannel("yeah let's flash the lamp")).toBe(false);
  });
  it("spots Wick's own voice coming back through a speakerphone", () => {
    const said = "Delighted to meet you, Neha! I have a tiny visitor here, a soaked little puffin seeking shelter.";
    expect(echoOverlap("a soaked little puffin seeking shelter", said)).toBeGreaterThan(0.9);
    expect(echoOverlap("let's call the puffin biscuit", said)).toBeLessThan(0.7);
  });
});

describe("greeting after a mid-call save", () => {
  it("greets by name even if the first call never finished cleanly", () => {
    expect(greeting({ ...NEW_CALLER, name: "Lokesh" })).toMatch(/^Lokesh! You rang back!/);
  });
});

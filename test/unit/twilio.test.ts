import { describe, expect, it } from "vitest";
import { neurons } from "../../src/llm";
import {
  callerKey,
  relayTwiml,
  sayTwiml,
  signWsToken,
  twilioSignature,
  validTwilioRequest,
  verifyWsToken,
} from "../../src/twilio";

describe("Twilio request signature", () => {
  // Worked example from https://www.twilio.com/docs/usage/security#validating-requests
  const token = "12345";
  const url = "https://example.com/myapp.php?foo=1&bar=2";
  const params = {
    CallSid: "CA1234567890ABCDE",
    Caller: "+14158675310",
    Digits: "1234",
    From: "+14158675310",
    To: "+18005551212",
  };
  it("matches Twilio's documented example", async () => {
    expect(await twilioSignature(token, url, params)).toBe("L/OH5YylLD5NRKLltdqwSvS0BnU=");
  });
  it("rejects a tampered request or a missing header", async () => {
    expect(await validTwilioRequest(token, url, params, "L/OH5YylLD5NRKLltdqwSvS0BnU=")).toBe(true);
    expect(await validTwilioRequest(token, url, { ...params, Digits: "9" }, "L/OH5YylLD5NRKLltdqwSvS0BnU=")).toBe(
      false,
    );
    expect(await validTwilioRequest(token, url, params, null)).toBe(false);
  });
});

describe("WebSocket token", () => {
  it("round-trips and expires", async () => {
    const t = await signWsToken("s3cret", { c: "CA1", k: "abc", e: 2000 });
    expect(await verifyWsToken("s3cret", t, 1000)).toEqual({ c: "CA1", k: "abc", e: 2000 });
    expect(await verifyWsToken("s3cret", t, 3000)).toBeNull();
    expect(await verifyWsToken("other", t, 1000)).toBeNull();
    expect(await verifyWsToken("s3cret", `${t}x`, 1000)).toBeNull();
  });
});

describe("caller key", () => {
  it("is stable, salted and ignores formatting", async () => {
    const a = await callerKey("salt", "+1 (555) 010-0001");
    expect(a).toBe(await callerKey("salt", "+15550100001"));
    expect(a).not.toBe(await callerKey("pepper", "+15550100001"));
    expect(a).not.toContain("555");
  });
});

describe("TwiML", () => {
  it("builds a Conversation Relay connect with escaped attributes", () => {
    const x = relayTwiml({
      wsUrl: "wss://example.com/ws?t=a.b",
      greeting: 'Hello & "welcome"',
      ttsProvider: "ElevenLabs",
      voice: "abc",
      language: "en-US",
      hints: "Wick",
    });
    expect(x).toContain('<Connect><ConversationRelay url="wss://example.com/ws?t=a.b"');
    expect(x).toContain('welcomeGreeting="Hello &amp; &quot;welcome&quot;"');
    expect(x).toContain('interruptible="any"');
    expect(sayTwiml("a<b")).toContain("a&lt;b</Say><Hangup/>");
  });
});

describe("neuron accounting", () => {
  it("prices a typical turn on the 70B model under 60 neurons", () => {
    const n = neurons("@cf/meta/llama-3.3-70b-instruct-fp8-fast", { input: 1200, output: 60 });
    expect(n).toBeGreaterThan(40);
    expect(n).toBeLessThan(60);
  });
});

describe("film numbers", () => {
  it("matches on digits only and needs a real number", async () => {
    const { isFilmNumber } = await import("../../src/twilio");
    expect(isFilmNumber("+91 98765 43210,+15550100001", "+919876543210")).toBe(true);
    expect(isFilmNumber("+15550100001", "+15550100001")).toBe(true);
    expect(isFilmNumber("+15550100001", "+15550100002")).toBe(false);
    expect(isFilmNumber(undefined, "+15550100001")).toBe(false);
    expect(isFilmNumber("", "+15550100001")).toBe(false);
    expect(isFilmNumber("+1555", "anonymous")).toBe(false);
  });
});

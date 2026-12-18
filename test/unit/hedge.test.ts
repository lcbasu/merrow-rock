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
});

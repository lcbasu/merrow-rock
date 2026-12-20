// LLM access: Workers AI with streamed tokens, plus a deterministic mock for tests and CI.

export interface Msg {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface Usage {
  input: number;
  output: number;
}

export interface StreamResult {
  tokens: AsyncGenerator<string, void, void>;
  /** Filled in when the stream finishes (from the model's usage block, else estimated). */
  usage: Usage;
  cancel(): void;
}

/** Neurons per million tokens, from https://developers.cloudflare.com/workers-ai/platform/pricing/ */
const NEURON_RATES: Record<string, [number, number]> = {
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast": [26668, 204805],
  "@cf/meta/llama-3.1-8b-instruct-fp8-fast": [4119, 34868],
};

export function neurons(model: string, u: Usage): number {
  const [i, o] = NEURON_RATES[model] ?? [30000, 210000];
  return (u.input * i + u.output * o) / 1e6;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export interface LlmEnv {
  AI?: Ai;
  LLM_MODE?: string;
  MOCK_TOKEN_MS?: string;
  MOCK_SLOW_MODEL?: string;
}

export interface StreamOpts {
  maxTokens: number;
  temperature: number;
}

export function streamChat(env: LlmEnv, model: string, messages: Msg[], opts: StreamOpts): StreamResult {
  if (env.LLM_MODE === "mock" || !env.AI) {
    if (mockOutage(messages, model, false)) return failingStream(model);
    // MOCK_SLOW_MODEL lets tests make one model stall so hedging and fillers can be exercised.
    const slow = env.MOCK_SLOW_MODEL && env.MOCK_SLOW_MODEL === model ? 4000 : 0;
    return mockStream(messages, Number(env.MOCK_TOKEN_MS ?? 25), slow);
  }
  return workersAiStream(env.AI, model, messages, opts);
}

function workersAiStream(ai: Ai, model: string, messages: Msg[], opts: StreamOpts): StreamResult {
  const usage: Usage = { input: estimateTokens(messages.map((m) => m.content).join("\n")), output: 0 };
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let cancelled = false;
  let outChars = 0;

  async function* tokens(): AsyncGenerator<string, void, void> {
    const stream = (await ai.run(
      model as keyof AiModels,
      {
        messages,
        stream: true,
        max_tokens: opts.maxTokens,
        temperature: opts.temperature,
      } as never,
    )) as unknown as ReadableStream<Uint8Array>;
    reader = stream.getReader();
    if (cancelled) {
      await reader.cancel();
      return;
    }
    const dec = new TextDecoder();
    let buf = "";
    let sawUsage = false;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          nl = buf.indexOf("\n");
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") return;
          try {
            const chunk = JSON.parse(data) as {
              response?: string;
              usage?: { prompt_tokens?: number; completion_tokens?: number };
            };
            if (chunk.usage?.prompt_tokens) {
              usage.input = chunk.usage.prompt_tokens;
              usage.output = chunk.usage.completion_tokens ?? usage.output;
              sawUsage = true;
            }
            if (chunk.response) {
              outChars += chunk.response.length;
              if (!sawUsage) usage.output = Math.ceil(outChars / 4);
              yield chunk.response;
            }
          } catch {
            // ignore keep-alives and partial frames
          }
        }
      }
    } finally {
      if (!sawUsage) usage.output = Math.ceil(outChars / 4);
    }
  }

  return {
    tokens: tokens(),
    usage,
    cancel() {
      cancelled = true;
      reader?.cancel().catch(() => {});
    },
  };
}

/** One-shot (non-streamed) completion, used for end-of-call memory extraction. */
export async function complete(
  env: LlmEnv,
  model: string,
  messages: Msg[],
  maxTokens: number,
): Promise<{ text: string; usage: Usage }> {
  if (env.LLM_MODE === "mock" || !env.AI) {
    if (mockOutage(messages, model, true)) throw new Error(`mock outage: ${model}`);
    return { text: mockExtract(messages), usage: { input: 0, output: 0 } };
  }
  const res = (await env.AI.run(
    model as keyof AiModels,
    {
      messages,
      max_tokens: maxTokens,
      temperature: 0.2,
    } as never,
  )) as { response?: string; usage?: { prompt_tokens?: number; completion_tokens?: number } };
  const text = typeof res.response === "string" ? res.response : JSON.stringify(res.response ?? "");
  return {
    text,
    usage: {
      input: res.usage?.prompt_tokens ?? estimateTokens(messages.map((m) => m.content).join("\n")),
      output: res.usage?.completion_tokens ?? estimateTokens(text),
    },
  };
}

// ---------------------------------------------------------------------------
// Mock model: deterministic, streams word by word so barge-in can be tested.

/**
 * Test-only fault injection. Mock mode only: production binds Workers AI and never runs the mock.
 * A caller line containing "outage:<model>" makes that mock model fail before its first token,
 * the way a Workers AI capacity or quota error does; "outage:all" fails every model. Streaming
 * replies look at the latest caller line only, so the next turn recovers; one-shot calls (memory,
 * summaries) look at every message, so a call that had an outage also loses its summary model.
 */
function mockOutage(messages: Msg[], model: string, wholeCall: boolean): boolean {
  const lines = messages.filter((m) => m.role === "user" || wholeCall).map((m) => m.content);
  const text = wholeCall ? lines.join("\n") : (lines[lines.length - 1] ?? "");
  for (const m of text.matchAll(/outage:([\w.-]+)/g)) if (m[1] === "all" || m[1] === model) return true;
  return false;
}

function failingStream(model: string): StreamResult {
  let cancelled = false;
  async function* tokens(): AsyncGenerator<string, void, void> {
    await new Promise((r) => setTimeout(r, 20));
    if (!cancelled) throw new Error(`mock outage: ${model} (Capacity temporarily exceeded)`);
    yield* [];
  }
  return {
    tokens: tokens(),
    usage: { input: 0, output: 0 },
    cancel() {
      cancelled = true;
    },
  };
}

function mockReply(messages: Msg[]): string {
  const system = messages[0]?.content ?? "";
  const last = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
  const wrapping = messages[messages.length - 1]?.role === "system" && messages.length > 1;
  const name = /Their name is ([^.]+)\./.exec(system)?.[1];
  if (wrapping) {
    return `Thank you${name ? `, ${name}` : ""}, truly. Something is out there in the dark tonight. Ring me back tomorrow and I'll tell you what I find.`;
  }
  if (/what did you (just )?say/i.test(last)) {
    const said = [...messages].reverse().find((m) => m.role === "assistant")?.content ?? "";
    return `I said: ${said}`;
  }
  const facts = /Things they told you before: ([^.]+)\./.exec(system)?.[1];
  const recall = facts ? ` I remember you said ${facts.split(";")[0]?.trim()}.` : "";
  const greet = name ? `Lovely to hear you, ${name}.` : "Lovely to hear a voice out here.";
  const echo = last.replace(/[^\p{L}\p{N}\s']/gu, "").slice(0, 60);
  const step = /Story step for this reply[^:]*: ([^\n]*)/.exec(system)?.[1] ?? "";
  const ask = /puffin/i.test(step)
    ? "There's a soaked little puffin in the lamp room. Would you like to name it for me?"
    : "What should we do next?";
  return `${greet}${recall} You said ${echo}, and the wind's picking up over Merrow Rock while Old Bess burns bright. ${ask}`;
}

function mockStream(messages: Msg[], tokenMs: number, firstDelayMs = 0): StreamResult {
  const text = mockReply(messages);
  const usage: Usage = { input: estimateTokens(messages.map((m) => m.content).join("\n")), output: 0 };
  let cancelled = false;
  async function* tokens(): AsyncGenerator<string, void, void> {
    const parts = text.match(/\S+\s*/g) ?? [];
    if (firstDelayMs) await new Promise((r) => setTimeout(r, firstDelayMs));
    for (const p of parts) {
      if (cancelled) return;
      await new Promise((r) => setTimeout(r, tokenMs));
      if (cancelled) return;
      usage.output += estimateTokens(p);
      yield p;
    }
  }
  return {
    tokens: tokens(),
    usage,
    cancel() {
      cancelled = true;
    },
  };
}

function mockExtract(messages: Msg[]): string {
  const transcript = messages
    .map((m) => m.content)
    .join("\n")
    .split("\n")
    .filter((l) => l.startsWith("Caller:"))
    .join("\n");
  const facts: string[] = [];
  const re = /Caller: (?:i|I) (have|am|like|love|work|study|live)\s+([^.\n]{3,60})/g;
  for (const m of transcript.matchAll(re)) facts.push(`they ${m[1]} ${m[2]}`.trim());
  const named = /(?:call (?:it|him|her|the puffin)|name (?:it|him|her|the puffin))\s+([A-Z][a-z]+)/i.exec(transcript);
  return JSON.stringify({
    name: null,
    facts: facts.slice(0, 3),
    keepsakes: named ? [`${named[1]} the puffin`] : [],
    summary: "They chatted with Wick as the storm gathered.",
  });
}

// ---------------------------------------------------------------------------
// Hedged requests ("The Tail at Scale"): if the primary model has not produced a first
// token within `hedgeMs`, start the fallback model too and keep whichever speaks first.
// If the primary fails before its first token (a Workers AI capacity or quota error), the
// fallback starts at once instead of after the hedge delay. A model that errors never wins.
// Typical turns never hedge; the rare stall or error costs one cheap 8B request.

export interface Hedged extends StreamResult {
  /** Which model ended up answering (known after the first token). */
  winner(): "primary" | "fallback";
  /** Per-model usage, for neuron accounting at each model's own rate. */
  usages(): { primary: Usage; fallback: Usage | null };
}

type Step = { who: "a" | "b" | "t"; r?: IteratorResult<string, void>; err?: unknown; failed?: boolean };

const settle = (who: "a" | "b", p: Promise<IteratorResult<string, void>>): Promise<Step> =>
  p.then(
    (r) => ({ who, r }),
    (err) => ({ who, err, failed: true }),
  );

export function hedge(primary: () => StreamResult, fallback: () => StreamResult, hedgeMs: number): Hedged {
  const a = primary();
  let b: StreamResult | null = null;
  let won: "primary" | "fallback" = "primary";
  const usage: Usage = { input: 0, output: 0 };
  const sync = () => {
    usage.input = a.usage.input + (b?.usage.input ?? 0);
    usage.output = a.usage.output + (b?.usage.output ?? 0);
  };

  async function* tokens(): AsyncGenerator<string, void, void> {
    const ia = a.tokens[Symbol.asyncIterator]();
    const pa = settle("a", ia.next());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<Step>((res) => {
      timer = setTimeout(() => res({ who: "t" }), hedgeMs);
    });
    let first: Step = await Promise.race<Step>([pa, late]);
    if (timer !== undefined) clearTimeout(timer);
    let it: AsyncIterator<string, void, void> = ia;
    if (first.who === "t" || first.failed) {
      const primaryFailed = first.who === "a";
      b = fallback();
      const ib = b.tokens[Symbol.asyncIterator]();
      const pb = settle("b", ib.next());
      if (primaryFailed) {
        first = await pb;
      } else {
        // Whichever produces a token (or finishes) first wins; an error waits for the other.
        first = await Promise.race([pa, pb]);
        if (first.failed) first = await (first.who === "a" ? pb : pa);
      }
      if (first.who === "b") {
        won = "fallback";
        a.cancel();
        it = ib;
      } else {
        b.cancel();
      }
    }
    if (first.failed) {
      sync();
      throw first.err ?? new Error("model stream failed");
    }
    try {
      let r = first.r as IteratorResult<string, void>;
      while (!r.done) {
        sync();
        yield r.value;
        r = await it.next();
      }
    } finally {
      sync();
    }
  }

  return {
    tokens: tokens(),
    usage,
    cancel() {
      a.cancel();
      b?.cancel();
    },
    winner: () => won,
    usages: () => ({ primary: a.usage, fallback: b?.usage ?? null }),
  };
}

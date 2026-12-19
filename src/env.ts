import type { CallSession } from "./call";

export interface Env {
  AI?: Ai;
  DB: D1Database;
  CALLS: DurableObjectNamespace<CallSession>;

  /** "mock" swaps Workers AI for a deterministic local model (tests, CI). */
  LLM_MODE?: string;
  MOCK_TOKEN_MS?: string;
  MOCK_SLOW_MODEL?: string;
  /** Start the fallback model in parallel if the primary has not produced a token by then. */
  HEDGE_MS?: string;
  /** Say a short filler ("Hmm.") if no token has arrived by then. */
  FILLER_MS?: string;
  MODEL: string;
  FALLBACK_MODEL: string;

  TTS_PROVIDER: string;
  VOICE: string;
  LANGUAGE: string;
  PHONE_NUMBER?: string;
  /** "off" drops the storm sound played before Wick picks up. */
  INTRO_SOUND?: string;
  /** "off" stops the bell and storm cues during the call. */
  SOUND_CUES?: string;

  MAX_CALLS_PER_CALLER: string;
  /** Signed (verified) phone calls per UTC day, all callers. */
  MAX_CALLS_GLOBAL: string;
  /** Unsigned phone calls per UTC day (only reachable while TWILIO_AUTH_TOKEN is unset). */
  MAX_CALLS_UNVERIFIED?: string;
  /** Simulator calls per UTC day (POST /sim/twiml), all sim ids. */
  MAX_CALLS_SIM?: string;
  /** Daily neurons the simulator alone may spend, so it can never starve phone callers. */
  SIM_NEURON_BUDGET?: string;
  /** Daily estimated neurons after which new calls are turned away (free allocation is 10,000). */
  NEURON_BUDGET: string;
  /** Daily estimated neurons after which new calls use the cheaper fallback model. */
  NEURON_SOFT_BUDGET: string;

  SILENCE_MS: string;
  WRAP_TURNS: string;
  MAX_CALL_SECONDS: string;
  /** Absolute call length: Wick says a short goodbye and ends the call, mid-turn if needed. */
  HARD_MAX_CALL_SECONDS?: string;

  /** "1" adds caller transcripts (first 200 chars) to prompt logs. Off by default for privacy. */
  DEBUG_TRANSCRIPTS?: string;

  // Secrets (wrangler secret put / .dev.vars)
  TWILIO_AUTH_TOKEN?: string;
  HASH_SALT?: string;
  WS_SECRET?: string;
}

export function num(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

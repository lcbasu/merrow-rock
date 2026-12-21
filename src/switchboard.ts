// Reaching the live island (src/live.ts) from the webhook and from calls. Kept apart from the
// Durable Object class so plain modules (and unit tests) can import it.

import type { Env } from "./env";
import type { Island } from "./live";

/**
 * The single island object, from anywhere in the Worker. Pinned to eastern North America, next
 * to Twilio's webhooks, the call objects they create and the D1 database (a hint only matters
 * when the object is first made, hence the name).
 */
export function island(env: Env): DurableObjectStub<Island> {
  return env.ISLAND.get(env.ISLAND.idFromName("merrow-enam"), { locationHint: "enam" });
}

/** Count other open calls, but never hold up a greeting for it: 0 if the island is slow. */
export async function othersOnLine(env: Env, timeoutMs = 400): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      island(env).count(),
      new Promise<number>((resolve) => {
        timer = setTimeout(() => resolve(0), timeoutMs);
      }),
    ]);
  } catch {
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

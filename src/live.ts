// The live island: who is on the line to Merrow Rock right now.
//
// One Durable Object (named "merrow") keeps the CallSids of open calls. When a caller presses a
// key, their bell rings on Merrow Rock, and every other open call hears it faintly "from the far
// shore" a moment later, and Wick reacts. So strangers on the island hear each other, live.
//
// Safety by construction: nothing but a ring count crosses between calls. No name, number, words
// or memory ever leave the ringing call, and the receiving call speaks only fixed lines.

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

/** A call older than this is presumed gone (the hard stop is 6 minutes), even if it never said so. */
export const STALE_MS = 7 * 60_000;
/** Fan-out bound: a bell reaches at most this many other calls (the daily cap keeps it far lower). */
const MAX_LISTENERS = 25;

export class Island extends DurableObject<Env> {
  private async calls(now: number): Promise<Map<string, number>> {
    const all = await this.ctx.storage.list<number>({ prefix: "c:" });
    const live = new Map<string, number>();
    const stale: string[] = [];
    for (const [k, at] of all) {
      if (now - at > STALE_MS) stale.push(k);
      else live.set(k.slice(2), at);
    }
    if (stale.length) await this.ctx.storage.delete(stale);
    return live;
  }

  /** Other calls open right now (not counting `except`). */
  async count(except = ""): Promise<number> {
    const live = await this.calls(Date.now());
    live.delete(except);
    return live.size;
  }

  async join(callSid: string): Promise<number> {
    const now = Date.now();
    const live = await this.calls(now);
    await this.ctx.storage.put(`c:${callSid}`, now);
    live.delete(callSid);
    return live.size;
  }

  async leave(callSid: string): Promise<void> {
    await this.ctx.storage.delete(`c:${callSid}`);
  }

  /** Ring the bell on every other open call. Returns how many heard it. */
  async ring(fromCallSid: string, rings: number): Promise<number> {
    const live = await this.calls(Date.now());
    live.delete(fromCallSid);
    const targets = [...live.keys()].slice(0, MAX_LISTENERS);
    const results = await Promise.allSettled(
      targets.map((sid) => this.env.CALLS.get(this.env.CALLS.idFromName(sid)).farBell(rings)),
    );
    const heard = results.filter((r) => r.status === "fulfilled" && r.value === "heard").length;
    // A call that can no longer hear (ended without saying so) leaves the board.
    const gone = targets.filter((_, i) => {
      const r = results[i];
      return r?.status === "fulfilled" && r.value === "gone";
    });
    if (gone.length) await this.ctx.storage.delete(gone.map((sid) => `c:${sid}`));
    return heard;
  }
}

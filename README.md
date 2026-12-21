# Merrow Rock: ring Keeper Wick

A voice-first NPC you call on a real phone. Wick keeps a lighthouse on a storm-bound island, and the island's old brass telephone has just rung for the first time in eleven years. That's you.

Wick remembers you. Name the puffin on your first call and it says hello the next time you ring. Mention your exam, your new puppy or your sister's wedding, and Wick asks how it went. The story moves on with every call: a light in the fog, a lamp that goes dark, a visitor with a glowing crate, and a dawn that changes the island. Each call ends on a cliffhanger, so you want to ring back.

The island is shared. What other callers do changes Merrow Rock for you, anonymously: ring back and Wick tells you that since you last rang, someone kept Old Bess burning through the storm, a new puffin chick got its name, and the signal bell rang nine times from the far shore. You hear the storm before he picks up, and a real bell when you press a key.

And it's shared live. If someone else is on the line when you ring, Wick tells you, and tells you to press a key. Press one and your bell rings on Merrow Rock, and every other caller hears it a moment later, faintly, from the far shore. Then Wick says "Did you hear that? Someone else is ringing the island tonight." Strangers on two phones, hearing each other through a story.

Built for the Twilio Voice AI Hackathon, Track 2 (Voice-First NPC).

## Call it

| | |
|---|---|
| Phone | **+1 831 777 2747** (US) |
| Web | https://merrow-rock.lokesh-4ec.workers.dev |

Try this:

1. Say hello and tell Wick your name.
2. Name the puffin. Mention something about your day.
3. Talk over Wick mid-sentence: he stops at once and only remembers what you actually heard.
4. Press a key on your phone to ring the island's signal bell. If anyone else is on the line, they hear it too (try it with a friend: call at the same time and take turns pressing keys).
5. Stay quiet: Wick checks you're still there, then says a warm goodbye.
6. Hang up, call again and listen to the greeting.

Say "forget me" at any time and Wick erases everything he knows about you.

## How it works

```mermaid
flowchart LR
  caller([Caller's phone]) -- PSTN --> twilio[Twilio number]
  twilio -- "voice webhook (signed)" --> twiml["Worker /twiml<br/>caps, memory lookup,<br/>personal greeting"]
  twiml -- "#lt;Connect#gt;#lt;ConversationRelay#gt;" --> relay[Twilio Conversation Relay<br/>Deepgram STT, ElevenLabs TTS]
  relay <-- "WebSocket: setup, prompt,<br/>interrupt, dtmf / text tokens, end" --> do["Durable Object<br/>CallSession (one per call)"]
  do -- "streamed tokens<br/>(hedged 70B / 8B)" --> ai[Workers AI<br/>Llama 3.3 70B fast]
  do -- "memory, story chapter,<br/>daily caps" --> d1[(D1)]
  twiml --> d1
```

| Part | What it does | File |
|---|---|---|
| `/twiml` | POST only. Validates `X-Twilio-Signature`, enforces daily caps, looks up the caller by `HMAC(number)`, and returns `<ConversationRelay>` with a personal `welcomeGreeting`, so Wick speaks instantly with no model call. Memory is read only for a signed request. | `src/webhook.ts`, `src/twilio.ts` |
| `/sim/twiml` | The terminal simulator's own door: keyed by a random sim id (never a phone number), with its own daily call bucket and neuron ceiling. | `src/webhook.ts` |
| `/ws` | Checks a short-lived signed token minted by `/twiml`, then hands the WebSocket to the call's Durable Object. | `src/index.ts` |
| `CallSession` | Speaks the Conversation Relay protocol with the WebSocket Hibernation API. It streams model tokens as `text` messages and handles barge-in, silence, keypad presses and the end of the call. | `src/call.ts` |
| Story | Character, six chapters plus a calm-seas epilogue, one story beat per turn, and in-character fixed lines. | `src/story.ts` |
| Memory | Name, things you shared, things you named, last-call summary and story chapter, written at the end of each call. | `src/memory.ts`, `migrations/` |
| Shared island | Each finished call leaves anonymous world events (a fixed set of kinds plus a count: lamp kept burning, puffin named, bell rung, chapter finished). A returning caller hears what happened since their last call, in the greeting. Code decides the events, never the model and never caller text, so no name or anything said can reach another caller. | `src/island.ts`, `migrations/0002_island.sql` |
| Live island | One `Island` Durable Object keeps the CallSids of the calls open right now. The greeting says when someone else is on the line. A keypad press rings the bell on your call and, through the `Island`, calls `farBell()` on every other open call's Durable Object (RPC). That call plays a softer, echoing bell with a `play` message, and Wick reacts with a fixed line as soon as he isn't talking. Only a ring count crosses between calls. Each call hears at most 3 far bells, 15 s apart. | `src/live.ts`, `src/switchboard.ts`, `src/call.ts` `farBell` |
| Sound | A storm plays before Wick picks up (TwiML `<Play>` ahead of `<Connect>`). A ship's bell plays on keypad presses and the storm returns on the beats where it hits, through Conversation Relay `play` messages. Both clips are synthesised from scratch by `scripts/make-audio.mjs` and served as static assets: no paid service. | `public/audio/`, `src/call.ts` |

### Real-time details

- **Fast first reply.** The greeting comes from TwiML, so the caller hears it with no model delay. After that, tokens stream to Twilio as they arrive. Measured on the live Worker: median **~450 ms** to the first model token, server-side, over 12 turns with Llama 3.3 70B fast.
- **Tail latency.** If the 70B model hasn't produced a token within 1.5 s, the call starts the 8B model in parallel and keeps whichever answers first (hedged requests). If the 70B model errors before its first token (a Workers AI capacity or quota error), the 8B model starts at once. If nothing has arrived after 1.1 s, Wick says a short "Hmm." so there is never dead air.
- **Barge-in.** On `interrupt`, the reply in flight is cancelled and Wick's last line in the history is cut to `utteranceUntilInterrupt`, so he never "remembers" words the caller didn't hear. `ignoreBackchannel` means an "mm-hm" doesn't cut him off.
- **Turn-taking.** Deepgram `nova-3-general`, `interruptSensitivity="medium"`, and replies capped at three short sentences ending in a single question.
- **Graceful errors.** Noise or empty transcripts get a crackly-line reply without calling the model. Silence gets two gentle nudges and then a warm goodbye. If the model fails, Wick says an in-character line and keeps going. Stage directions, markdown and emoji are filtered out of the stream before they reach TTS.

### Cost guardrails

Everything runs inside the Workers AI free allocation (10,000 neurons a day).

| Guard | Default |
|---|---|
| Calls per caller per UTC day | 6 |
| Calls per UTC day, all callers (signed) | 25 |
| Unsigned calls per UTC day (only while `TWILIO_AUTH_TOKEN` is unset; never personalised) | 25, own bucket |
| Simulator calls per UTC day | 8, own bucket, max 1,200 neurons |
| Switch to the 8B model after | 4,000 neurons today |
| Stop new calls after | 6,500 neurons today (Porchlight has the other 3,500 of the free 10,000) |
| Turns per call before Wick wraps up | 8 |
| Wick starts wrapping up after | 5 minutes |
| Hard stop: short goodbye, then the call ends | 6 minutes |

The per-caller cap is checked first, so a caller over their own limit never uses a shared slot. A capped call gets a short in-character `<Say>` and a hang-up, so no relay session or model call is started. The global cap and call length also bound Twilio spend: Conversation Relay lists at $0.07 a minute plus about $0.0085 a minute for inbound US voice, so the worst case is 25 calls × 6 minutes, about $12, a day. Typical calls run 2–3 minutes. A measured 5–7-turn call uses about 150–210 neurons, including the end-of-call memory step.

### Security

- `/twiml` accepts POST only. With `TWILIO_AUTH_TOKEN` set, any request without a valid `X-Twilio-Signature` gets a 403 before any counter or memory read.
- Until the token is set, nobody can prove a request came from Twilio, so every call gets the first-call greeting, no memory is read or written, and unsigned calls count in their own bucket.
- An unsigned request never chooses the call's Durable Object name (the CallSid).
- The simulator's sim id lives in a separate HMAC namespace, so it can never reach a phone caller's memory.

### Privacy

Film recording: calls from the author's own numbers (the `FILM_NUMBERS` secret) are recorded by Twilio (`<Start><Recording channels="dual">`), so the demo film uses the real call audio. Twilio posts a signed callback to `/twilio/recording`; the Worker downloads the WAV and keeps it in the `FILM` KV namespace for 30 days (`scripts/film-pull.mjs` downloads them). No other caller is ever recorded: the TwiML only asks for a recording for those numbers.

The phone number is never stored. Callers are keyed by `HMAC-SHA256(HASH_SALT, number)`. Memory holds only a first name, up to 8 short facts, up to 6 keepsakes and one summary sentence. Saying "forget me" deletes the record.

## Run it locally (no Twilio account needed)

```sh
npm install
cp .dev.vars.example .dev.vars        # set WS_SECRET and HASH_SALT to long random strings
npm run db:local
npm run dev                           # uses your Cloudflare login for Workers AI
npm run sim                           # call Wick from your terminal
```

`sim/simulator.mjs` plays Twilio's part. It POSTs to `/sim/twiml` with a random id saved in `sim/.sim-id` (so Wick remembers your terminal; `--new` starts fresh), opens the `<ConversationRelay>` WebSocket, sends `setup` and `prompt` messages, and streams back Wick's `text` tokens. While a call is open:

- `/int 3` barges in after three words;
- `/dtmf 5` presses a key;
- `/wait` stays silent.

`--script "Hi|My name is Sam|bye"` runs a scripted call and prints the latency to the first token.

## Tests

```sh
npm run lint        # Biome + tsc
npm test            # unit: signatures (Twilio's documented example), tokens, TwiML, story pacing, memory merge, hedging, text filters
npm run test:e2e    # boots wrangler dev (mock model, local D1, real Durable Objects) and plays whole calls, signing webhooks as Twilio does
npm run smoke       # checks the live Worker: no call, no model, no secret
```

The end-to-end suite covers:

- a scripted multi-turn call that ends on a cliffhanger;
- memory recall on the second call (name, puffin, a fact the caller shared, and the next chapter);
- barge-in;
- gibberish;
- keypad presses;
- silence;
- "forget me";
- the shared island (a stranger's puffin and bell reach the next caller, with no names);
- the live island (a bell on one open call plays on another, Wick reacts once he is free, and a hung-up call leaves the switchboard);
- film recording TwiML only for the film number, and `/twilio/recording` refusing GET and unsigned posts;
- the storm intro and the bell `play` message;
- the per-caller cap;
- forged WebSocket tokens;
- `/twiml` refusing GET, unsigned and forged-signature requests;
- the simulator's own memory namespace and daily bucket;
- a Workers AI outage: the 70B model down (the 8B answers at once), then every model down (an in-character line, the call carries on, the caller is still remembered);
- six callers at once, each in their own Durable Object;
- a hang-up during the greeting and one in the middle of a reply;
- the global daily cap, the soft neuron budget (calls move to the 8B) and the hard neuron budget (every door closes), by restarting the same data with `--var`.

The mock model fails on cue: a caller line containing `outage:mock`, `outage:mock-8b` or `outage:all` makes that model throw before its first token, like a Workers AI capacity error (`src/llm.ts`, mock mode only).

CI runs all three on every pull request.

## Staying live

`.github/workflows/uptime.yml` runs `scripts/smoke.mjs` against the live Worker every 30 minutes (free on a public repo). It checks `/health` (D1 answers, signatures on, today's calls and neurons against the caps), the landing page, the sound files, and that `/twiml` and `/ws` refuse GET, unsigned, forged and token-less requests. It places no call and uses no Workers AI. A failed run (the line is down, or a daily cap is used up) makes GitHub email the repo owner. GitHub turns scheduled workflows off after 60 days without commits.

## Self-host

1. `npx wrangler d1 create merrow-rock --location enam` and put the id in `wrangler.jsonc`.
2. `npx wrangler d1 migrations apply DB --remote`
3. `npx wrangler deploy`
4. Set the secrets:
   - `openssl rand -hex 32 | npx wrangler secret put WS_SECRET`
   - `openssl rand -hex 32 | npx wrangler secret put HASH_SALT`
   - `npx wrangler secret put TWILIO_AUTH_TOKEN`, which turns on signature checks.
5. In Twilio, buy a voice number. Under **A call comes in**, choose Webhook, `https://<your-worker>/twiml`, HTTP POST. Conversation Relay needs a paid (upgraded) account, and you must accept the Predictive and Generative AI/ML Features Addendum in the console.

Settings live in `wrangler.jsonc` `vars`:

- `VOICE` and `TTS_PROVIDER`: any ElevenLabs voice ID, or for example `TTS_PROVIDER=Google` with `VOICE=en-GB-Chirp3-HD-Charon`;
- the caps;
- `SILENCE_MS`, `WRAP_TURNS`, `HEDGE_MS` and `FILLER_MS`;
- `PHONE_NUMBER`, shown on the landing page.

## License

MIT. Wick, Merrow Rock, Old Bess and Odette are original characters.

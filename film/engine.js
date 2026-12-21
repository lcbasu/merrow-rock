// Film engine: every frame is a pure function of t (seconds). window.seek(t) sets the whole stage.
//
// Inputs (written by tools/cut.mjs into build/timeline.js):
//   window.FILM = { total, beats: [...] }   beats in film order, each { kind, id, start, len, ... }
//     kind "scene": a static scene <section class="scene" id="s-<id>">, animated by window.SCENES[id](u, len, el)
//     kind "call":  real call audio from a Twilio recording, drawn as a live call card:
//                   { call, label, caption, chip, srcStart, words: [{ w, t, e, spk }], events: [{ t, type }] }
//   window.ENV = { <call>: { hz, caller: [0..1], agent: [0..1] } }   loudness envelope per channel, source time
// The page supplies the theme (CSS variables) and the static scenes; this file draws the calls.
(() => {
  const $ = (id) => document.getElementById(id);
  const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
  const ease = (x) => {
    x = clamp(x);
    return x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2;
  };
  window.FILMKIT = {
    clamp,
    ease,
    show: (el, p, dy = 24) => {
      el.style.opacity = p;
      el.style.transform = `translateY(${(1 - p) * dy}px)`;
    },
  };

  const F = window.FILM;
  const ENV = window.ENV || {};
  const NAMES = window.CALL_NAMES || { caller: "Caller", agent: "Agent" };
  const FADE = 0.45;

  // ---------- the call card (built once) ----------
  const stage = document.createElement("section");
  stage.className = "scene call";
  stage.id = "s-call";
  stage.innerHTML = `
    <div class="cl-head"><span class="cl-live"><i></i>Live call</span><span class="cl-label" id="cl-label"></span></div>
    <h2 class="cl-cap" id="cl-cap"></h2>
    <div class="cl-phone">
      <div class="cl-num" id="cl-num"></div>
      <div class="cl-time" id="cl-time">0:00</div>
      <canvas id="cl-wave" width="1200" height="300"></canvas>
      <div class="cl-lanes"><span class="cl-k cl-k-agent" id="cl-k-agent"></span><span class="cl-k cl-k-caller" id="cl-k-caller"></span></div>
      <div class="cl-event" id="cl-event"></div>
    </div>
    <div class="cl-script" id="cl-script"></div>
    <div class="cl-note" id="cl-note"></div>
    <div class="cl-chip" id="cl-chip"></div>
    <div class="cl-real">Real call audio, recorded by Twilio. Captions from the recording.</div>`;
  document.body.appendChild(stage);
  $("cl-k-agent").textContent = NAMES.agent;
  $("cl-k-caller").textContent = NAMES.caller;
  $("cl-num").textContent = window.CALL_NUMBER || "";
  const ctx = $("cl-wave").getContext("2d");
  const css = getComputedStyle(document.documentElement);
  const COL = {
    caller: css.getPropertyValue("--caller").trim() || "#9ad",
    agent: css.getPropertyValue("--agent").trim() || "#fc6",
  };

  const level = (env, lane, srcT) => {
    if (!env) return 0;
    const a = env[lane];
    const i = srcT * env.hz;
    const i0 = Math.floor(i);
    if (i0 < 0 || i0 + 1 >= a.length) return 0;
    return a[i0] + (a[i0 + 1] - a[i0]) * (i - i0);
  };

  function drawWave(env, srcT) {
    const W = 1200,
      H = 300,
      span = 6,
      bars = 120;
    ctx.clearRect(0, 0, W, H);
    for (const [lane, y0, dir] of [
      ["agent", H / 2 - 6, -1],
      ["caller", H / 2 + 6, 1],
    ]) {
      ctx.fillStyle = COL[lane];
      for (let i = 0; i < bars; i++) {
        const tt = srcT - span + (i / bars) * span;
        const v = clamp(level(env, lane, tt));
        const h = Math.max(2, v * (H / 2 - 16));
        const x = (i / bars) * W;
        ctx.globalAlpha = 0.25 + 0.75 * (i / bars);
        ctx.fillRect(x, dir < 0 ? y0 - h : y0, W / bars - 3, h);
      }
    }
    ctx.globalAlpha = 1;
  }

  const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  const esc = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

  // Group words into speaker turns once per beat.
  for (const b of F.beats) {
    if (b.kind !== "call") continue;
    b.turns = [];
    for (const w of b.words) {
      const last = b.turns[b.turns.length - 1];
      if (last && last.spk === w.spk && w.t - last.words[last.words.length - 1].e < 1.6) last.words.push(w);
      else b.turns.push({ spk: w.spk, words: [w] });
    }
  }

  function drawScript(b, t) {
    const started = b.turns.filter((x) => x.words[0].t <= t + 0.05);
    const shown = started.slice(-3);
    $("cl-script").innerHTML = shown
      .map((turn, k) => {
        const words = turn.words
          .map((w) => {
            const cls = w.t > t ? "w-next" : w.e > t ? "w-now" : "w-said";
            return `<span class="${cls}">${esc(w.w)}</span>`;
          })
          .join(" ");
        const age = shown.length - 1 - k;
        return `<p class="ln ln-${turn.spk}" style="opacity:${age === 0 ? 1 : age === 1 ? 0.55 : 0.3}"><b>${NAMES[turn.spk] ?? turn.spk}</b>${words}</p>`;
      })
      .join("");
  }

  function drawEvent(b, t) {
    const el = $("cl-event");
    const e = [...(b.events || [])].reverse().find((x) => t >= x.t && t < x.t + 5);
    if (!e) {
      el.style.opacity = 0;
      return;
    }
    const u = t - e.t;
    el.innerHTML = window.EVENT_HTML?.[e.type] || esc(e.type);
    el.style.opacity = clamp(Math.min(u / 0.25, (5 - u) / 0.5));
    el.style.transform = `scale(${1 + 0.06 * Math.sin(u * 9) * Math.exp(-u * 1.2)})`;
  }

  // ---------- seek ----------
  // A beat fades in over the one before it (later beats sit on top), so the frame never
  // washes through an empty stage. Two call beats in a row cut straight across.
  window.seek = (t) => {
    if (window.BACKDROP) window.BACKDROP(t);
    let call = null;
    F.beats.forEach((b, i) => {
      const prev = F.beats[i - 1];
      const fade = prev && prev.kind === "call" && b.kind === "call" ? 0 : i === 0 ? 0 : FADE;
      const u = t - b.start;
      const next = F.beats[i + 1];
      const tail = next ? (next.kind === "call" && b.kind === "call" ? 0 : FADE) : 0;
      const on = u >= -fade && u < b.len + tail;
      const alpha = on ? (fade ? clamp((u + fade) / fade) : 1) : 0;
      if (b.kind === "scene") {
        const el = $(`s-${b.id}`);
        el.style.opacity = alpha;
        el.style.zIndex = 10 + i;
        el.style.display = on ? "" : "none";
        if (on && window.SCENES && window.SCENES[b.id]) window.SCENES[b.id](Math.max(0, u), b.len, el, t);
      } else if (on && (!call || u >= -fade)) {
        call = { b, i, alpha, u: Math.max(0, u) };
      }
    });
    if (call) {
      const { b, i, u } = call;
      const src = b.srcStart + u;
      $("cl-label").textContent = b.label || "";
      $("cl-cap").textContent = b.caption || "";
      window.FILMKIT.show($("cl-cap"), ease(u / 0.6), 16);
      $("cl-note").textContent = b.note || "";
      $("cl-note").style.opacity = b.note ? ease((u - 1.2) / 0.6) : 0;
      $("cl-chip").innerHTML = b.chip || "";
      $("cl-chip").style.opacity = b.chip ? ease((u - 0.8) / 0.6) : 0;
      $("cl-time").textContent = fmt(Math.max(0, src - (b.callStart || 0)));
      drawWave(ENV[b.call], src);
      drawScript(b, b.start + u);
      drawEvent(b, b.start + u);
      stage.style.opacity = call.alpha;
      stage.style.zIndex = 10 + i;
      stage.style.display = "";
    } else {
      stage.style.display = "none";
    }
  };
  window.TIMELINE = { total: F.total };
  window.seek(0);
})();

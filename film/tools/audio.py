#!/usr/bin/env python3
"""The film's sound: the real call audio from the recordings, placed per build/audio-plan.json,
over a quiet synthesised score that dips under every call. No voices are generated.
Writes build/audio.wav (48 kHz stereo, -14 LUFS, true peak -1.5 dB).
  python3 tools/audio.py
"""
import json
import subprocess
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
SR = 48000
cuts = json.load(open(ROOT / "cuts.json"))
plan = json.load(open(ROOT / "build" / "audio-plan.json"))
score_cfg = cuts.get("score", {})


def load(wav):
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(ROOT / wav), "-f", "f32le", "-ac", "2", "-ar", str(SR), "-"],
        check=True,
        capture_output=True,
    ).stdout
    return np.frombuffer(raw, dtype=np.float32).reshape(-1, 2).copy()


def speech_rms(x):
    """RMS over the loud frames only, so silence doesn't skew the level match."""
    hop = SR // 20
    n = len(x) // hop
    if n == 0:
        return 1e-3
    r = np.sqrt(np.mean(x[: n * hop].reshape(n, hop) ** 2, axis=1))
    loud = r[r > np.percentile(r, 70)]
    return float(np.mean(loud)) if len(loud) else 1e-3


total = plan["total"] + 0.5
N = int(total * SR)
calls = np.zeros(N, dtype=np.float32)
duck = np.zeros(N, dtype=np.float32)  # 1 where a call plays
cache = {}
for seg in plan["segments"]:
    if seg["wav"] not in cache:
        x = load(seg["wav"])
        a, c = x[:, seg["agentCh"]], x[:, 1 - seg["agentCh"]]
        # Level-match the two sides of the line (the caller's phone is usually quieter).
        target = 0.08
        cache[seg["wav"]] = a * (target / speech_rms(a)) * 0.95 + c * (target / speech_rms(c))
    src = cache[seg["wav"]]
    s0, s1 = int(seg["srcStart"] * SR), int(seg["srcEnd"] * SR)
    clip = src[s0:s1].copy() * seg.get("gain", 1)
    f = int(0.025 * SR)
    if len(clip) > 2 * f:
        clip[:f] *= np.linspace(0, 1, f)
        clip[-f:] *= np.linspace(1, 0, f)
    d0 = int(seg["start"] * SR)
    calls[d0 : d0 + len(clip)] += clip[: N - d0]
    duck[d0 : d0 + len(clip)] = 1

# ---- score: slow warm chords (I vi IV V), soft partials, gentle swell ----
root = {"C": 130.81, "D": 146.83, "E": 164.81, "F": 174.61, "G": 196.0, "A": 220.0}[score_cfg.get("key", "D")]
semis = [[0, 4, 7, 12], [-3, 0, 4, 9], [-7, -3, 0, 5], [-5, -1, 2, 7]]
bar = score_cfg.get("bar", 4.0)
t = np.arange(N) / SR
music = np.zeros(N, dtype=np.float64)
nb = int(np.ceil(total / bar)) + 1
for k in range(nb):
    chord = semis[k % 4]
    a0, a1 = int(max(0, (k * bar - 0.3)) * SR), min(N, int((k * bar + bar + 1.2) * SR))
    if a0 >= N:
        break
    tt = t[a0:a1] - k * bar
    env = np.clip(tt / 1.2, 0, 1) * np.clip((bar + 1.2 - tt) / 1.4, 0, 1)
    for i, s in enumerate(chord):
        f0 = root * 2 ** (s / 12)
        music[a0:a1] += env * (0.5 * np.sin(2 * np.pi * f0 * tt) + 0.12 * np.sin(2 * np.pi * 2 * f0 * tt + i)) / 4
    # a soft plucked note on each bar, an octave up
    f1 = root * 2 * 2 ** (chord[(k * 3) % 4] / 12)
    pl = np.exp(-np.clip(tt, 0, None) / 0.9) * (tt >= 0)
    music[a0:a1] += 0.18 * pl * np.sin(2 * np.pi * f1 * tt)
if score_cfg.get("mood") == "sea":
    rng = np.random.default_rng(7)
    noise = rng.standard_normal(N)
    k = int(SR * 0.004)
    sea = np.convolve(noise, np.ones(k) / k, mode="same")
    swell = 0.55 + 0.45 * np.sin(2 * np.pi * t / 7.5) ** 2
    music += 0.08 * sea * swell
music /= np.max(np.abs(music)) + 1e-9

# duck: -26 dB under calls, -15 dB in scenes, 0.5 s ramps
k = int(0.5 * SR)
ramp = np.convolve(duck, np.ones(k) / k, mode="same")
gain = 10 ** ((-15 - 11 * ramp) / 20)
fade = np.clip(t / 1.5, 0, 1) * np.clip((total - t) / 2.5, 0, 1)
mix = calls + (music * gain * fade).astype(np.float32) * 0.9
stereo = np.stack([mix, mix], axis=1).astype(np.float32)
raw = ROOT / "build" / "audio-raw.f32"
stereo.tofile(raw)
subprocess.run(
    ["ffmpeg", "-v", "error", "-y", "-f", "f32le", "-ar", str(SR), "-ac", "2", "-i", str(raw),
     "-af", "loudnorm=I=-14:TP=-1.5:LRA=11", "-ar", str(SR), str(ROOT / "build" / "audio.wav")],
    check=True,
)
raw.unlink()
print(f"audio: {total:.1f} s, {len(plan['segments'])} call segments")

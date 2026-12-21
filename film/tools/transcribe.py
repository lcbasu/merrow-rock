#!/usr/bin/env python3
"""Word times and loudness for each film recording (heavy: run on the render box, not a laptop).

For every dual-channel WAV in footage/calls/ this writes
  build/words/<name>.json  {"duration": s, "channels": [[{"w","s","e"}...], [...]]}
  build/env/<name>.json    {"hz": 30, "channels": [[0..1 ...], [...]]}
Channels are transcribed separately (the caller and the agent are on different tracks), so a
word's speaker is known without diarisation.

  python3 tools/transcribe.py [model]     # default: medium (multilingual: Hindi calls work too)
"""
import json
import subprocess
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
CALLS = ROOT / "footage" / "calls"
OUT_W = ROOT / "build" / "words"
OUT_E = ROOT / "build" / "env"
HZ = 30


def channels(wav: Path):
    """Both channels as float32 at 16 kHz (whisper's rate)."""
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(wav), "-f", "f32le", "-ac", "2", "-ar", "16000", "-"],
        check=True,
        capture_output=True,
    ).stdout
    a = np.frombuffer(raw, dtype=np.float32).reshape(-1, 2)
    return [np.ascontiguousarray(a[:, 0]), np.ascontiguousarray(a[:, 1])]


def envelope(x: np.ndarray, sr=16000):
    hop = sr // HZ
    n = len(x) // hop
    rms = np.sqrt(np.mean(x[: n * hop].reshape(n, hop) ** 2, axis=1) + 1e-12)
    db = 20 * np.log10(rms)
    # -55 dB -> 0, -12 dB -> 1: speech fills the lane, line hiss stays flat.
    return np.clip((db + 55) / 43, 0, 1).round(3).tolist()


def main():
    from faster_whisper import WhisperModel

    model_name = sys.argv[1] if len(sys.argv) > 1 else "medium"
    model = WhisperModel(model_name, device="cpu", compute_type="int8")
    cuts = json.load(open(ROOT / "cuts.json"))
    vocab = cuts.get("vocab")  # names whisper should spell right
    OUT_W.mkdir(parents=True, exist_ok=True)
    OUT_E.mkdir(parents=True, exist_ok=True)
    wavs = sorted(CALLS.glob("*.wav"))
    if not wavs:
        sys.exit(f"no recordings in {CALLS}: run scripts/film-pull.mjs first")
    for wav in wavs:
        dest = OUT_W / f"{wav.stem}.json"
        chans = channels(wav)
        json.dump({"hz": HZ, "channels": [envelope(c) for c in chans]}, open(OUT_E / f"{wav.stem}.json", "w"))
        if dest.exists():
            print("cached", wav.name)
            continue
        out = []
        for i, audio in enumerate(chans):
            segs, info = model.transcribe(
                audio,
                word_timestamps=True,
                condition_on_previous_text=False,
                vad_filter=True,
                vad_parameters={"min_silence_duration_ms": 400},
                beam_size=5,
                initial_prompt=vocab,
            )
            words = [
                {"w": w.word.strip(), "s": round(w.start, 3), "e": round(w.end, 3)}
                for s in segs
                for w in (s.words or [])
                if w.word.strip()
            ]
            print(f"{wav.name} ch{i}: {len(words)} words, language {info.language}")
            out.append(words)
        json.dump({"duration": round(len(chans[0]) / 16000, 3), "channels": out}, open(dest, "w"), ensure_ascii=False)


if __name__ == "__main__":
    main()

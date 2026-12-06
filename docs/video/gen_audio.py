"""Generate the narration of docs/video/guida-utente.html with Kokoro (local neural TTS, kokoro-onnx).

Run it again after a change to a caption, from the repository root:
  pip install kokoro-onnx soundfile
  download kokoro-v1.0.onnx and voices-v1.0.bin into <voices dir> from
  https://github.com/thewh1teagle/kokoro-onnx/releases/tag/model-files-v1.0
  python docs/video/gen_audio.py docs/video/guida-utente.html <voices dir> docs/video/audio
Needs ffmpeg and ffprobe on the PATH.

Usage: python gen_audio.py <html> <voices dir> <out dir>
Writes <out>/<lang>/<NN>.mp3, one file per caption in page order, and prints the timing check.
"""
import json, re, subprocess, sys
from pathlib import Path
import soundfile as sf
from kokoro_onnx import Kokoro

html, vdir, out = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
src = html.read_text(encoding="utf-8")
src = src[src.index("function buildScenes"):src.index("// ---------- engine")]

STR = r'"((?:[^"\\]|\\.)*)"'
tok = re.compile(r'dur:\s*(\d+)|\[\s*([\d.]+)\s*,\s*L\(' + STR + r'\s*,\s*' + STR + r'\)\s*\]')
scenes = []
for m in tok.finditer(src):
    if m.group(1):
        scenes.append({"dur": float(m.group(1)), "subs": []})
    else:
        scenes[-1]["subs"].append((float(m.group(2)), m.group(3), m.group(4)))
lines = []
for s in scenes:
    for i, (t, it, en) in enumerate(s["subs"]):
        nxt = s["subs"][i + 1][0] if i + 1 < len(s["subs"]) else s["dur"]
        lines.append({"slot": nxt - t, "it": it, "en": en})
print("captions:", len(lines))

def clean(text, lang):
    text = re.sub(r"[«»“”]", "", text.replace("\\'", "'"))
    text = re.sub(r"\bCtrl\b", "Control", text)
    if lang == "it":
        text = text.replace("HiveVault", "Haiv Volt").replace("Ctrl", "Control")
        text = re.sub(r"\bOCR\b", "o ci erre", text)
        text = re.sub(r"\bPDF\b", "pi di effe", text)
        text = re.sub(r"\bMaiuscolo\b", "maiuscolo", text)
    return text

# voice, espeak language, speed
VOICES = {"it": ("if_sara", "it", 1.05), "en": ("af_heart", "en-us", 1.05)}
kokoro = Kokoro(str(vdir / "kokoro-v1.0.onnx"), str(vdir / "voices-v1.0.bin"))
report = {}
for lang, (voice, espeak, speed) in VOICES.items():
    d = out / lang
    d.mkdir(parents=True, exist_ok=True)
    report[lang] = []
    for n, line in enumerate(lines):
        wav = d / f"{n:02d}.wav"
        samples, rate = kokoro.create(clean(line[lang], lang), voice=voice, speed=speed, lang=espeak)
        sf.write(str(wav), samples, rate)
        mp3 = d / f"{n:02d}.mp3"
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(wav),
                        "-af", "silenceremove=start_periods=1:start_threshold=-50dB,areverse,silenceremove=start_periods=1:start_threshold=-50dB,areverse",
                        "-ac", "1", "-ar", "24000", "-b:a", "64k", str(mp3)], check=True)
        wav.unlink()
        secs = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(mp3)],
                                    capture_output=True, text=True, check=True).stdout)
        report[lang].append(round(secs, 2))
        if secs > line["slot"]:
            print(f"{lang} {n:02d}: {secs:.1f}s > slot {line['slot']:.1f}s  {line[lang][:60]}")
    over = sum(max(0, a - l["slot"] + 0.3) for a, l in zip(report[lang], lines))
    print(lang, "total speech", round(sum(report[lang]), 1), "s; added wait about", round(over, 1), "s")
(out / "durations.json").write_text(json.dumps(report), encoding="utf-8")

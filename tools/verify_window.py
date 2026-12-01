#!/usr/bin/env python3
"""verify_window.py — does the 24s the video shows actually say what the LRC claims?

Extracts the clip window's audio, transcribes it with Gemini (flash-lite first —
the volume model), and compares that transcription against the lyric lines the
renderer will display in the same window. Low overlap = the timing is for a
different cut of the song.

  python3 tools/verify_window.py            # all jobs
  python3 tools/verify_window.py a-lot      # one job
"""
import base64, difflib, glob, json, os, re, subprocess, sys, urllib.request, urllib.error

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ENV = os.path.expanduser("~/Desktop/AI-api-keys-and-tokens/Gemini.env")
BASE = "https://generativelanguage.googleapis.com"
CHAIN = ["gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemini-3.5-flash"]
TMP = "/home/Alucard/.hermes/cache/scratch/mc-verify"
FFMPEG = "/usr/sbin/ffmpeg"


def keys():
    out = []
    for line in open(ENV):
        s = line.strip()
        if s and not s.startswith("#"):
            m = re.match(r"^([A-Za-z0-9_]+)\s*=\s*(.+)$", s)
            if m and m.group(1).startswith("GEMINI_") and m.group(2).strip().strip('"').strip("'"):
                out.append((m.group(1), m.group(2).strip().strip('"').strip("'")))
    return out


def norm(s):
    s = re.sub(r"[\(\[].*?[\)\]]", " ", s.lower())
    s = re.sub(r"[^a-z0-9' ]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def asr(path, prompt, model, key):
    b64 = base64.b64encode(open(path, "rb").read()).decode()
    body = {"contents": [{"role": "user", "parts": [
        {"inline_data": {"mime_type": "audio/mp3", "data": b64}},
        {"text": prompt}]}],
        "generationConfig": {"temperature": 0.0, "maxOutputTokens": 2048}}
    req = urllib.request.Request(f"{BASE}/v1beta/models/{model}:generateContent?key={key}",
                                 method="POST", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=300) as r:
        d = json.load(r)
    return "".join(p.get("text", "") for p in d["candidates"][0]["content"]["parts"])


def listen(path, prompt):
    last = ""
    for name, k in keys():
        for model in CHAIN:
            try:
                return asr(path, prompt, model, k), model
            except urllib.error.HTTPError as e:
                last = f"{model} HTTP {e.code}"
                if e.code == 429:
                    break
            except Exception as e:
                last = f"{model} {type(e).__name__}"
    raise RuntimeError(last)


def main():
    os.makedirs(TMP, exist_ok=True)
    want = sys.argv[1:] or [os.path.basename(os.path.dirname(p))
                            for p in sorted(glob.glob(f"{ROOT}/jobs/*/card.json"))]
    for slug in want:
        card = json.load(open(f"{ROOT}/jobs/{slug}/card.json"))
        lines = []
        for raw in open(f"{ROOT}/jobs/{slug}/{card['lrc']}").read().split("\n"):
            m = re.search(r"\[(\d{1,2}):(\d{2})[.:](\d{1,3})\]", raw)
            if m:
                t = int(m.group(1)) * 60 + int(m.group(2)) + int(m.group(3)) / 100
                txt = re.sub(r"\[[^\]]*\]", "", raw).strip()
                if txt:
                    lines.append((t, txt))
        start = float(card["start"]); clip = float(card["clip"] or 24)
        exp = [tx for t, tx in lines if start - 0.6 <= t <= start + clip]
        a = f"{TMP}/{slug}.mp3"
        subprocess.run([FFMPEG, "-v", "error", "-y", "-ss", str(max(0, start - 1)), "-t", str(clip + 2),
                        "-i", card["song"], "-ac", "1", "-ar", "16000", "-b:a", "48k", a], check=True)
        prompt = (f"This is a {clip+2:.0f}-second excerpt of the song \"{card['title']}\" by {card['artist']}. "
                  "Transcribe the words being sung or rapped, in order, one line per phrase. "
                  "Output only the transcription, nothing else.")
        try:
            got, model = listen(a, prompt)
        except Exception as e:
            print(f"{slug:18} ASR FAILED {e}"); continue
        g = norm(got); e = norm(" ".join(exp))
        ratio = difflib.SequenceMatcher(a=e.split(), b=g.split(), autojunk=False).ratio()
        flag = "OK " if ratio >= 0.6 else ("?  " if ratio >= 0.35 else "BAD")
        print(f"{flag} {slug:18} overlap={ratio:.2f}  ({model})")
        if ratio < 0.6:
            print(f"      video says: {got.strip()[:150]!r}")
            print(f"      lrc  claims: {' / '.join(exp[:4])[:150]!r}")


if __name__ == "__main__":
    main()

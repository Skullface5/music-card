#!/usr/bin/env python3
"""sync_lrc_gemini.py — retime a job's lyrics against its own audio with Gemini.

Use when LRCLIB's timing is for a different cut AND no duration-matched YouTube
upload has captions (so sync_lrc.py can't work). Gemini listens to the whole
song, returns its own line-by-line timing, and the job's existing lyric TEXT is
monotonically aligned onto those times.

  python3 tools/sync_lrc_gemini.py --slug superhero --apply
"""
import argparse, base64, difflib, json, os, re, subprocess, sys, urllib.request, urllib.error

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ENV = os.path.expanduser("~/Desktop/AI-api-keys-and-tokens/Gemini.env")
BASE = "https://generativelanguage.googleapis.com"
CHAIN = ["gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemini-3.5-flash"]
TMP = "/home/Alucard/.hermes/cache/scratch/mc-gemini-sync"
FFMPEG = "/usr/sbin/ffmpeg"
PROMPT = ("Transcribe this song line by line. For each line output its start time in seconds "
          "as [m:ss.cc] followed by the words, like this:\n[0:12.40] first line here\n"
          "[0:15.10] second line here\nUse one line per sung phrase, in order, and output nothing else.")


def keys():
    out = []
    for line in open(ENV):
        s = line.strip()
        if s and not s.startswith("#"):
            m = re.match(r"^([A-Za-z0-9_]+)\s*=\s*(.+)$", s)
            if m and m.group(1).startswith("GEMINI_") and m.group(2).strip().strip('"').strip("'"):
                out.append((m.group(1), m.group(2).strip().strip('"').strip("'")))
    return out


def norm(w):
    return re.sub(r"[^a-z0-9']", "", w.lower())


def ask(path, model, key):
    b64 = base64.b64encode(open(path, "rb").read()).decode()
    body = {"contents": [{"role": "user", "parts": [
        {"inline_data": {"mime_type": "audio/mp3", "data": b64}}, {"text": PROMPT}]}],
        "generationConfig": {"temperature": 0.0, "maxOutputTokens": 8192}}
    req = urllib.request.Request(f"{BASE}/v1beta/models/{model}:generateContent?key={key}",
                                 method="POST", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=600) as r:
        d = json.load(r)
    return "".join(p.get("text", "") for p in d["candidates"][0]["content"]["parts"])


def timed(text):
    out = []
    for raw in text.split("\n"):
        m = re.search(r"\[(\d{1,2}):(\d{2})(?:[.:](\d{1,2}))?\]\s*(.+)", raw)
        if m:
            t = int(m.group(1)) * 60 + int(m.group(2)) + (int(m.group(3)) / 100.0 if m.group(3) else 0)
            out.append((t, m.group(4).strip()))
    out.sort()
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--slug", required=True)
    ap.add_argument("--apply", action="store_true")
    a = ap.parse_args()
    job = f"{ROOT}/jobs/{a.slug}"
    card = json.load(open(f"{job}/card.json"))
    os.makedirs(TMP, exist_ok=True)
    mp3 = f"{TMP}/{a.slug}.mp3"
    subprocess.run([FFMPEG, "-v", "error", "-y", "-i", card["song"], "-ac", "1", "-ar", "16000",
                    "-b:a", "48k", mp3], check=True)
    print(f"[{a.slug}] audio {os.path.getsize(mp3)/1e6:.1f} MB -> gemini")
    got, model = None, None
    for name, k in keys():
        for m in CHAIN:
            try:
                got = ask(mp3, m, k); model = f"{name}/{m}"; break
            except urllib.error.HTTPError as e:
                print(f"   {m} HTTP {e.code}")
                if e.code == 429:
                    break
            except Exception as e:
                print(f"   {m} {type(e).__name__}")
        if got:
            break
    if not got:
        sys.exit("all gemini attempts failed")
    asr = timed(got)
    print(f"   {model}: {len(asr)} timed lines")
    if len(asr) < 8:
        print(got[:400]); sys.exit("too few timed lines")

    # existing lyric text
    L = []
    for raw in open(f"{job}/{card['lrc']}").read().split("\n"):
        m = re.search(r"\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]", raw)
        if m:
            t = int(m.group(1)) * 60 + int(m.group(2)) + (int(m.group(3)) / (10 ** len(m.group(3))) if m.group(3) else 0)
            txt = re.sub(r"\[[^\]]*\]", "", raw).strip()
            if txt:
                L.append((t, txt))
    A = [(t, w) for t, line in asr for w in line.split()]
    b = [(i, w) for i, (_, line) in enumerate(L) for w in line.split()]
    A2 = [(t, norm(w)) for t, w in A if norm(w)]
    B2 = [(i, norm(w)) for i, w in b if norm(w)]
    sm = difflib.SequenceMatcher(a=[w for _, w in A2], b=[w for _, w in B2], autojunk=False)
    t_of = {}
    for blk in sm.get_matching_blocks():
        for k in range(blk.size):
            t_of[blk.b + k] = A2[blk.a + k][0]
    ratio = len(t_of) / max(1, len(B2))
    print(f"   alignment: {len(t_of)}/{len(B2)} words matched ({ratio:.2f})")
    first = {}
    for k, t in sorted(t_of.items()):
        i = B2[k][0]
        first.setdefault(i, t)
    idx = sorted(first)
    times = {}
    for i in range(len(L)):
        if i in first:
            times[i] = first[i]
        else:
            prev = max([k for k in idx if k < i], default=None)
            nxt = min([k for k in idx if k > i], default=None)
            times[i] = 0.0 if prev is None and nxt is None else (
                max(0.0, first[nxt] - 1.5) if prev is None else
                first[prev] + 2.0 if nxt is None else (first[prev] + first[nxt]) / 2)
    news = sorted((round(times[i], 2), L[i][1]) for i in range(len(L)))
    drifts = [round(news[i][0] - L[i][0], 1) for i in range(len(L))]
    print(f"   drift old->new: first {drifts[0]}  mid {drifts[len(drifts)//2]}  last {drifts[-1]}")

    def fmt(t):
        m = int(t // 60); s = t - m * 60
        return "[%02d:%05.2f]" % (m, s)

    if a.apply:
        open(f"{job}/{card['lrc']}", "w").write("\n".join(fmt(t) + x for t, x in news) + "\n")
        counts = {}
        for t, x in news:
            n = re.sub(r"\s+", " ", re.sub(r"[^a-z0-9 ]+", " ", re.sub(r"[\(\[].*?[\)\]]", "", x.lower()))).strip()
            if len(n) >= 22:
                counts.setdefault(n, []).append(t)
        pick = max(counts.items(), key=lambda kv: len(kv[1]), default=None)
        if pick and len(pick[1]) >= 2:
            card["start"] = round(max(0.0, pick[1][0] - 0.35), 2)
            json.dump(card, open(f"{job}/card.json", "w"), indent=2)
            open(f"{job}/card.json", "a").write("\n")
            print(f"   hook x{len(pick[1])} -> start={card['start']}")
        print(f"[{a.slug}] applied")


if __name__ == "__main__":
    main()

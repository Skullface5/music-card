#!/usr/bin/env python3
"""sync_lrc.py — retime a job's lyrics against the actual audio.

LRCLIB entries are often timed to a different cut than the file you own (music
video vs album version), which shows up as lyrics drifting out of sync. This
tool takes the job's existing lyric TEXT (accurate) and re-times every line
against word-level captions from a YouTube upload whose duration matches the
song file, using a sequence alignment between the two word streams.

  python3 tools/sync_lrc.py --slug tunnel-vision [--apply] [--video ID]

Without --apply it reports what it would change; with --apply it rewrites
jobs/<slug>/assets/<slug>.lrc and prints the new hook start.
"""
import argparse, difflib, json, os, re, subprocess, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE = os.path.expanduser("~/.hermes/cache/scratch/lyric-sync")


def sh(*a, **kw):
    return subprocess.run(a, capture_output=True, text=True, **kw)


def dur(path):
    r = sh("/usr/sbin/ffprobe", "-v", "error", "-show_entries", "format=duration",
           "-of", "default=nw=1:nk=1", path)
    try:
        return float(r.stdout.strip())
    except ValueError:
        return 0.0


def candidates(query, want):
    """YouTube uploads sorted by |duration - want|, with caption support tested later."""
    r = sh("yt-dlp", "--no-warnings", "--skip-download", "--print",
           "%(id)s\t%(duration)s\t%(channel)s\t%(title)s", f"ytsearch6:{query}")
    out = []
    for line in r.stdout.splitlines():
        parts = line.split("\t")
        if len(parts) != 4:
            continue
        vid, d, ch, ti = parts
        try:
            d = float(d)
        except ValueError:
            continue
        out.append((abs(d - want), d, vid, ch, ti))
    out.sort()
    return out


def fetch_words(vid):
    os.makedirs(CACHE, exist_ok=True)
    for f in os.listdir(CACHE):
        if f.startswith(vid):
            os.remove(os.path.join(CACHE, f))
    r = sh("yt-dlp", "--no-warnings", "--skip-download", "--write-auto-subs",
           "--sub-langs", "en", "--sub-format", "json3", "-o", f"{CACHE}/%(id)s.%(ext)s",
           f"https://www.youtube.com/watch?v={vid}")
    p = f"{CACHE}/{vid}.en.json3"
    if not os.path.exists(p):
        return []
    d = json.load(open(p))
    words = []
    for ev in d.get("events", []):
        if "segs" not in ev:
            continue
        t0 = ev.get("tStartMs", 0)
        for s in ev["segs"]:
            for tok in s.get("utf8", "").split():
                words.append(((t0 + s.get("tOffsetMs", 0)) / 1000.0, tok))
    return words


def norm(w):
    return re.sub(r"[^a-z0-9']", "", w.lower())


def parse_lrc(txt):
    """Mirror render.mjs exactly: collect all stamps (empty text included),
    stable-sort by time, collapse duplicate timestamps, THEN drop empties."""
    out = []
    for raw in txt.split("\n"):
        m = re.search(r"\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]", raw)
        if not m:
            continue
        t = int(m.group(1)) * 60 + int(m.group(2)) + (int(m.group(3)) / (10 ** len(m.group(3))) if m.group(3) else 0)
        out.append((t, re.sub(r"\[[^\]]*\]", "", raw).strip()))
    out.sort(key=lambda x: x[0])
    ded = []
    for t, text in out:
        if ded and abs(t - ded[-1][0]) <= 0.001:
            continue
        ded.append((t, text))
    return [(t, text) for t, text in ded if text]


def align(lines, words):
    """lyric lines -> new start times + per-word times, via word-level alignment."""
    STOP = {"music", "__"}
    A = [(t, norm(w)) for t, w in words if norm(w) and norm(w) not in STOP]
    lw = []
    for i, (_, text) in enumerate(lines):
        for k, tok in enumerate(text.split()):
            n = norm(tok)
            if n:
                lw.append((i, k, n))
    if not A or not lw:
        return None, 0.0, None
    a = [w for _, w in A]
    b = [w for _, _, w in lw]
    sm = difflib.SequenceMatcher(a=a, b=b, autojunk=False)
    t_of = {}
    for blk in sm.get_matching_blocks():
        for k in range(blk.size):
            t_of[blk.b + k] = A[blk.a + k][0]
    ratio = len(t_of) / len(b)
    per_line = {}
    for k, t in t_of.items():
        i = lw[k][0]
        per_line.setdefault(i, []).append(t)
    times = {i: min(ts) for i, ts in per_line.items()}
    idx = sorted(times)
    for i in range(len(lines)):
        if i in times:
            continue
        prev = max([k for k in idx if k < i], default=None)
        nxt = min([k for k in idx if k > i], default=None)
        if prev is None and nxt is None:
            times[i] = 0.0
        elif prev is None:
            times[i] = max(0.0, times[nxt] - 1.5)
        elif nxt is None:
            times[i] = times[prev] + 2.0
        else:
            times[i] = (times[prev] + times[nxt]) / 2

    # per-word times, anchored on each line's own start so a different cut's
    # absolute offset can't leak in
    word_times = []
    for i, (t0, text) in enumerate(lines):
        nw = len(text.split())
        if nw == 0:
            word_times.append(None); continue
        known = {lw[k][1]: t for k, t in t_of.items() if lw[k][0] == i}
        if len(known) < max(1, int(0.5 * nw)):
            word_times.append(None); continue
        anchor = min(known.items(), key=lambda kv: kv[1])          # (word idx, asr t)
        wt = [None] * nw
        for k, t in known.items():
            # anchor on OUR verified line start, not the ASR timeline
            wt[k] = lines[i][0] + (t - anchor[1])
        ks = [k for k in range(nw) if wt[k] is not None]
        for k in range(nw):
            if wt[k] is None:
                prev = max([x for x in ks if x < k], default=None)
                nxt = min([x for x in ks if x > k], default=None)
                wt[k] = wt[prev] + (wt[nxt] - wt[prev]) * (k - prev) / (nxt - prev) if prev is not None and nxt is not None \
                    else (wt[prev] + 0.25 * (k - prev) if prev is not None else wt[nxt] - 0.25 * (nxt - k))
        # keep monotonic and inside the line
        for k in range(1, nw):
            wt[k] = max(wt[k], wt[k - 1] + 0.02)
        word_times.append([round(x, 3) for x in wt])
    return times, ratio, word_times


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--slug", required=True)
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--words", action="store_true", help="also write assets/<slug>.words.json (per-word times)")
    ap.add_argument("--video", default=None)
    ap.add_argument("--query", default=None)
    a = ap.parse_args()
    job = os.path.join(ROOT, "jobs", a.slug)
    card = json.load(open(os.path.join(job, "card.json")))
    lrc_path = os.path.join(job, card["lrc"])
    lines = parse_lrc(open(lrc_path).read())
    song = card["song"]
    sdur = dur(song)
    q = a.query or f"{card['artist'].split(',')[0]} {card['title']}"
    cands = [(0, 0, a.video, "forced", "")] if a.video else candidates(q, sdur)
    print(f"[{a.slug}] song={sdur:.1f}s  {len(lines)} lines  candidates={[(c[2], c[1]) for c in cands[:4]]}")
    best = None
    for delta, cdur, vid, ch, ti in cands[:5]:
        words = fetch_words(vid)
        if not words:
            print(f"   {vid} ({cdur:.0f}s) no captions")
            continue
        times, ratio, wt = align(lines, words)
        print(f"   {vid} ({cdur:.0f}s, {ch[:22]}) words={len(words)} match={ratio:.2f}")
        if times and (best is None or ratio > best[0]):
            best = (ratio, vid, cdur, times, wt)
        if ratio > 0.62:
            break
    if not best:
        print(f"[{a.slug}] FAILED: no usable captions"); return 2
    ratio, vid, cdur, times, wt = best
    news = [(round(times[i], 2), lines[i][1]) for i in range(len(lines))]
    news.sort()
    old = sorted(lines)
    drift = [round(news[i][0] - old[i][0], 1) for i in range(min(len(news), len(old)))]
    print(f"   chosen {vid}  match={ratio:.2f}  offset first/mid/last: {drift[0]} {drift[len(drift)//2]} {drift[-1]}")

    def fmt(t):
        m = int(t // 60); s = t - m * 60
        return "[%02d:%05.2f]" % (m, s)

    if a.words and ratio >= 0.5:
        n = sum(1 for x in (wt or []) if x)
        if n >= 4:
            outp = os.path.join(job, "assets", f"{a.slug}.words.json")
            json.dump(wt, open(outp, "w"))
            print(f"   words.json: {n}/{len(lines)} lines with per-word times -> {outp}")
        else:
            print(f"   words.json: only {n} lines usable, skipped")

    if a.apply:
        with open(lrc_path, "w") as f:
            f.write("\n".join(fmt(t) + x for t, x in news) + "\n")
        # recompute the hook start from the corrected timings
        counts = {}
        for t, text in news:
            n = re.sub(r"\s+", " ", re.sub(r"[^a-z0-9 ]+", " ", re.sub(r"[\(\[].*?[\)\]]", "", text).lower())).strip()
            if len(n) >= 22:
                counts.setdefault(n, []).append(t)
        pick = max(counts.items(), key=lambda kv: len(kv[1]), default=None)
        if pick and len(pick[1]) >= 2:
            start = max(0.0, pick[1][0] - 0.35)
            print(f"   hook x{len(pick[1])} '{pick[0][:44]}' -> start={round(start,2)}")
            card["start"] = round(start, 2)
            json.dump(card, open(os.path.join(job, "card.json"), "w"), indent=2)
            open(os.path.join(job, "card.json"), "a").write("\n")
        print(f"[{a.slug}] applied -> {lrc_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""build_job.py — create a music-card job dir from a song file (batch-friendly).

  python3 tools/build_job.py --slug a-lot --song /path/x.mp3 --artist "21 Savage" \
      --title "A Lot" --score 9.6 [--start 12.5] [--clip 24] [--label "NOW PLAYING"]

Writes jobs/<slug>/{assets/cover.jpg, assets/bg_blur.jpg, assets/<slug>.lrc, card.json}
Cover art: embedded stream -> scale+crop to the card's 16:9 (880x495), no distortion.
Accent: dominant saturated colour of the cover, clamped to a usable range.
Start: unless --start is given, the first occurrence of the most repeated lyric
line (the hook) is used, so the clip opens on the chorus.
"""
import argparse, json, os, re, subprocess, sys, urllib.parse, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FFMPEG = os.environ.get("FFMPEG", "/usr/sbin/ffmpeg")
FFPROBE = os.environ.get("FFPROBE", "/usr/sbin/ffprobe")
UA = "music-card/1.0 (https://github.com/Skullface5/music-card)"
CARD_W, CARD_H = 880, 495  # 16:9 card, matches render.mjs CARD_W/CARD_H


def sh(*args, **kw):
    return subprocess.run(args, capture_output=True, text=True, **kw)


def duration(path):
    r = sh(FFPROBE, "-v", "error", "-show_entries", "format=duration",
           "-of", "default=nw=1:nk=1", path)
    try:
        return float(r.stdout.strip())
    except ValueError:
        return 0.0


def probe_size(path):
    r = sh(FFPROBE, "-v", "error", "-select_streams", "v:0",
           "-show_entries", "stream=width,height", "-of", "csv=p=0", path)
    try:
        w, h = r.stdout.strip().split(",")[:2]
        return int(w), int(h)
    except Exception:
        return 0, 0


def extract_cover(song, out):
    """Embedded art -> the card's 16:9 crop (no stretching)."""
    tmp = out + ".tmp.png"
    got = sh(FFMPEG, "-v", "error", "-y", "-i", song, "-an", "-frames:v", "1", tmp).returncode == 0 and os.path.getsize(tmp) > 0
    if not got or probe_size(tmp)[0] < 300:
        sh(FFMPEG, "-v", "error", "-y", "-f", "lavfi",
           "-i", "color=c=0x1b1b1f:s=1280x720:d=1", "-frames:v", "1", tmp)
    sh(FFMPEG, "-v", "error", "-y", "-i", tmp,
       "-vf", f"scale={CARD_W}:{CARD_H}:force_original_aspect_ratio=increase,crop={CARD_W}:{CARD_H}",
       "-q:v", "3", out)
    if os.path.exists(tmp):
        os.remove(tmp)
    return out


def blur_bg(cover, out):
    sh(FFMPEG, "-v", "error", "-y", "-i", cover,
       "-vf", "scale=-1:600,crop=340:600,boxblur=28:3,scale=1250:2200,eq=brightness=-0.16:saturation=1.22",
       "-q:v", "3", out)
    return out


def lrclib(artist, title):
    def get(url):
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=25) as r:
            return json.loads(r.read().decode())
    try:
        d = get("https://lrclib.net/api/get?artist_name=%s&track_name=%s"
                % (urllib.parse.quote(artist), urllib.parse.quote(title)))
        if d.get("syncedLyrics"):
            return d
    except Exception:
        pass
    try:
        res = get("https://lrclib.net/api/search?q=%s"
                  % urllib.parse.quote(f"{artist} {title}"))
    except Exception:
        return None
    cands = [c for c in res if c.get("syncedLyrics")]
    if not cands:
        return None
    t = title.lower()
    cands.sort(key=lambda c: (t not in c.get("trackName", "").lower(),
                              abs((c.get("duration") or 0) - 0)))
    return cands[0]


def parse_lrc(txt):
    out = []
    for raw in txt.split("\n"):
        m = re.findall(r"\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]", raw)
        if not m:
            continue
        text = re.sub(r"\[[^\]]*\]", "", raw).strip()
        for mm, ss, frac in m:
            t = int(mm) * 60 + int(ss) + (int(frac) / (10 ** len(frac)) if frac else 0)
            out.append((t, text))
    out.sort()
    return out


def norm(text):
    s = re.sub(r"[\(\[].*?[\)\]]", "", text).lower()
    s = re.sub(r"[^a-z0-9 ]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def hook_start(lines, dur, clip):
    """First occurrence of the most repeated line (>=2 times) = the chorus."""
    counts = {}
    for _, text in lines:
        n = norm(text)
        if len(n) >= 12:
            counts.setdefault(n, []).append(text)
    best = None
    for n, occ in counts.items():
        if len(occ) >= 2 and (best is None or len(occ) > len(counts[best])):
            best = n
    start = 0.0
    why = "no repeated line"
    if best:
        for t, text in lines:
            if norm(text) == best:
                start = max(0.0, t - 0.35)
                why = f"hook x{len(counts[best])}"
                break
    else:
        for t, text in lines:
            if len(norm(text)) >= 12:
                start = max(0.0, t - 0.35)
                why = "first lyric"
                break
    if dur and start + clip > dur:
        start = max(0.0, round(dur - clip, 2))
        why += " (clamped to song end)"
    return round(start, 2), why


def accent_from(cover, fallback="#D23B2E"):
    try:
        from PIL import Image
        import colorsys
        im = Image.open(cover).convert("RGB").resize((80, 45))
        px = list(im.getdata())
        def sat(p):
            h, s, v = colorsys.rgb_to_hsv(p[0] / 255, p[1] / 255, p[2] / 255)
            return s * (0.4 + 0.6 * v)
        top = sorted(px, key=sat, reverse=True)[: max(40, len(px) // 5)]
        r = sum(p[0] for p in top) / len(top) / 255
        g = sum(p[1] for p in top) / len(top) / 255
        b = sum(p[2] for p in top) / len(top) / 255
        h, s, v = colorsys.rgb_to_hsv(r, g, b)
        s = min(1.0, max(0.55, s * 1.25))
        v = min(0.95, max(0.62, v * 1.05))
        r, g, b = colorsys.hsv_to_rgb(h, s, v)
        return "#%02X%02X%02X" % (round(r * 255), round(g * 255), round(b * 255))
    except Exception:
        return fallback


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--slug", required=True)
    ap.add_argument("--song", required=True)
    ap.add_argument("--artist", required=True)
    ap.add_argument("--title", required=True)
    ap.add_argument("--score", type=float, default=None)
    ap.add_argument("--start", type=float, default=None)
    ap.add_argument("--clip", type=float, default=24.0)
    ap.add_argument("--label", default="NOW PLAYING")
    a = ap.parse_args()

    if not os.path.isfile(a.song):
        sys.exit(f"song not found: {a.song}")
    job = os.path.join(ROOT, "jobs", a.slug)
    os.makedirs(os.path.join(job, "assets"), exist_ok=True)
    cover = extract_cover(a.song, os.path.join(job, "assets", "cover.jpg"))
    blur_bg(cover, os.path.join(job, "assets", "bg_blur.jpg"))

    dur = duration(a.song)
    lrc_rel, lines, lrc_note = None, [], "no lyrics"
    d = lrclib(a.artist, a.title)
    if d and d.get("syncedLyrics"):
        rel = f"assets/{a.slug}.lrc"
        with open(os.path.join(job, rel), "w") as f:
            f.write(d["syncedLyrics"])
        lines = parse_lrc(d["syncedLyrics"])
        lrc_rel = rel
        lrc_note = f"{len(lines)} lines (lrclib {d.get('trackName')})"
    elif d:
        lrc_note = "lrclib: no synced lyrics"

    start = a.start if a.start is not None else hook_start(lines, dur, a.clip)[0]
    why = "explicit" if a.start is not None else hook_start(lines, dur, a.clip)[1]
    clip = min(a.clip, max(0.0, dur - start))

    card = {
        "song": os.path.realpath(a.song),
        "lrc": lrc_rel,
        "cover": "assets/cover.jpg",
        "bg": "assets/bg_blur.jpg",
        "title": a.title,
        "artist": a.artist,
        "label": a.label,
        "score": a.score,
        "outOf": 10,
        "accent": accent_from(cover),
        "offset": 0.0,
        "start": start,
        "w": 1080, "h": 1920, "fps": 30,
        "duration": round(dur, 4),
        "clip": round(clip, 3),
    }
    with open(os.path.join(job, "card.json"), "w") as f:
        json.dump(card, f, indent=2)
        f.write("\n")
    print(f"[{a.slug}] dur={dur:.1f}s start={start} ({why}) clip={clip:.1f}s "
          f"accent={card['accent']} lrc={lrc_note}")


if __name__ == "__main__":
    main()

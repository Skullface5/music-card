# music-card

Vertical "lyric card" video renderer — 1080×1920 @30fps. Album cover card on a
blurred cover backdrop, karaoke lyrics with a moving cue, progress bar, rating
badge. Canvas2D (`@napi-rs/canvas`) → raw RGBA pipe → ffmpeg. Deterministic, so
it can be split across CI runners frame-range by frame-range.

    node render.mjs --job jobs/walk-kodak                      # report total frames
    node render.mjs --job jobs/walk-kodak --stills 12,40,95    # PNG stills
    node render.mjs --job jobs/walk-kodak --range 0 600 --out out/seg0.mp4
    node render.mjs --job jobs/walk-kodak --all --out out/full.mp4
    node render.mjs --job jobs/walk-kodak --dump-env jobs/walk-kodak/env.json

`--range A B` is **frame indices**, end-exclusive, and time is global
(`t = frame / fps`) so segments concat cleanly.

## Job dir (`jobs/<slug>/`)

| file | what |
|------|------|
| `card.json` | song path, lrc, cover, bg, title/artist/label, score, accent, fps, duration |
| `env.json` | precomputed loudness envelope (one float per frame) so CI needs no audio |
| `assets/cover.jpg` | cover art (card) |
| `assets/bg_blur.jpg` | blurred backdrop |
| `assets/<slug>.lrc` | synced lyrics |

Rendering is **video-only**. Audio is muxed on the machine that owns the song:

    ./finish.sh walk-kodak out/master-video.mp4     # -> out/walk-kodak-final.mp4

## Building a job

    ./prepare.sh <slug> <songfile> "<Artist>" "<Title>" [score] [--label "..."]

## CI (GitHub Actions)

`.github/workflows/render.yml` — `workflow_dispatch` with `job`, `chunks`
(default 20 = free-tier concurrent cap), `crf`, `preset`. It plans frame ranges,
renders them in parallel, concats, and publishes a release with
`master-video.mp4` + review stills.

Audio never enters the repo: the loudness envelope is precomputed into
`env.json` (`MC_ENV=`), and the mux happens locally so `-c:v copy` is instant.
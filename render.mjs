#!/usr/bin/env node
// music-card/render.mjs — "lyric card" vertical video: album card + karaoke lyrics +
// progress bar + rating, on a blurred cover backdrop.
// Canvas2D (@napi-rs/canvas) -> raw RGBA pipe -> ffmpeg. 1080x1920, deterministic.
//
//   node render.mjs --job jobs/walk-kodak --stills 12,40,95
//   node render.mjs --job jobs/walk-kodak --range 0 300 --out out/seg0.mp4
//   node render.mjs --job jobs/walk-kodak --all --out out/full.mp4
//
// Job dir layout:  card.json  assets/cover.jpg  assets/bg_blur.jpg  assets/<slug>.lrc
import { createCanvas, GlobalFonts, loadImage } from '@napi-rs/canvas';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FFMPEG = process.env.FFMPEG || '/usr/sbin/ffmpeg';

/* ------------------------------------------------------------------ args */
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const has = (n) => argv.includes(n);
const JOB = arg('--job', null);
if (!JOB) { console.error('usage: node render.mjs --job <dir> [--stills t,t|--range a b|--all] [--out f.mp4]'); process.exit(2); }
const JOB_DIR = path.resolve(JOB);
const CFG = JSON.parse(fs.readFileSync(path.join(JOB_DIR, 'card.json'), 'utf8'));
const res = (p) => (p ? (path.isAbsolute(p) ? p : path.join(JOB_DIR, p)) : null);

const W = CFG.w || 1080, H = CFG.h || 1920, FPS = CFG.fps || 30;
const SONG = res(CFG.song), LRC = res(CFG.lrc), COVER = res(CFG.cover), BGP = res(CFG.bg);
const ACCENT = CFG.accent || '#D23B2E';
const TITLE = CFG.title || 'Untitled';
const ARTIST = CFG.artist || '';
const LABEL = CFG.label || 'NOW PLAYING';
const SCORE = CFG.score == null ? null : Number(CFG.score);
const OUT_OF = CFG.outOf || 10;
const OFFSET = Number(CFG.offset || 0);          // seconds added to every lyric time
const START = Number(CFG.start || 0);            // where in the song the video begins
let DURATION = CFG.duration ? Number(CFG.duration) : null;

/* ------------------------------------------------------------------ fonts */
const FAM = {};
for (const [file, name] of [['Inter-Light-static.ttf', 'IL'], ['Inter-Regular-static.ttf', 'IR'], ['Inter-Medium-static.ttf', 'IM'], ['Inter-SemiBold-static.ttf', 'IS'], ['Inter-Bold-static.ttf', 'IB']]) {
  const p = path.join(HERE, 'fonts', file);
  if (fs.existsSync(p)) { GlobalFonts.registerFromPath(p, name); FAM[name] = true; }
}
const fontStr = (n, s) => `${s}px ${FAM[n] ? n : 'sans-serif'}`;
const MONO = 'DejaVu Sans Mono, monospace';

/* ------------------------------------------------------------------ math */
const clamp = (v, a = 0, b = 1) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const eo = (t) => 1 - Math.pow(1 - clamp(t), 3);
const eio = (t) => { t = clamp(t); return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; };
const seg = (t, a, b) => clamp((t - a) / (b - a));

/* ------------------------------------------------------------------ audio length + envelope */
function songDuration(file) {
  try {
    const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { encoding: 'utf8' });
    const d = parseFloat(r.stdout);
    if (isFinite(d) && d > 0) return d;
  } catch {}
  return 0;
}

function envelope(file, dur) {
  const frames = Math.ceil(dur * FPS);
  const env = new Float32Array(frames);
  try {
    const r = spawnSync(FFMPEG, ['-v', 'error', '-i', file, '-f', 'f32le', '-ac', '1', '-ar', '8000', '-'], { maxBuffer: 1 << 28 });
    const buf = r.stdout;
    const n = buf.length >> 2;
    const s = new Float32Array(buf.buffer, buf.byteOffset, n);
    const per = 8000 / FPS;
    for (let f = 0; f < frames; f++) {
      const a = Math.floor(f * per), b = Math.min(n, Math.floor((f + 1) * per));
      let acc = 0;
      for (let i = a; i < b; i++) acc += s[i] * s[i];
      env[f] = Math.sqrt(acc / Math.max(1, b - a));
    }
    // smooth (EMA) + normalise to p95
    let sorted = Float32Array.from(env).sort();
    const p95 = sorted[Math.floor(sorted.length * 0.95)] || 1;
    for (let f = 0; f < frames; f++) env[f] = clamp(env[f] / (p95 * 1.15));
    for (let f = 1; f < frames; f++) env[f] = env[f] * 0.6 + env[f - 1] * 0.4;
  } catch { /* no envelope -> silence */ }
  return env;
}

/* ------------------------------------------------------------------ lyrics */
function parseLRC(txt) {
  const out = [];
  for (const raw of txt.split(/\r?\n/)) {
    const stamps = [...raw.matchAll(/\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    if (!stamps.length) continue;
    const text = raw.replace(/\[[^\]]*\]/g, '').trim();
    for (const m of stamps) {
      const mm = +m[1], ss = +m[2], frac = m[3] ? +m[3] / Math.pow(10, m[3].length) : 0;
      out.push({ t: mm * 60 + ss + frac, text });
    }
  }
  out.sort((a, b) => a.t - b.t);
  // collapse duplicate timestamps, drop empty leading noise but keep blanks out
  return out.filter((l, i, A) => i === 0 || Math.abs(l.t - A[i - 1].t) > 0.001);
}

function buildLines(raw, wordsJson) {
  const lines = raw.filter((l) => l.text.length > 0);
  for (let i = 0; i < lines.length; i++) {
    const next = lines[i + 1];
    lines[i].tEnd = next ? next.t : lines[i].t + 5;
    lines[i].words = lines[i].text.split(/\s+/).filter(Boolean);
    lines[i].lay = layoutLine(lines[i].text);
    // optional per-word times (assets/<slug>.words.json), line-index aligned
    const wt = wordsJson && wordsJson[i];
    if (Array.isArray(wt) && wt.length === lines[i].words.length) lines[i].wtimes = wt;
  }
  return lines;
}

/* Wrap instead of shrinking: biggest readable size that fits in <= 2 rows. */
function layoutLine(text) {
  const words = text.split(/\s+/).filter(Boolean);
  const trySize = (size) => {
    ctx.font = fontStr('IB', size);
    const sp = ctx.measureText(' ').width;
    const ww = words.map((w) => ctx.measureText(w).width);
    const rows = []; let cur = [], curW = 0;
    for (let k = 0; k < words.length; k++) {
      const add = (cur.length ? sp : 0) + ww[k];
      if (curW + add > LYRIC_W && cur.length) { rows.push({ idx: cur, w: curW }); cur = []; curW = 0; }
      curW += (cur.length ? sp : 0) + ww[k];
      cur.push(k);
    }
    if (cur.length) rows.push({ idx: cur, w: curW });
    // keep the last row from holding a single orphan word
    if (rows.length === 2 && rows[1].idx.length === 1 && rows[0].idx.length > 2) {
      const mv = rows[0].idx.pop(), mw = ww[mv];
      rows[0].w -= sp + mw;
      rows[1].idx.unshift(mv); rows[1].w += sp + mw;
    }
    return { size, rows, ww, sp, words };
  };
  for (const s of LYRIC_SIZES) {
    const L = trySize(s);
    if (L.rows.length <= LYRIC_MAX_ROWS) return L;
  }
  return trySize(LYRIC_SIZES[LYRIC_SIZES.length - 1]);
}

/* vertical centre of every line, in one continuous column (px from the top of the block) */
function lineCenters(lines) {
  const C = []; let y = 0;
  for (const L of lines) {
    const h = L.lay.rows.length * LYRIC_ROW_H;
    C.push(y + h / 2);
    y += h + LYRIC_LINE_GAP;
  }
  return C;
}

/* ------------------------------------------------------------------ text utils */
function track(ctx, text, x, y, o = {}) {
  const size = o.size || 32, sp = (o.sp ?? 0) * size;
  ctx.font = fontStr(o.fam || 'IR', size);
  ctx.textBaseline = o.baseline || 'alphabetic';
  const chars = [...text];
  const ws = chars.map((c) => ctx.measureText(c).width);
  const w = ws.reduce((a, b) => a + b, 0) + sp * Math.max(0, chars.length - 1);
  let cx = o.align === 'center' ? x - w / 2 : o.align === 'right' ? x - w : x;
  if (o.color) ctx.fillStyle = o.color;
  if (o.alpha != null) ctx.globalAlpha = o.alpha;
  for (let i = 0; i < chars.length; i++) { ctx.fillText(chars[i], cx, y); cx += ws[i] + sp; }
  return w;
}
function roundRectPath(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
function starPath(ctx, cx, cy, r, inner = 0.45) {
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const rad = i % 2 ? r * inner : r;
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const px = cx + Math.cos(a) * rad, py = cy + Math.sin(a) * rad;
    i ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
  }
  ctx.closePath();
}
const fmt = (s) => { s = Math.max(0, s); const m = Math.floor(s / 60); const ss = Math.floor(s % 60); return `${m}:${String(ss).padStart(2, '0')}`; };

/* ------------------------------------------------------------------ layout */
const CX = W / 2;
/* Layout targets TikTok's safe area: content lives between the top search/status
   bar (~230px) and the caption/music block (~1650px), and never reaches the
   right-hand like/comment rail (x > ~930 below y 1150). */
const CARD_W = 800, CARD_H = CARD_W * 9 / 16, CARD_R = 24, CARD_TOP = 300;
const LABEL_Y = 250;
const TITLE_Y = 838;
const ARTIST_Y = 892;
const RATING_Y = 954;
const CUR_CY = 1176;
const PROG_X0 = 90, PROG_X1 = W - 90, PROG_Y = 1486, PROG_H = 8;
const TIMES_Y = 1526;

/* Spotify-style lyric column: lines wrap to <=2 rows, the stack scrolls */
const LYRIC_W = 760, LYRIC_MAX_ROWS = 2;
const LYRIC_SIZES = [46, 42, 38, 34, 30];
const LYRIC_ROW_H = 64, LYRIC_LINE_GAP = 24, LYRIC_SLIDE = 0.42;
const LYRIC_TOP = 1032, LYRIC_BOT = 1408;

/* ------------------------------------------------------------------ state */
let COVER_IMG = null, BG_IMG = null, LINES = [], ENV = null, TOTAL = 0, LYRIC_C = [];
const main = createCanvas(W, H);
const ctx = main.getContext('2d');

async function init() {
  if (!DURATION) DURATION = songDuration(SONG) || 167;
  const CLIP = CFG.clip ? Number(CFG.clip) : null;
  TOTAL = CLIP ? Math.min(CLIP, DURATION - START) : (DURATION - START);
  COVER_IMG = await loadImage(COVER);
  BG_IMG = BGP && fs.existsSync(BGP) ? await loadImage(BGP) : COVER_IMG;
  if (LRC && fs.existsSync(LRC)) {
    const wordsPath = CFG.words ? res(CFG.words)
      : path.join(JOB_DIR, 'assets', path.basename(JOB_DIR) + '.words.json');
    let WJ = null;
    if (fs.existsSync(wordsPath)) { try { WJ = JSON.parse(fs.readFileSync(wordsPath, 'utf8')); } catch { WJ = null; } }
    LINES = buildLines(parseLRC(fs.readFileSync(LRC, 'utf8')), WJ);
    LYRIC_C = lineCenters(LINES);
    if (process.env.MC_DEBUG) {
      const nw = LINES.filter((l) => l.wtimes).length;
      console.error(`[debug] words=${wordsPath} loaded=${WJ ? 'yes' : 'no'} linesWithWordTimes=${nw}/${LINES.length}`);
    }
  }
  if (process.env.MC_ENV && fs.existsSync(process.env.MC_ENV)) {
    ENV = Float32Array.from(JSON.parse(fs.readFileSync(process.env.MC_ENV, 'utf8')));
  } else if (!has('--no-env')) ENV = envelope(SONG, DURATION);
}

/* ------------------------------------------------------------------ draw */
function activeIndex(t) {
  let idx = -1;
  for (let i = 0; i < LINES.length; i++) { if (LINES[i].t + OFFSET <= t + 1e-6) idx = i; else break; }
  return idx;
}

function drawLyrics(t) {
  const i = activeIndex(t);
  if (i < 0) return;
  const cur = LINES[i];
  const localT = t - (cur.t + OFFSET);

  // The column scrolls, Spotify-style: at every line change the whole stack
  // glides up so the upcoming line rises into the centre while the previous
  // one slides out. s = scroll position in pixels along the lyric column.
  const c0 = i > 0 ? LYRIC_C[i - 1] : LYRIC_C[i] - 84;
  const s = lerp(c0, LYRIC_C[i], eio(localT / LYRIC_SLIDE));

  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';

  for (let j = 0; j < LINES.length; j++) {
    const cj = CUR_CY + (LYRIC_C[j] - s);            // this line's centre on screen
    if (cj < LYRIC_TOP - 130 || cj > LYRIC_BOT + 130) continue;
    const L = LINES[j];
    const lay = L.lay;
    const w = 1 - clamp(Math.abs(LYRIC_C[j] - s) / 170);   // 1 centred, 0 further away
    const edge = clamp((cj - LYRIC_TOP) / 60) * clamp((LYRIC_BOT - cj) / 60);
    if (edge <= 0.002) continue;
    const alpha = lerp(0.26, 1, w) * edge;
    const active = j === i;
    const rows = lay.rows, size = lay.size;
    const y0 = cj - (rows.length - 1) * LYRIC_ROW_H / 2 + size * 0.35;

    // karaoke pacing: real per-word vocal times when we have them, else even split
    const n = L.words.length;
    const span = Math.max(0.4, L.tEnd - L.t);
    const per = clamp(span / (n + 0.8), 0.15, 0.42);

    ctx.font = fontStr('IB', size);
    for (let r = 0; r < rows.length; r++) {
      const y = y0 + r * LYRIC_ROW_H;
      let x = CX - rows[r].w / 2;
      for (const k of rows[r].idx) {
        let sung = true, isNow = false;
        if (active) {
          const ws = Math.max(L.wtimes ? L.wtimes[k] : L.t + k * per, L.t);
          const we = L.wtimes ? (L.wtimes[k + 1] != null ? L.wtimes[k + 1] : L.tEnd) : L.t + (k + 1) * per;
          sung = t >= ws + OFFSET;
          isNow = sung && t < we + OFFSET + 0.06;
        }
        ctx.globalAlpha = alpha;
        if (isNow && w > 0.05 && active) {
          ctx.save();
          ctx.globalAlpha = alpha;
          ctx.shadowColor = ACCENT; ctx.shadowBlur = 22 * w;
          ctx.fillStyle = '#FFFFFF';
          ctx.fillText(L.words[k], x, y);
          ctx.restore();
        } else {
          ctx.fillStyle = sung ? '#FFFFFF' : 'rgba(255,255,255,0.34)';
          ctx.fillText(L.words[k], x, y);
        }
        x += lay.ww[k] + lay.sp;
      }
    }
    ctx.globalAlpha = 1;
  }
}

function drawRating(t) {
  if (SCORE == null) return;
  const reveal = eo((t - 0.85) / 2.2);
  const shown = SCORE * reveal;
  const fullStars = 5;
  const fillStars = (shown / OUT_OF) * fullStars;
  const sR = 15, sGap = 40, totalW = fullStars * sGap - (sGap - 2 * sR);
  const numW = 150;
  const rowW = totalW + 30 + numW;
  let x = CX - rowW / 2;

  // stars: fill one after another (each pops + glows as it completes)
  for (let k = 0; k < fullStars; k++) {
    const frac = clamp(fillStars - k);                       // 0..1 for this star
    const toFull = fillStars - (k + 1);                      // <0 before full, >0 after
    const pulse = frac > 0.02 ? Math.exp(-Math.pow(toFull / 0.10, 2)) : 0;
    const scale = 1 + 0.16 * pulse;
    const cx = x + sR + k * sGap;
    ctx.save();
    ctx.translate(cx, RATING_Y);
    ctx.scale(scale, scale);
    starPath(ctx, 0, 0, sR);
    ctx.fillStyle = 'rgba(255,255,255,0.14)'; ctx.fill();
    if (frac > 0.02) {
      ctx.save();
      starPath(ctx, 0, 0, sR); ctx.clip();
      if (pulse > 0.05) { ctx.shadowColor = ACCENT; ctx.shadowBlur = 26 * pulse; }
      ctx.fillStyle = ACCENT;
      ctx.fillRect(-sR, -sR, 2 * sR * frac, 2 * sR);
      ctx.restore();
    }
    ctx.restore();
  }
  // score number
  const nx = x + totalW + 30;
  ctx.textBaseline = 'alphabetic';
  ctx.font = fontStr('IB', 44);
  const numStr = shown.toFixed(1);
  ctx.fillStyle = '#FFFFFF';
  ctx.fillText(numStr, nx, RATING_Y + 15);
  const nw = ctx.measureText(numStr).width;
  ctx.font = fontStr('IR', 26);
  ctx.fillStyle = 'rgba(255,255,255,0.42)';
  ctx.fillText(`/${OUT_OF}`, nx + nw + 6, RATING_Y + 15);
}

function drawFrame(t) {
  const g = ctx;
  g.globalAlpha = 1;
  g.filter = 'none';
  g.clearRect(0, 0, W, H);

  // ---- background: blurred cover, slow ken burns
  const p = clamp(t / Math.max(1, TOTAL));
  const zoom = 1.02 + 0.10 * eio(p);
  const bh = H * zoom, bw = bh * (BG_IMG.width / BG_IMG.height);
  g.drawImage(BG_IMG, (W - bw) / 2, (H - bh) / 2, bw, bh);

  // ---- darken
  const gd = g.createLinearGradient(0, 0, 0, H);
  gd.addColorStop(0, 'rgba(8,6,9,0.62)');
  gd.addColorStop(0.45, 'rgba(8,6,9,0.52)');
  gd.addColorStop(1, 'rgba(6,4,7,0.90)');
  g.fillStyle = gd; g.fillRect(0, 0, W, H);

  // ---- accent glow behind the card, pulsing with the audio
  const envNow = ENV ? ENV[Math.min(ENV.length - 1, Math.round(t * FPS))] || 0 : 0;
  const gr = g.createRadialGradient(CX, CARD_TOP + CARD_H / 2, 60, CX, CARD_TOP + CARD_H / 2, 760);
  gr.addColorStop(0, `rgba(210,59,46,${0.10 + 0.16 * envNow})`);
  gr.addColorStop(1, 'rgba(210,59,46,0)');
  g.fillStyle = gr; g.fillRect(0, 0, W, H);

  // ---- vignette
  const vg = g.createRadialGradient(CX, H * 0.46, H * 0.18, CX, H * 0.5, H * 0.78);
  vg.addColorStop(0, 'rgba(0,0,0,0)');
  vg.addColorStop(1, 'rgba(0,0,0,0.55)');
  g.fillStyle = vg; g.fillRect(0, 0, W, H);

  // ---- top label
  if (LABEL) {
    g.globalAlpha = 0.55;
    track(g, LABEL, CX, LABEL_Y, { size: 25, fam: 'IM', sp: 0.42, align: 'center', color: '#FFFFFF' });
    g.globalAlpha = 1;
  }

  // ---- album card (floats gently)
  const floatY = Math.sin(t * 0.7) * 5;
  const cx0 = CX - CARD_W / 2, cy0 = CARD_TOP + floatY;
  g.save();
  g.shadowColor = 'rgba(0,0,0,0.60)'; g.shadowBlur = 70; g.shadowOffsetY = 28;
  g.fillStyle = '#000';
  roundRectPath(g, cx0, cy0, CARD_W, CARD_H, CARD_R); g.fill();
  g.restore();
  g.save();
  roundRectPath(g, cx0, cy0, CARD_W, CARD_H, CARD_R); g.clip();
  g.drawImage(COVER_IMG, cx0, cy0, CARD_W, CARD_H);
  g.restore();
  g.strokeStyle = 'rgba(255,255,255,0.16)'; g.lineWidth = 1.5;
  roundRectPath(g, cx0, cy0, CARD_W, CARD_H, CARD_R); g.stroke();

  // ---- title / artist (auto-fit so a long title can't reach the UI rail)
  g.textAlign = 'left'; g.textBaseline = 'alphabetic';
  let tSize = 74;
  g.font = fontStr('IB', tSize);
  while (tSize > 40 && g.measureText(TITLE).width > 880) { tSize -= 2; g.font = fontStr('IB', tSize); }
  track(g, TITLE, CX, TITLE_Y, { size: tSize, fam: 'IB', sp: -0.01, align: 'center', color: '#FFFFFF' });
  if (ARTIST) {
    let aSize = 38;
    g.font = fontStr('IR', aSize);
    while (aSize > 26 && g.measureText(ARTIST).width > 880) { aSize -= 1; g.font = fontStr('IR', aSize); }
    track(g, ARTIST, CX, ARTIST_Y, { size: aSize, fam: 'IR', sp: 0.01, align: 'center', color: 'rgba(255,255,255,0.58)' });
  }

  // ---- rating
  drawRating(t);

  // ---- lyrics
  drawLyrics(t + START);

  // ---- progress bar: fills across this clip; timecode = where we are in the SONG
  const songT = t + START;
  const prog = clamp(CFG.clip ? t / Math.max(1, TOTAL) : songT / Math.max(1, DURATION));
  const trackW = PROG_X1 - PROG_X0;
  g.fillStyle = 'rgba(255,255,255,0.14)';
  roundRectPath(g, PROG_X0, PROG_Y - PROG_H / 2, trackW, PROG_H, PROG_H / 2); g.fill();
  const fillW = Math.max(PROG_H, trackW * prog);
  const pg = g.createLinearGradient(PROG_X0, 0, PROG_X0 + fillW, 0);
  pg.addColorStop(0, ACCENT); pg.addColorStop(1, '#FFFFFF');
  g.fillStyle = pg;
  roundRectPath(g, PROG_X0, PROG_Y - PROG_H / 2, fillW, PROG_H, PROG_H / 2); g.fill();
  // knob
  const kx = PROG_X0 + trackW * prog;
  g.save();
  g.shadowColor = ACCENT; g.shadowBlur = 18 + 14 * envNow;
  g.fillStyle = '#FFFFFF';
  g.beginPath(); g.arc(kx, PROG_Y, 9, 0, Math.PI * 2); g.fill();
  g.restore();

  // ---- times
  g.font = `26px ${MONO}`;
  g.fillStyle = 'rgba(255,255,255,0.55)';
  g.textBaseline = 'alphabetic';
  const el = fmt(songT), tot = fmt(DURATION);
  g.fillText(el, PROG_X0, TIMES_Y);
  const tw = g.measureText(tot).width;
  g.fillText(tot, PROG_X1 - tw, TIMES_Y);
}

/* ------------------------------------------------------------------ runners */
function grab() {
  drawFrame(currentFrame / FPS);
  return Buffer.from(ctx.getImageData(0, 0, W, H).data.buffer);
}
let currentFrame = 0;

function ffmpegArgs(out) {
  return ['-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-r', String(FPS),
    '-i', '-', '-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart', out];
}

async function renderRange(first, last, out) {
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  const f = spawn(FFMPEG, ffmpegArgs(out), { stdio: ['pipe', 'ignore', 'inherit'] });
  for (let i = first; i < last; i++) {
    currentFrame = i;
    const buf = grab();
    if (!f.stdin.write(buf)) await new Promise((r) => f.stdin.once('drain', r));
    if ((i - first) % 60 === 0) process.stderr.write(`  frame ${i}/${last}\n`);
  }
  f.stdin.end();
  await new Promise((res2, rej) => f.on('exit', (c) => (c === 0 ? res2() : rej(new Error('ffmpeg exit ' + c)))));
  console.log(`[render] ${out}  frames ${first}..${last}`);
}

function renderStills(times) {
  const dir = arg('--out', path.join(JOB_DIR, 'stills'));
  fs.mkdirSync(dir, { recursive: true });
  for (const t of times) {
    currentFrame = Math.round(t * FPS);
    drawFrame(t);
    const p = path.join(dir, `t${String(t).replace('.', '_')}.png`);
    fs.writeFileSync(p, main.toBuffer('image/png'));
    console.log('still', p);
  }
}

await init();
const totalFrames = Math.round(TOTAL * FPS);
if (has('--dump-env')) {
  const p = arg('--dump-env', 'env.json');
  fs.writeFileSync(p, JSON.stringify(Array.from(ENV || [], (v) => Math.round(v * 10000) / 10000)));
  console.log('env frames', (ENV || []).length, '->', p);
} else if (has('--stills')) renderStills(arg('--stills', '12,40,95').split(',').map(Number));
else if (has('--range')) {
  const i0 = argv.indexOf('--range');
  await renderRange(+argv[i0 + 1], Math.min(+argv[i0 + 2], totalFrames), arg('--out', 'seg.mp4'));
} else if (has('--all')) await renderRange(0, totalFrames, arg('--out', 'out/full.mp4'));
else console.log(`total ${TOTAL.toFixed(2)}s = ${totalFrames} frames @${FPS}fps`);
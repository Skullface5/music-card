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

function buildLines(raw) {
  const lines = raw.filter((l) => l.text.length > 0);
  for (let i = 0; i < lines.length; i++) {
    const next = lines[i + 1];
    lines[i].tEnd = next ? next.t : lines[i].t + 5;
    lines[i].words = lines[i].text.split(/\s+/).filter(Boolean);
  }
  return lines;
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
const CARD_W = 880, CARD_H = CARD_W * 9 / 16, CARD_R = 26, CARD_TOP = 236;
const LABEL_Y = 132;
const TITLE_Y = 812;
const ARTIST_Y = 866;
const RATING_Y = 936;
const PREV_Y = 1048;
const CUR_CY = 1186;
const NEXT_Y = 1400;
const PROG_X0 = 90, PROG_X1 = W - 90, PROG_Y = 1582, PROG_H = 8;
const TIMES_Y = 1630;

/* ------------------------------------------------------------------ state */
let COVER_IMG = null, BG_IMG = null, LINES = [], ENV = null, TOTAL = 0;
const main = createCanvas(W, H);
const ctx = main.getContext('2d');

async function init() {
  if (!DURATION) DURATION = songDuration(SONG) || 167;
  const CLIP = CFG.clip ? Number(CFG.clip) : null;
  TOTAL = CLIP ? Math.min(CLIP, DURATION - START) : (DURATION - START);
  COVER_IMG = await loadImage(COVER);
  BG_IMG = BGP && fs.existsSync(BGP) ? await loadImage(BGP) : COVER_IMG;
  if (LRC && fs.existsSync(LRC)) LINES = buildLines(parseLRC(fs.readFileSync(LRC, 'utf8')));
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

function fitWords(words, maxW, sizes) {
  for (const size of sizes) {
    ctx.font = fontStr('IB', size);
    const ww = words.map((w) => ctx.measureText(w).width);
    const spW = ctx.measureText(' ').width;
    const lines = []; let cur = [], curW = 0;
    for (let i = 0; i < words.length; i++) {
      const add = (cur.length ? spW : 0) + ww[i];
      if (curW + add > maxW && cur.length) { lines.push({ idx: cur, w: curW }); cur = []; curW = 0; }
      curW += (cur.length ? spW : 0) + ww[i];
      cur.push(i);
    }
    if (cur.length) lines.push({ idx: cur, w: curW });
    if (lines.length <= 2) return { size, lines, ww, spW };
  }
  return null;
}

function drawLyrics(t) {
  const i = activeIndex(t);
  if (i < 0) return;
  const cur = LINES[i];
  const prev = i - 1 >= 0 ? LINES[i - 1] : null;
  const next = i + 1 < LINES.length ? LINES[i + 1] : null;
  const localT = t - (cur.t + OFFSET);
  const fade = eo(localT / 0.38);

  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';

  // previous line — dim, slides up and fades as the new one arrives
  if (prev) {
    ctx.globalAlpha = 0.26 * (1 - fade);
    ctx.fillStyle = '#FFFFFF';
    ctx.font = fontStr('IM', 34);
    let s = prev.text; while (s.length > 1 && ctx.measureText(s).width > 900) s = s.slice(0, -2) + '…';
    ctx.fillText(s, CX - ctx.measureText(s).width / 2, PREV_Y - 16 * fade);
    ctx.globalAlpha = 1;
  }

  // current line — karaoke
  const fit = fitWords(cur.words, 940, [54, 48, 42, 38, 34]);
  if (fit) {
    const { size, lines, ww, spW } = fit;
    const n = cur.words.length;
    const span = Math.max(0.4, cur.tEnd - cur.t);
    const per = clamp(span / (n + 0.8), 0.15, 0.42);
    const lineH = size * 1.16;
    const blockH = lines.length * lineH;
    let y0 = CUR_CY - blockH / 2 + size * 0.78;
    ctx.font = fontStr('IB', size);

    for (let li = 0; li < lines.length; li++) {
      const L = lines[li];
      const y = y0 + li * lineH + 16 * (1 - fade);
      let x = CX - L.w / 2;
      for (let k = 0; k < L.idx.length; k++) {
        const wi = L.idx[k];
        const wStart = (cur.t + OFFSET) + wi * per;
        const sung = t >= wStart;
        const isActive = sung && t < wStart + per + 0.10;
        if (isActive) {
          ctx.save();
          ctx.shadowColor = ACCENT; ctx.shadowBlur = 22 * fade;
        }
        ctx.globalAlpha = fade;
        ctx.fillStyle = sung ? '#FFFFFF' : 'rgba(255,255,255,0.34)';
        ctx.fillText(cur.words[wi], x, y);
        if (isActive) ctx.restore();
        x += ww[wi] + spW;
      }
      ctx.globalAlpha = 1;
    }
    // soft accent underline under the active line, grows with progress through it
    const done = clamp((t - (cur.t + OFFSET)) / Math.max(0.4, n * per));
    if (done > 0) {
      const uw = 120 * done, uy = y0 + (lines.length - 1) * lineH + size * 0.62 + 8;
      ctx.globalAlpha = 0.85 * fade;
      ctx.fillStyle = ACCENT;
      roundRectPath(ctx, CX - uw / 2, uy, uw, 4, 2); ctx.fill();
      ctx.globalAlpha = 1;
    }
  }

  // next line — dim, sits below
  if (next) {
    ctx.globalAlpha = 0.22;
    ctx.fillStyle = '#FFFFFF';
    ctx.font = fontStr('IR', 34);
    let s = next.text; while (s.length > 1 && ctx.measureText(s).width > 900) s = s.slice(0, -2) + '…';
    ctx.fillText(s, CX - ctx.measureText(s).width / 2, NEXT_Y);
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

  // ---- title / artist
  g.textAlign = 'left'; g.textBaseline = 'alphabetic';
  track(g, TITLE, CX, TITLE_Y, { size: 74, fam: 'IB', sp: -0.01, align: 'center', color: '#FFFFFF' });
  if (ARTIST) track(g, ARTIST, CX, ARTIST_Y, { size: 38, fam: 'IR', sp: 0.01, align: 'center', color: 'rgba(255,255,255,0.58)' });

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
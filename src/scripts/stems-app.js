// 练琴录音棚: stem separation (step 1) and a recording workspace on a fixed backing track (step 2).
import * as FX from './fx.js';

const SR = 44100;
const BLOCK = 256; // samples per waveform peak
const STEMS = [
  { id: 'vocals', label: '人声', color: '#e8508a' },
  { id: 'guitar', label: '吉他', color: '#f59e0b' },
  { id: 'piano', label: '钢琴', color: '#8b5cf6' },
  { id: 'bass', label: '贝斯', color: '#3b82f6' },
  { id: 'drums', label: '鼓', color: '#10b981' },
  { id: 'other', label: '其他', color: '#64748b' },
];

const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const css = (name) => getComputedStyle(document.body).getPropertyValue(name).trim();

function fmt(s, decimals = 0) {
  s = Math.max(0, s);
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  const sec = decimals ? r.toFixed(decimals).padStart(3 + decimals, '0') : String(Math.floor(r)).padStart(2, '0');
  return `${m}:${sec}`;
}

// ---------------------------------------------------------------- state
const S = {
  songName: 'song',
  original: null, // stereo AudioBuffer of the loaded song
  stems: null, // { id: AudioBuffer }
  stemOn: {},
  stemGain: {},
  backing: null, // { key, buffer, rate: 1, start: 0, gain, peaks, label }
  backingSerial: 0,
  takes: [], // { id, key, name, buffer (mono), rate, start, origStart, starred, peaks }
  active: null, // id of the take shown in (and played from) the recording track
  recMuted: false,
  recGain: 1,
  nextTake: 1,
  region: null, // { a, b } in song seconds
  loop: false,
  speed: 1,
  cursor: 0,
  latencyMs: null,
  bpm: 120,
  countIn: 4,
  view: { start: 0, dur: 30 },
};

let ctx = null;
let master = null;
function audio() {
  if (!ctx) {
    ctx = new AudioContext({ sampleRate: SR, latencyHint: 'interactive' });
    master = ctx.createGain();
    master.connect(ctx.destination);
  }
  if (ctx.state === 'suspended') ctx.resume();
  return ctx;
}

const setStatus = (t) => ($('status').textContent = t);
const setRecStatus = (t) => ($('rec-status').textContent = t);

// ---------------------------------------------------------------- utilities
function toStereo(buf) {
  if (buf.numberOfChannels === 2) return buf;
  const out = ctx.createBuffer(2, buf.length, buf.sampleRate);
  const l = buf.getChannelData(0);
  out.copyToChannel(l, 0);
  out.copyToChannel(buf.numberOfChannels > 1 ? buf.getChannelData(1) : l, 1);
  return out;
}

const channelsOf = (buf) => Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));

function computePeaks(chs, length = chs[0].length) {
  const n = Math.ceil(length / BLOCK);
  const min = new Float32Array(n);
  const max = new Float32Array(n);
  const k = 1 / chs.length;
  for (let b = 0; b < n; b++) {
    let lo = 0, hi = 0;
    const end = Math.min(length, (b + 1) * BLOCK);
    for (let i = b * BLOCK; i < end; i++) {
      let v = 0;
      for (const c of chs) v += c[i];
      v *= k;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    min[b] = lo;
    max[b] = hi;
  }
  return { min, max, n };
}

function downloadWav(channels, name) {
  const n = channels[0].length;
  const nch = channels.length;
  const buf = new ArrayBuffer(44 + n * nch * 2);
  const v = new DataView(buf);
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + n * nch * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, nch, true);
  v.setUint32(24, SR, true); v.setUint32(28, SR * nch * 2, true); v.setUint16(32, nch * 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, n * nch * 2, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < nch; c++) {
      const s = clamp(channels[c][i], -1, 1);
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      o += 2;
    }
  }
  const url = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// ---------------------------------------------------------------- time stretching (tempo without pitch)
let stretchWorker = null;
let stretchSeq = 0;
const stretchPending = new Map();
const stretchCache = new Map(); // `${item.key}@${factor}` -> AudioBuffer
const stretchFactor = (item, speed) => Math.round((speed / item.rate) * 10000) / 10000;

function stretchChannels(channels, rate) {
  if (!stretchWorker) {
    stretchWorker = new Worker('/stems/stretch.worker.js');
    stretchWorker.onmessage = ({ data }) => {
      stretchPending.get(data.id)?.(data.channels);
      stretchPending.delete(data.id);
    };
  }
  const id = ++stretchSeq;
  return new Promise((resolve) => {
    stretchPending.set(id, resolve);
    const copies = channels.map((c) => c.slice());
    stretchWorker.postMessage({ id, channels: copies, rate }, copies.map((c) => c.buffer));
  });
}

// Buffer to schedule for `item` at playback speed `speed`. A take recorded at speed r is
// stretched by speed / r so that it always lines up with the backing on the song timeline.
async function playable(item, speed) {
  const factor = stretchFactor(item, speed);
  if (Math.abs(factor - 1) < 1e-4) return item.buffer;
  const key = `${item.key}@${factor}`;
  if (stretchCache.has(key)) return stretchCache.get(key);
  const out = await stretchChannels(channelsOf(item.buffer), factor);
  const buf = ctx.createBuffer(out.length, out[0].length, SR);
  out.forEach((c, i) => buf.copyToChannel(c, i));
  stretchCache.set(key, buf);
  return buf;
}

function dropCache(key) {
  for (const k of [...stretchCache.keys()]) if (k.startsWith(`${key}@`)) stretchCache.delete(k);
}

// ================================================================ STEP 1: choose the backing
const drop = $('drop');
['dragenter', 'dragover'].forEach((ev) =>
  drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) =>
  drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', (e) => {
  const f = e.dataTransfer?.files?.[0];
  if (f) loadFile(f);
});
$('file').addEventListener('change', () => {
  const f = $('file').files?.[0];
  if (f) loadFile(f);
  $('file').value = '';
});

async function loadFile(file) {
  if (S.takes.length && !confirm('载入新歌曲会清空现有的录音，继续吗？')) return;
  stopEverything();
  setStatus('正在解码音频…');
  let decoded;
  try {
    decoded = await audio().decodeAudioData(await file.arrayBuffer());
  } catch (e) {
    setStatus(`无法解码这个文件：${e.message || e}`);
    return;
  }
  S.original = toStereo(decoded);
  S.songName = file.name.replace(/\.[^.]+$/, '');
  S.stems = null;
  S.backing = null;
  S.takes = [];
  S.active = null;
  S.nextTake = 1;
  S.region = null;
  S.cursor = 0;
  stretchCache.clear();
  preview.pos = 0;
  $('song-name').textContent = file.name;
  $('song-dur').textContent = fmt(S.original.duration);
  $('song-info').hidden = false;
  $('stems').hidden = true;
  $('btn-separate').disabled = false;
  $('btn-use-original').disabled = false;
  drop.classList.add('compact');
  showStep(1);
  updateTakeUI();
  updateRegionUI();
  setStatus('可以先用 AI 分离音轨再挑选伴奏，也可以直接把原曲当伴奏。');
}

// ---------------- separation
let sepWorker = null;
$('btn-separate').addEventListener('click', () => {
  if (!S.original) return;
  $('btn-separate').disabled = true;
  $('btn-use-original').disabled = true;
  sepWorker ??= new Worker('/stems/separator.worker.js', { type: 'module' });
  const left = S.original.getChannelData(0).slice();
  const right = S.original.getChannelData(1).slice();
  setStatus('正在准备…');
  setSepProgress(0, '');
  sepWorker.onmessage = ({ data }) => {
    if (data.type === 'status') setStatus(data.text);
    else if (data.type === 'progress') {
      setSepProgress(data.value, `${data.phase === 'download' ? '下载模型' : '分离中'} ${Math.round(data.value * 100)}%`);
    } else if (data.type === 'done') {
      setSepProgress(null);
      onStems(data.stems);
      setStatus(`分离完成，用时 ${data.seconds.toFixed(0)} 秒（${data.backend}）。关掉你要弹的音轨，试听满意后确定伴奏。`);
      $('btn-use-original').disabled = false;
    } else if (data.type === 'error') {
      setSepProgress(null);
      setStatus(`分离失败：${data.text}`);
      $('btn-separate').disabled = false;
      $('btn-use-original').disabled = false;
    }
  };
  sepWorker.postMessage({ type: 'separate', left, right }, [left.buffer, right.buffer]);
});

function setSepProgress(value, text) {
  $('sep-progress').hidden = value == null;
  if (value == null) return;
  $('sep-bar').style.width = `${Math.round(value * 100)}%`;
  $('sep-text').textContent = text;
}

function onStems(stems) {
  S.stems = {};
  for (const st of STEMS) {
    const [l, r] = stems[st.id];
    const buf = ctx.createBuffer(2, l.length, SR);
    buf.copyToChannel(l, 0);
    buf.copyToChannel(r, 1);
    S.stems[st.id] = buf;
    S.stemOn[st.id] = st.id !== 'vocals';
    S.stemGain[st.id] = 1;
  }
  renderStems();
  $('stems').hidden = false;
}

function renderStems() {
  const list = $('stem-list');
  list.innerHTML = '';
  for (const st of STEMS) {
    const row = document.createElement('div');
    row.className = `st-stem${S.stemOn[st.id] ? '' : ' off'}`;
    row.style.setProperty('--c', st.color);
    row.innerHTML = `
      <span class="st-dot"></span>
      <span class="st-stem-name"></span>
      <label class="st-switch" title="开 / 关"><input type="checkbox" ${S.stemOn[st.id] ? 'checked' : ''} /><span></span></label>
      <input type="range" min="0" max="1.5" step="0.01" value="${S.stemGain[st.id]}" title="音量" />`;
    row.querySelector('.st-stem-name').textContent = st.label;
    const [chk, vol] = row.querySelectorAll('input');
    chk.addEventListener('change', () => {
      S.stemOn[st.id] = chk.checked;
      row.classList.toggle('off', !chk.checked);
      preview.update();
    });
    vol.addEventListener('input', () => {
      S.stemGain[st.id] = Number(vol.value);
      preview.update();
    });
    list.appendChild(row);
  }
}

$('presets').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  const off = btn.dataset.off ? btn.dataset.off.split(',') : [];
  for (const st of STEMS) S.stemOn[st.id] = !off.includes(st.id);
  renderStems();
  preview.update();
});

// ---------------- stem preview player
const preview = {
  playing: false,
  sources: [],
  gains: {},
  startCtx: 0,
  startPos: 0,
  pos: 0,
  duration() { return S.original ? S.original.duration : 0; },
  position() {
    return this.playing ? Math.min(this.startPos + ctx.currentTime - this.startCtx, this.duration()) : this.pos;
  },
  play() {
    const c = audio();
    this.stop();
    if (this.pos >= this.duration()) this.pos = 0;
    const when = c.currentTime + 0.03;
    for (const st of STEMS) {
      const g = c.createGain();
      g.gain.value = S.stemOn[st.id] ? S.stemGain[st.id] : 0;
      g.connect(master);
      this.gains[st.id] = g;
      const src = c.createBufferSource();
      src.buffer = S.stems[st.id];
      src.connect(g);
      src.start(when, this.pos);
      this.sources.push(src);
    }
    this.startCtx = when;
    this.startPos = this.pos;
    this.playing = true;
    $('preview-play').textContent = '❚❚ 暂停';
    requestAnimationFrame(previewTick);
  },
  stop() {
    if (this.playing) this.pos = this.position();
    for (const s of this.sources) {
      try { s.stop(); } catch {}
      s.disconnect();
    }
    this.sources = [];
    Object.values(this.gains).forEach((g) => g.disconnect());
    this.gains = {};
    this.playing = false;
    $('preview-play').textContent = '▶ 试听';
  },
  update() {
    for (const st of STEMS) {
      const g = this.gains[st.id];
      if (g) g.gain.setTargetAtTime(S.stemOn[st.id] ? S.stemGain[st.id] : 0, ctx.currentTime, 0.01);
    }
  },
};

let previewSeeking = false;
function previewTick() {
  const pos = preview.position();
  if (!previewSeeking) $('preview-seek').value = String(Math.round((pos / (preview.duration() || 1)) * 1000));
  $('preview-time').textContent = `${fmt(pos)} / ${fmt(preview.duration())}`;
  if (preview.playing && pos >= preview.duration()) {
    preview.stop();
    preview.pos = 0;
  }
  if (preview.playing) requestAnimationFrame(previewTick);
}
$('preview-play').addEventListener('click', () => (preview.playing ? preview.stop() : preview.play()));
$('preview-seek').addEventListener('input', () => { previewSeeking = true; });
$('preview-seek').addEventListener('change', () => {
  previewSeeking = false;
  const wasPlaying = preview.playing;
  preview.stop();
  preview.pos = (Number($('preview-seek').value) / 1000) * preview.duration();
  if (wasPlaying) preview.play();
  else previewTick();
});

// ---------------- confirm the backing
$('btn-confirm').addEventListener('click', () => {
  preview.stop();
  const len = S.original.length;
  const out = ctx.createBuffer(2, len, SR);
  for (let c = 0; c < 2; c++) {
    const d = out.getChannelData(c);
    for (const st of STEMS) {
      if (!S.stemOn[st.id]) continue;
      const src = S.stems[st.id].getChannelData(c);
      const g = S.stemGain[st.id];
      for (let i = 0; i < len; i++) d[i] += src[i] * g;
    }
  }
  const off = STEMS.filter((st) => !S.stemOn[st.id]).map((st) => st.label);
  useBacking(out, off.length ? `去掉了 ${off.join('、')}` : '全部音轨');
});
$('btn-use-original').addEventListener('click', () => {
  preview.stop();
  useBacking(S.original, '原曲');
});

function useBacking(buffer, label) {
  stopEverything();
  if (S.backing) dropCache(S.backing.key);
  S.backing = {
    key: `backing-${++S.backingSerial}`,
    buffer,
    rate: 1,
    start: 0,
    gain: Number($('backing-vol').value),
    peaks: computePeaks(channelsOf(buffer)),
    label,
  };
  $('backing-label').textContent = label;
  $('backing-summary').textContent = `${S.songName}（${label}）`;
  showStep(2);
  if (S.latencyMs == null) setLatency(defaultLatency());
  listDevices();
  fitView();
  drawAll();
  $('step-record').scrollIntoView({ behavior: 'smooth', block: 'start' });
  // Warm up the stretched backing for the selected speed so recording can start immediately.
  if (S.speed !== 1) prepare();
}

function showStep(n) {
  $('step-backing').classList.toggle('collapsed', n === 2);
  $('step-record').hidden = n !== 2;
  $('step-fx').hidden = n !== 2;
  $('stepper-1').className = n === 1 ? 'active' : 'done';
  $('stepper-2').className = n === 2 ? 'active' : '';
}

$('btn-edit-backing').addEventListener('click', () => {
  stopEverything();
  $('step-backing').classList.remove('collapsed');
  $('stepper-1').className = 'active';
  $('step-backing').scrollIntoView({ behavior: 'smooth', block: 'start' });
});
$('btn-back').addEventListener('click', () => $('btn-edit-backing').click());

// ================================================================ STEP 2: recording workspace
const timelineEl = $('timeline');
const takeLane = $('take-lane');
const activeTake = () => S.takes.find((t) => t.id === S.active) || null;

function totalDuration() {
  let d = S.backing ? S.backing.buffer.duration : 0;
  for (const t of S.takes) d = Math.max(d, t.start + t.buffer.duration * t.rate);
  return d;
}

const laneWidth = () => $('ruler').clientWidth;
const timeToX = (t, w) => ((t - S.view.start) / S.view.dur) * w;
const xToTime = (x, w) => S.view.start + (x / w) * S.view.dur;

function clampView() {
  const total = Math.max(1, totalDuration());
  S.view.dur = clamp(S.view.dur, Math.min(1, total), total);
  S.view.start = clamp(S.view.start, 0, total - S.view.dur);
  const scroll = $('scroll');
  scroll.hidden = S.view.dur >= total - 1e-6;
  scroll.value = String(total > S.view.dur ? Math.round((S.view.start / (total - S.view.dur)) * 1000) : 0);
}

function fitView() {
  S.view.start = 0;
  S.view.dur = Math.max(1, totalDuration());
  clampView();
}

function zoomAt(factor, center) {
  const old = S.view.dur;
  const rel = (center - S.view.start) / old;
  S.view.dur = old * factor;
  clampView();
  S.view.start = center - rel * S.view.dur;
  clampView();
  drawAll();
}

// ---------------- drawing
function prepCanvas(cv) {
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth;
  const h = cv.clientHeight;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
  }
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  return { g, w, h };
}

// Draws peaks of an item placed on the song timeline at `start`, `rate` song-seconds per second.
function drawWave(cv, peaks, item, color, clipColor) {
  const { g, w, h } = prepCanvas(cv);
  if (w) drawPeaks(g, w, h, peaks, item, color, clipColor);
}

function drawPeaks(g, w, h, peaks, item, color, clipColor) {
  const mid = h / 2;
  const amp = (h / 2) * 0.9;
  const end = item.start + ((peaks.n * BLOCK) / SR) * item.rate;
  if (clipColor) {
    const x0 = Math.max(0, timeToX(item.start, w));
    const x1 = Math.min(w, timeToX(end, w));
    if (x1 > x0) {
      g.fillStyle = clipColor;
      g.fillRect(x0, 2, x1 - x0, h - 4);
    }
  }
  g.fillStyle = color;
  const secPerPx = S.view.dur / w;
  const samplesPerSec = SR / item.rate;
  for (let x = 0; x < w; x++) {
    const t0 = S.view.start + x * secPerPx;
    const i0 = (t0 - item.start) * samplesPerSec;
    const i1 = (t0 + secPerPx - item.start) * samplesPerSec;
    if (i1 <= 0) continue;
    const b0 = Math.max(0, Math.floor(i0 / BLOCK));
    if (b0 >= peaks.n) break;
    const b1 = Math.max(b0 + 1, Math.min(peaks.n, Math.ceil(i1 / BLOCK)));
    let lo = 0, hi = 0;
    for (let b = b0; b < b1; b++) {
      if (peaks.min[b] < lo) lo = peaks.min[b];
      if (peaks.max[b] > hi) hi = peaks.max[b];
    }
    const y0 = mid - clamp(hi, -1, 1) * amp;
    const y1 = mid - clamp(lo, -1, 1) * amp;
    g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
  }
  g.fillStyle = css('--d-border');
  g.fillRect(0, mid, w, 1);
}

function drawRuler() {
  const { g, w, h } = prepCanvas($('ruler'));
  if (!w) return;
  const pxPerSec = w / S.view.dur;
  const steps = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120];
  const step = steps.find((s) => s * pxPerSec >= 70) || 120;
  g.fillStyle = css('--d-text-soft');
  g.strokeStyle = css('--d-border');
  g.font = '11px system-ui, sans-serif';
  g.textBaseline = 'top';
  const first = Math.ceil(S.view.start / step);
  const last = Math.floor((S.view.start + S.view.dur) / step);
  for (let k = first; k <= last; k++) {
    const t = k * step;
    const x = Math.round(timeToX(t, w)) + 0.5;
    g.beginPath();
    g.moveTo(x, h - 9);
    g.lineTo(x, h);
    g.stroke();
    g.fillText(fmt(t, step < 1 ? 2 : 0), x + 3, 5);
  }
  g.fillStyle = css('--d-border');
  g.fillRect(0, h - 1, w, 1);
}

// The recording track shows the selected take; while recording, the live input is drawn on top.
function drawTakeLane() {
  const { g, w, h } = prepCanvas($('take-canvas'));
  if (!w) return;
  const t = activeTake();
  if (t) {
    const dim = R || S.recMuted;
    drawPeaks(g, w, h, t.peaks, t, dim ? css('--st-take-dim') : css('--st-take'),
      dim ? 'rgba(128, 128, 128, 0.08)' : 'rgba(239, 108, 0, 0.10)');
  } else if (!R) {
    g.fillStyle = css('--d-text-soft');
    g.font = '13px system-ui, sans-serif';
    g.textBaseline = 'middle';
    g.fillText('还没有录音 —— 按 ● 录音（或 R 键）开始', 12, h / 2);
  }
  if (R) drawLive(g, w, h);
}

function drawAll() {
  if ($('step-record').hidden || !S.backing) return;
  clampView();
  drawRuler();
  drawWave($('backing-canvas'), S.backing.peaks, S.backing, css('--st-wave'));
  drawTakeLane();
  updateOverlay();
}

function updateOverlay() {
  const w = laneWidth();
  if (!w) return;
  const region = $('region');
  if (S.region) {
    const x0 = timeToX(S.region.a, w);
    const x1 = timeToX(S.region.b, w);
    region.hidden = x1 < 0 || x0 > w;
    region.style.left = `${x0}px`;
    region.style.width = `${Math.max(2, x1 - x0)}px`;
  } else region.hidden = true;
  const pos = position();
  const x = timeToX(pos, w);
  $('playhead').style.left = `${x}px`;
  $('playhead').hidden = x < -2 || x > w + 2;
  $('clock').innerHTML = `${fmt(pos, 1)} <small>/ ${fmt(totalDuration())}</small>`;
}

function updateRegionUI() {
  $('region-label').textContent = S.region ? `A ${fmt(S.region.a, 1)} → B ${fmt(S.region.b, 1)}` : '未选区间';
  $('btn-clear-region').hidden = !S.region;
  $('zoom-region').disabled = !S.region;
}

new ResizeObserver(() => drawAll()).observe(timelineEl);
window.addEventListener('themechange', () => drawAll());
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => drawAll());

// ---------------- the recording track (one lane, many takes)
function updateTakeUI() {
  const t = activeTake();
  const select = $('take-select');
  select.innerHTML = '';
  if (!S.takes.length) select.add(new Option('（暂无）', ''));
  for (const o of S.takes) {
    const label = `${o.starred ? '★ ' : ''}${o.name}${o.rate !== 1 ? ` (${Math.round(o.rate * 100)}%)` : ''}`;
    select.add(new Option(label, String(o.id), false, o.id === S.active));
  }
  const none = !t;
  const idx = S.takes.indexOf(t);
  select.disabled = none;
  $('take-prev').disabled = none || idx <= 0;
  $('take-next').disabled = none || idx >= S.takes.length - 1;
  for (const id of ['take-star', 'take-download', 'take-delete']) $(id).disabled = none;
  takeLane.querySelectorAll('[data-nudge]').forEach((b) => { b.disabled = none; });
  $('take-star').classList.toggle('on', !!t?.starred);
  $('take-star').textContent = t?.starred ? '★' : '☆';
  $('take-listen').classList.toggle('on', !S.recMuted);
  takeLane.classList.toggle('muted', S.recMuted);
  updateOffsetLabel();
  clampView();
}

function updateOffsetLabel() {
  const t = activeTake();
  const ms = t ? Math.round((t.start - t.origStart) * 1000) : 0;
  $('take-off').textContent = `${ms > 0 ? '+' : ''}${ms} ms`;
}

function selectTake(id) {
  if (R) return;
  S.active = id;
  updateTakeUI();
  drawAll();
  if (P.playing) play(position());
}

$('take-select').addEventListener('change', (e) => selectTake(Number(e.target.value)));
$('take-prev').addEventListener('click', () => stepTake(-1));
$('take-next').addEventListener('click', () => stepTake(1));
function stepTake(dir) {
  const idx = S.takes.indexOf(activeTake());
  const next = S.takes[idx + dir];
  if (next) selectTake(next.id);
}

$('take-star').addEventListener('click', () => {
  const t = activeTake();
  if (!t) return;
  t.starred = !t.starred;
  updateTakeUI();
});
$('take-listen').addEventListener('click', () => {
  S.recMuted = !S.recMuted;
  updateTakeUI();
  drawTakeLane();
  if (P.playing && !R) play(position());
});
$('take-vol').addEventListener('input', (e) => {
  S.recGain = Number(e.target.value);
  const t = activeTake();
  const node = t && P.gains.get(t.key);
  if (node) node.gain.setTargetAtTime(S.recGain, ctx.currentTime, 0.01);
});
takeLane.querySelectorAll('[data-nudge]').forEach((btn) =>
  btn.addEventListener('click', () => {
    const t = activeTake();
    if (!t || R) return;
    t.start += Number(btn.dataset.nudge) / 1000;
    updateOffsetLabel();
    drawTakeLane();
    if (P.playing && !S.recMuted) play(position());
  }));
$('take-download').addEventListener('click', () => {
  const t = activeTake();
  if (t) downloadWav([t.buffer.getChannelData(0)], `${S.songName}-${t.name}.wav`);
});
$('take-delete').addEventListener('click', () => {
  const t = activeTake();
  if (!t || R || !confirm(`删除「${t.name}」？`)) return;
  const idx = S.takes.indexOf(t);
  S.takes.splice(idx, 1);
  dropCache(t.key);
  S.active = (S.takes[idx] || S.takes[idx - 1])?.id ?? null;
  updateTakeUI();
  drawAll();
  if (P.playing) play(position());
});

function addTake(data, start, rate) {
  const id = S.nextTake++;
  const buffer = ctx.createBuffer(1, data.length, SR);
  buffer.copyToChannel(data, 0);
  S.takes.push({
    id,
    key: `take-${id}`,
    name: `录音 ${id}`,
    buffer,
    rate,
    start,
    origStart: start,
    starred: false,
    peaks: computePeaks([data]),
  });
  S.active = id;
  updateTakeUI();
  drawAll();
}

// ---------------- pointer interaction on the timeline
const insideTake = (t, time) => time >= t.start && time <= t.start + t.buffer.duration * t.rate;

function attachPointer(cv, takeFn = () => null) {
  cv.addEventListener('pointermove', (e) => {
    if (e.buttons) return;
    const take = takeFn();
    const w = cv.clientWidth;
    const x = e.offsetX;
    let cursor = 'crosshair';
    if (S.region && (Math.abs(x - timeToX(S.region.a, w)) < 6 || Math.abs(x - timeToX(S.region.b, w)) < 6)) cursor = 'ew-resize';
    else if (take && insideTake(take, xToTime(x, w))) cursor = 'grab';
    cv.style.cursor = cursor;
  });
  cv.addEventListener('pointerdown', (e) => {
    if (R || e.button !== 0) return;
    const take = takeFn();
    const rect = cv.getBoundingClientRect();
    const w = rect.width;
    const x0 = e.clientX - rect.left;
    const t0 = xToTime(x0, w);
    const total = totalDuration();
    let mode = 'select';
    let fixed = clamp(t0, 0, total);
    if (S.region) {
      if (Math.abs(x0 - timeToX(S.region.a, w)) < 6) { mode = 'edge'; fixed = S.region.b; }
      else if (Math.abs(x0 - timeToX(S.region.b, w)) < 6) { mode = 'edge'; fixed = S.region.a; }
    }
    if (mode === 'select' && take && insideTake(take, t0)) mode = 'move';
    const startPos = take ? take.start : 0;
    let dragged = mode === 'edge';
    cv.setPointerCapture(e.pointerId);
    if (mode === 'move') cv.style.cursor = 'grabbing';

    const move = (ev) => {
      const x = ev.clientX - rect.left;
      if (!dragged && Math.abs(x - x0) < 4) return;
      dragged = true;
      if (mode === 'move') {
        const fine = ev.altKey ? 0.1 : 1;
        take.start = startPos + ((x - x0) / w) * S.view.dur * fine;
        updateOffsetLabel();
        drawTakeLane();
      } else {
        const t = clamp(xToTime(x, w), 0, total);
        S.region = { a: Math.min(fixed, t), b: Math.max(fixed, t) };
        updateRegionUI();
        updateOverlay();
      }
    };
    const up = () => {
      cv.removeEventListener('pointermove', move);
      cv.removeEventListener('pointerup', up);
      cv.removeEventListener('pointercancel', up);
      if (mode === 'move') {
        cv.style.cursor = 'grab';
        if (dragged) {
          if (P.playing && !S.recMuted) play(position());
          return;
        }
      }
      if (!dragged) {
        seekTo(clamp(t0, 0, total));
        return;
      }
      if (S.region && S.region.b - S.region.a < 0.2) S.region = null;
      updateRegionUI();
      updateOverlay();
      if (S.region) {
        if (P.playing && S.loop) play(S.region.a);
        else if (!P.playing) seekTo(S.region.a);
      }
    };
    cv.addEventListener('pointermove', move);
    cv.addEventListener('pointerup', up);
    cv.addEventListener('pointercancel', up);
  });
}

attachPointer($('ruler'));
attachPointer($('backing-canvas'));
attachPointer($('take-canvas'), activeTake);

timelineEl.addEventListener('wheel', (e) => {
  const w = laneWidth();
  const rect = $('ruler').getBoundingClientRect();
  const x = clamp(e.clientX - rect.left, 0, w);
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    zoomAt(Math.exp(e.deltaY * 0.002), xToTime(x, w));
  } else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
    e.preventDefault();
    const d = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
    S.view.start += (d / w) * S.view.dur;
    drawAll();
  }
}, { passive: false });

$('scroll').addEventListener('input', () => {
  const total = totalDuration();
  S.view.start = (Number($('scroll').value) / 1000) * (total - S.view.dur);
  drawAll();
});
$('zoom-in').addEventListener('click', () => zoomAt(0.5, position()));
$('zoom-out').addEventListener('click', () => zoomAt(2, position()));
$('zoom-fit').addEventListener('click', () => { fitView(); drawAll(); });
$('zoom-region').addEventListener('click', () => {
  if (!S.region) return;
  const pad = (S.region.b - S.region.a) * 0.08;
  S.view.dur = S.region.b - S.region.a + 2 * pad;
  S.view.start = S.region.a - pad;
  drawAll();
});

// ---------------- playback engine
// Segments are scheduled sample-accurately on the AudioContext clock. Looping schedules the
// next pass of the A-B region shortly before the current one ends.
const P = { playing: false, segs: [], next: null, timer: null, gains: new Map(), loopRange: null };

function audibleItems() {
  const take = S.recMuted ? null : activeTake();
  return take ? [S.backing, take] : [S.backing];
}

async function prepare() {
  const items = audibleItems();
  const needsWork = items.some((it) => {
    const f = stretchFactor(it, S.speed);
    return Math.abs(f - 1) > 1e-4 && !stretchCache.has(`${it.key}@${f}`);
  });
  if (needsWork) setRecStatus(`正在生成 ${Math.round(S.speed * 100)}% 速度的音频…`);
  const bufs = await Promise.all(items.map((it) => playable(it, S.speed)));
  if (needsWork) setRecStatus('');
  return { items, bufs };
}

function gainFor(item) {
  let g = P.gains.get(item.key);
  if (!g) {
    g = ctx.createGain();
    g.gain.value = item === S.backing ? item.gain : S.recGain;
    // The recording track goes through the effects chain; the backing goes straight out.
    g.connect(item === S.backing ? master : fxInput());
    P.gains.set(item.key, g);
  }
  return g;
}

function scheduleSegment(prepared, from, to, when) {
  const s = S.speed;
  const srcs = [];
  const segEnd = to == null ? null : when + (to - from) / s;
  prepared.items.forEach((it, i) => {
    const buf = prepared.bufs[i];
    let offset = (from - it.start) / s; // seconds into the (stretched) buffer
    let at = when;
    if (offset < 0) {
      at = when - offset;
      offset = 0;
    }
    if (offset >= buf.duration || (segEnd != null && at >= segEnd)) return;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(gainFor(it));
    src.start(at, offset);
    if (segEnd != null) src.stop(segEnd);
    srcs.push(src);
  });
  P.segs.push({ from, to, when, srcs });
}

function startPlayback(prepared, from, when, { to = null, loop = null } = {}) {
  stopPlayback();
  P.playing = true;
  P.loopRange = loop;
  scheduleSegment(prepared, from, loop ? loop.b : to, when);
  if (loop) {
    P.next = { when: when + (loop.b - from) / S.speed };
    P.timer = setInterval(() => {
      while (ctx.currentTime > P.next.when - 0.5) {
        scheduleSegment(prepared, loop.a, loop.b, P.next.when);
        P.next.when += (loop.b - loop.a) / S.speed;
      }
      const now = ctx.currentTime;
      while (P.segs.length > 2 && P.segs[1].when < now) P.segs.shift();
    }, 100);
  }
  $('btn-play').textContent = '❚❚ 暂停';
}

function stopPlayback() {
  clearInterval(P.timer);
  P.timer = null;
  for (const seg of P.segs) {
    for (const s of seg.srcs) {
      try { s.stop(); } catch {}
      s.disconnect();
    }
  }
  P.segs = [];
  for (const g of P.gains.values()) g.disconnect();
  P.gains.clear();
  P.playing = false;
  P.loopRange = null;
  $('btn-play').textContent = '▶ 播放';
}

function position() {
  if (!P.playing || !P.segs.length) return S.cursor;
  const now = ctx.currentTime;
  let seg = P.segs[0];
  for (const sg of P.segs) if (sg.when <= now) seg = sg;
  if (now < seg.when) return seg.from;
  const pos = seg.from + (now - seg.when) * S.speed;
  return seg.to != null ? Math.min(pos, seg.to) : pos;
}

let playToken = 0;
async function play(from = S.cursor) {
  const c = audio();
  const token = ++playToken;
  const loop = S.loop && S.region ? S.region : null;
  if (loop && (from < loop.a || from >= loop.b)) from = loop.a;
  if (!loop && from >= totalDuration() - 0.05) from = 0;
  S.cursor = from;
  stopPlayback();
  const prepared = await prepare();
  if (token !== playToken) return;
  startPlayback(prepared, from, c.currentTime + 0.05, { loop });
}

function pause() {
  playToken++;
  if (!P.playing) return;
  S.cursor = position();
  stopPlayback();
  updateOverlay();
}

function stopEverything() {
  if (R) finishRecording();
  pause();
  preview.stop();
}

function seekTo(t) {
  if (P.playing) play(t);
  else {
    S.cursor = t;
    updateOverlay();
  }
}

function togglePlay() {
  if (R) { finishRecording(); return; }
  if (P.playing) pause();
  else play();
}

function goHome() {
  if (R) return;
  seekTo(S.region ? S.region.a : 0);
  if (S.view.start > S.cursor) { S.view.start = S.cursor; drawAll(); }
}

$('btn-play').addEventListener('click', togglePlay);
$('btn-home').addEventListener('click', goHome);

function toggleLoop() {
  S.loop = !S.loop;
  $('btn-loop').classList.toggle('on', S.loop);
  if (P.playing && !R) play(position());
}
$('btn-loop').addEventListener('click', toggleLoop);
$('btn-clear-region').addEventListener('click', () => {
  S.region = null;
  updateRegionUI();
  updateOverlay();
  if (P.playing && S.loop && !R) play(position());
});

$('backing-vol').addEventListener('input', (e) => {
  if (!S.backing) return;
  S.backing.gain = Number(e.target.value);
  const g = P.gains.get(S.backing.key);
  if (g) g.gain.setTargetAtTime(S.backing.gain, ctx.currentTime, 0.01);
});

$('speed').addEventListener('change', async () => {
  if (R) { $('speed').value = String(S.speed); return; }
  const wasPlaying = P.playing;
  const pos = position();
  pause();
  S.speed = Number($('speed').value);
  if (wasPlaying) await play(pos);
  else await prepare();
});

$('countin').addEventListener('change', () => { S.countIn = Number($('countin').value); });
$('bpm').addEventListener('change', () => {
  S.bpm = clamp(Number($('bpm').value) || 120, 30, 300);
  $('bpm').value = String(S.bpm);
});
let taps = [];
$('btn-tap').addEventListener('click', () => {
  const now = performance.now();
  taps = taps.filter((t) => now - t < 2500);
  taps.push(now);
  if (taps.length >= 3) {
    const interval = (taps[taps.length - 1] - taps[0]) / (taps.length - 1);
    // Taps follow what is heard; convert to the original tempo when playing slowed down.
    S.bpm = clamp(Math.round(60000 / interval / (P.playing ? S.speed : 1)), 30, 300);
    $('bpm').value = String(S.bpm);
  }
});

// ---------------- frame loop: playhead, follow, end of song
function frame() {
  if (P.playing || R) {
    const pos = position();
    const total = totalDuration();
    if (!R && P.playing && !P.loopRange && pos >= total) {
      pause();
      S.cursor = 0;
    }
    if (R && !R.region && pos >= (S.backing ? S.backing.buffer.duration : 0) + 0.5) finishRecording();
    if (P.playing && (pos > S.view.start + S.view.dur * 0.97 || pos < S.view.start)) {
      S.view.start = pos - S.view.dur * 0.05;
      drawAll();
    } else if (R) {
      drawTakeLane();
      updateOverlay();
    } else updateOverlay();
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// ---------------- recording
const RECORDER_WORKLET = `
  class Recorder extends AudioWorkletProcessor {
    process(inputs) {
      const input = inputs[0];
      if (input.length) {
        const mono = new Float32Array(input[0].length);
        for (const ch of input) for (let i = 0; i < mono.length; i++) mono[i] += ch[i] / input.length;
        this.port.postMessage({ frame: currentFrame, data: mono }, [mono.buffer]);
      }
      return true;
    }
  }
  registerProcessor('st-recorder', Recorder);`;
let workletReady = null;
let R = null; // active recording
let arming = false;

function defaultLatency() {
  const c = audio();
  return clamp(Math.round(((c.outputLatency || 0) + (c.baseLatency || 0)) * 1000) + 10, 0, 300);
}

function setLatency(ms) {
  S.latencyMs = ms;
  $('latency').value = String(ms);
  $('latency-value').textContent = `${ms} ms`;
}
$('latency').addEventListener('input', () => setLatency(Number($('latency').value)));

async function listDevices() {
  const select = $('device');
  try {
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    const current = select.value;
    select.innerHTML = '<option value="">默认设备</option>';
    devices.forEach((d, i) => {
      if (!d.deviceId || d.deviceId === 'default') return;
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || `输入设备 ${i + 1}`;
      select.appendChild(opt);
    });
    select.value = current;
    if (select.value !== current) select.value = '';
  } catch {}
}
navigator.mediaDevices?.addEventListener?.('devicechange', listDevices);

function click(time, accent) {
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.frequency.value = accent ? 1760 : 1175;
  g.gain.setValueAtTime(0.0001, time);
  g.gain.exponentialRampToValueAtTime(0.5, time + 0.002);
  g.gain.exponentialRampToValueAtTime(0.0001, time + 0.07);
  osc.connect(g).connect(ctx.destination);
  osc.start(time);
  osc.stop(time + 0.08);
}

function showCountdown(t0, beat, n) {
  const el = $('countdown');
  for (let i = 0; i < n; i++) {
    setTimeout(() => {
      if (!R) return;
      el.hidden = false;
      el.textContent = String(n - i);
    }, Math.max(0, (t0 + i * beat - ctx.currentTime) * 1000));
  }
  setTimeout(() => { el.hidden = true; }, Math.max(0, (t0 + n * beat - ctx.currentTime) * 1000));
}

async function startRecording() {
  if (R || arming || !S.backing) return;
  arming = true;
  try {
    await armAndStart();
  } finally {
    arming = false;
  }
}

async function armAndStart() {
  const c = audio();
  pause();
  let stream;
  try {
    stream = await openInput();
  } catch (e) {
    setRecStatus(`无法打开麦克风 / 声卡输入：${e.message || e}`);
    return;
  }
  listDevices(); // device labels are only available after permission is granted
  workletReady ??= c.audioWorklet.addModule(
    URL.createObjectURL(new Blob([RECORDER_WORKLET], { type: 'application/javascript' })),
  );
  await workletReady;
  const prepared = await prepare();

  const input = c.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(c, 'st-recorder');
  const sink = c.createGain();
  sink.gain.value = 0;
  input.connect(node).connect(sink).connect(c.destination);

  const region = S.region ? { ...S.region } : null;
  const from = region ? region.a : S.cursor >= totalDuration() - 0.05 ? 0 : S.cursor;
  const speed = S.speed;
  const beat = 60 / (S.bpm * speed);
  const t0 = c.currentTime + 0.25;
  for (let i = 0; i < S.countIn; i++) click(t0 + i * beat, i % 4 === 0);
  const start = t0 + S.countIn * beat;

  R = {
    stream, input, node, sink, region, from, speed,
    loop: !!(region && S.loop),
    startFrame: Math.round(start * SR),
    latF: Math.round((S.latencyMs / 1000) * SR),
    passFrames: region ? Math.round(((region.b - region.a) / speed) * SR) : 0,
    passes: 0,
    data: new Float32Array(SR * 30),
    len: 0,
    level: 0,
  };
  node.port.onmessage = ({ data }) => onCapture(data.frame, data.data);

  S.cursor = from;
  startPlayback(prepared, from, start, region ? (R.loop ? { loop: region } : { to: region.b }) : {});
  showCountdown(t0, beat, S.countIn);
  $('btn-rec').classList.add('active');
  $('btn-rec').textContent = '■ 停止';
  takeLane.classList.add('recording');
  setRecStatus(region ? (R.loop ? '循环录音中：每录完一遍会自动保存为一条新录音，按停止结束。' : '正在录 A-B 区间…') : '录音中…');
  drawAll();
}

function onCapture(frame, chunk) {
  const r = R;
  if (!r) return;
  const skip = r.startFrame - frame;
  if (skip >= chunk.length) return;
  const part = skip > 0 ? chunk.subarray(skip) : chunk;
  if (r.len + part.length > r.data.length) {
    const bigger = new Float32Array(Math.max(r.data.length * 2, r.len + part.length));
    bigger.set(r.data.subarray(0, r.len));
    r.data = bigger;
  }
  r.data.set(part, r.len);
  r.len += part.length;
  for (let i = 0; i < part.length; i += 8) r.level = Math.max(r.level * 0.995, Math.abs(part[i]));
  $('rec-level').style.width = `${Math.min(100, r.level * 140)}%`;
  if (r.region) {
    // The recording is shifted by the latency compensation so that the take lines up at A.
    while (r.len >= (r.passes + 1) * r.passFrames + r.latF) {
      const off = r.passes * r.passFrames + r.latF;
      addTake(r.data.slice(off, off + r.passFrames), r.region.a, r.speed);
      r.passes++;
      if (!r.loop) {
        finishRecording();
        return;
      }
    }
  }
}

function finishRecording() {
  const r = R;
  if (!r) return;
  R = null;
  r.node.port.onmessage = null;
  r.input.disconnect();
  r.node.disconnect();
  r.sink.disconnect();
  r.stream.getTracks().forEach((t) => t.stop());
  playToken++;
  stopPlayback();
  $('countdown').hidden = true;
  $('btn-rec').classList.remove('active');
  $('btn-rec').textContent = '● 录音';
  takeLane.classList.remove('recording');
  $('rec-level').style.width = '0';

  const base = r.region ? r.passes * r.passFrames + r.latF : r.latF;
  const rest = r.len - base;
  // An interrupted loop pass is only kept if at least half of it was played.
  const minLen = r.loop ? r.passFrames / 2 : r.region ? SR : SR * 0.3;
  if (rest > minLen) addTake(r.data.slice(base, r.len), r.region ? r.region.a : r.from, r.speed);
  S.cursor = r.region ? r.region.a : r.from;
  const count = S.takes.length;
  setRecStatus(count ? `已保存，共 ${count} 条录音。用 ‹ › 或下拉框切换试听哪一条，☆ 标记想保留的。` : '没有录到声音。');
  drawAll();
}

function drawLive(g, w, h) {
  const r = R;
  if (!r) return;
  const base = r.region ? r.passes * r.passFrames + r.latF : r.latF;
  const from = r.region ? r.region.a : r.from;
  g.fillStyle = css('--st-rec');
  const mid = h / 2;
  const amp = (h / 2) * 0.9;
  const secPerPx = S.view.dur / w;
  const samplesPerSec = SR / r.speed;
  for (let x = 0; x < w; x++) {
    const t0 = S.view.start + x * secPerPx;
    const i0 = Math.floor((t0 - from) * samplesPerSec) + base;
    const i1 = Math.floor((t0 + secPerPx - from) * samplesPerSec) + base;
    if (i1 <= base) continue;
    if (i0 >= r.len) break;
    let lo = 0, hi = 0;
    const step = Math.max(1, Math.floor((i1 - i0) / 64));
    for (let i = Math.max(base, i0); i < Math.min(r.len, Math.max(i1, i0 + 1)); i += step) {
      const v = r.data[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    const y0 = mid - clamp(hi, -1, 1) * amp;
    g.fillRect(x, y0, 1, Math.max(1, mid - clamp(lo, -1, 1) * amp - y0));
  }
}

function toggleRecord() {
  if (R) finishRecording();
  else startRecording();
}
$('btn-rec').addEventListener('click', toggleRecord);

function openInput() {
  const deviceId = $('device').value;
  return navigator.mediaDevices.getUserMedia({
    audio: {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
  });
}

// ---------------- effects: live chain for playback and input monitoring
let playFx = null;
function fxInput() {
  if (!playFx) {
    playFx = FX.attach(ctx);
    playFx.output.connect(master);
  }
  return playFx.input;
}

let MON = null;
async function setMonitor(on) {
  if (MON) {
    MON.src.disconnect();
    FX.detach(MON.fx);
    MON.stream.getTracks().forEach((t) => t.stop());
    MON = null;
  }
  if (on) {
    const c = audio();
    try {
      const stream = await openInput();
      const src = c.createMediaStreamSource(stream);
      const fx = FX.attach(c);
      src.connect(fx.input);
      fx.output.connect(c.destination);
      MON = { stream, src, fx };
      listDevices();
    } catch (e) {
      setRecStatus(`无法打开麦克风 / 声卡输入：${e.message || e}`);
    }
  }
  $('fx-monitor').classList.toggle('on', !!MON);
  $('fx-monitor').textContent = MON ? '🎸 监听中（点击关闭）' : '🎸 监听输入';
}
$('fx-monitor').addEventListener('click', () => setMonitor(!MON));
$('device').addEventListener('change', () => { if (MON) setMonitor(true); });

// Take at the original tempo, rendered through the effects when any are active.
async function processedTake(take) {
  const dry = await playable(take, 1);
  if (!FX.isActive()) return { channels: [dry.getChannelData(0), dry.getChannelData(0)], gain: S.recGain };
  const wet = await FX.renderOffline(dry, S.recGain);
  return { channels: [wet.getChannelData(0), wet.getChannelData(1)], gain: 1 };
}

$('fx-export').addEventListener('click', async () => {
  const take = activeTake();
  if (!take) {
    setRecStatus('还没有录音可以导出。');
    return;
  }
  setRecStatus('正在处理…');
  const { channels, gain } = await processedTake(take);
  downloadWav(channels.map((c) => c.map((v) => v * gain)), `${S.songName}-${take.name}-效果.wav`);
  setRecStatus(`已导出：${take.name}（${FX.isActive() ? '带效果' : '效果器未开启，导出的是干声'}）`);
});

// ---------------- export
$('btn-export-backing').addEventListener('click', () => {
  if (S.backing) downloadWav(channelsOf(S.backing.buffer), `${S.songName}-伴奏.wav`);
});

$('btn-export-mix').addEventListener('click', async () => {
  if (!S.backing) return;
  const take = activeTake();
  const b = S.backing.buffer;
  let tk = null;
  let len = b.length;
  if (take) {
    setRecStatus('正在导出…');
    tk = await processedTake(take);
    len = Math.max(len, Math.round(take.start * SR) + tk.channels[0].length);
  }
  const out = [new Float32Array(len), new Float32Array(len)];
  for (let c = 0; c < 2; c++) {
    const src = b.getChannelData(c);
    for (let i = 0; i < b.length; i++) out[c][i] = src[i] * S.backing.gain;
  }
  if (tk) {
    const at = Math.round(take.start * SR);
    for (let c = 0; c < 2; c++) {
      const d = tk.channels[c];
      for (let i = Math.max(0, -at); i < d.length && at + i < len; i++) out[c][at + i] += d[i] * tk.gain;
    }
  }
  downloadWav(out, `${S.songName}-${take ? take.name : '伴奏'}-mix.wav`);
  setRecStatus(take ? `已导出：伴奏 + ${take.name}` : '还没有录音，只导出了伴奏。');
});

$('btn-prune').addEventListener('click', () => {
  const removed = S.takes.filter((t) => !t.starred);
  if (!removed.length) return;
  if (!confirm(`删除 ${removed.length} 条没有标 ☆ 的录音？`)) return;
  removed.forEach((t) => dropCache(t.key));
  S.takes = S.takes.filter((t) => t.starred);
  if (!S.takes.some((t) => t.id === S.active)) S.active = S.takes[0]?.id ?? null;
  updateTakeUI();
  drawAll();
  if (P.playing && !R) play(position());
});

// ---------------- keyboard
document.addEventListener('keydown', (e) => {
  if ($('step-record').hidden || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.closest?.('input, select, textarea')) return;
  if (e.code === 'Space') {
    e.preventDefault();
    togglePlay();
  } else if (e.code === 'KeyR') toggleRecord();
  else if (e.code === 'KeyL') toggleLoop();
  else if (e.code === 'BracketLeft') stepTake(-1);
  else if (e.code === 'BracketRight') stepTake(1);
  else if (e.code === 'Home') {
    e.preventDefault();
    goHome();
  }
});
// Don't leave buttons focused, otherwise Space would also "click" the last pressed button.
document.addEventListener('click', (e) => {
  const b = e.target.closest?.('button');
  if (b && e.detail > 0) b.blur();
});

updateRegionUI();
updateTakeUI();
FX.mount($('fx-root'));

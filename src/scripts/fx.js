// Guitar effects processor for the recording track (UI inspired by floor modelers such as the
// Quad Cortex: a signal-chain grid, a knob page for the selected block and footswitches).
// Takes stay dry; the chain is applied live for monitoring/playback and offline for export.

const SLOTS = 8;
const STORE_KEY = 'stems-fx-v1';
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const dB = (v) => Math.pow(10, v / 20);

// ---------------------------------------------------------------- DSP building blocks
function biquad(ctx, type, freq, q = 0.707, gain = 0) {
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.value = freq;
  f.Q.value = q;
  f.gain.value = gain;
  return f;
}

function chain(...nodes) {
  for (let i = 0; i < nodes.length - 1; i++) nodes[i].connect(nodes[i + 1]);
}

function smooth(ctx, param, value) {
  if (!param.stInit) {
    // First assignment when a block is built: jump straight to the value.
    param.value = value;
    param.stInit = true;
  } else param.setTargetAtTime(value, ctx.currentTime, 0.015);
}

// Waveshaper curves. The shaper input domain [-1, 1] stands for [-DRIVE_RANGE, DRIVE_RANGE] so that
// large pre-gains saturate smoothly instead of hitting the edge of the curve.
const DRIVE_RANGE = 8;
const curves = new Map();
function curve(kind) {
  if (curves.has(kind)) return curves.get(kind);
  const n = 8192;
  const c = new Float32Array(n);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const s = ((i / (n - 1)) * 2 - 1) * DRIVE_RANGE;
    let y;
    switch (kind) {
      case 'soft': y = Math.tanh(s); break;
      case 'asym': y = Math.tanh(s + 0.35) - Math.tanh(0.35); break;
      case 'hard': y = Math.tanh(2.5 * s); break;
      case 'fuzz': y = Math.sign(s) * (1 - Math.exp(-3 * Math.abs(s))) + 0.08 * Math.tanh(s * 4) * (s > 0 ? 1 : 0.4); break;
      case 'rect': y = Math.abs(s / DRIVE_RANGE); break;
      default: y = s;
    }
    c[i] = y;
    peak = Math.max(peak, Math.abs(y));
  }
  if (kind !== 'rect') for (let i = 0; i < n; i++) c[i] /= peak;
  curves.set(kind, c);
  return c;
}

// Gate transfer curve: envelope (scaled so the threshold sits at 0.25) -> gain 0..1.
const GATE_CURVE = (() => {
  const n = 4096;
  const c = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    const t = clamp((x - 0.125) / 0.125, 0, 1);
    c[i] = t * t * (3 - 2 * t);
  }
  return c;
})();

function reverbIR(ctx, seconds) {
  const len = Math.max(1, Math.round(seconds * ctx.sampleRate));
  const ir = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let c = 0; c < 2; c++) {
    const d = ir.getChannelData(c);
    for (let i = 0; i < len; i++) {
      const t = i / ctx.sampleRate;
      const fadeIn = Math.min(1, t / 0.004);
      d[i] = (Math.random() * 2 - 1) * Math.exp((-6.9 * t) / seconds) * fadeIn;
    }
  }
  return ir;
}

// ---------------------------------------------------------------- effect types
const CATS = {
  dyn: { name: '动态', color: '#9aa4ae' },
  drive: { name: '失真', color: '#ffa726' },
  amp: { name: '箱头', color: '#ef5350' },
  cab: { name: '箱体', color: '#a1887f' },
  eq: { name: '均衡', color: '#d4e157' },
  mod: { name: '调制', color: '#26c6da' },
  delay: { name: '延迟', color: '#66bb6a' },
  reverb: { name: '混响', color: '#9575cd' },
};

const TYPES = {
  gate: {
    cat: 'dyn', name: '噪声门', short: 'GATE',
    params: [
      { id: 'threshold', label: '门限', min: -90, max: -20, def: -60, unit: 'dB' },
      { id: 'release', label: '释放', min: 10, max: 500, def: 80, unit: 'ms', log: true },
    ],
    build(ctx, p) {
      const input = ctx.createGain();
      const output = ctx.createGain();
      const vca = ctx.createGain();
      vca.gain.value = 0;
      const rect = ctx.createWaveShaper();
      rect.curve = curve('rect');
      const env = biquad(ctx, 'lowpass', 20, 0.5);
      const scale = ctx.createGain();
      const thr = ctx.createWaveShaper();
      thr.curve = GATE_CURVE;
      chain(input, vca, output);
      chain(input, rect, env, scale, thr);
      thr.connect(vca.gain);
      return {
        input, output,
        set(id) {
          if (id === 'threshold') smooth(ctx, scale.gain, 0.25 / dB(p.threshold));
          if (id === 'release') smooth(ctx, env.frequency, 1 / (2 * Math.PI * (p.release / 1000)));
        },
      };
    },
  },
  comp: {
    cat: 'dyn', name: '压缩', short: 'COMP',
    params: [
      { id: 'threshold', label: '门限', min: -60, max: 0, def: -24, unit: 'dB' },
      { id: 'ratio', label: '比率', min: 1, max: 20, def: 4, unit: ':1', log: true },
      { id: 'attack', label: '启动', min: 0.5, max: 100, def: 10, unit: 'ms', log: true },
      { id: 'release', label: '释放', min: 20, max: 1000, def: 150, unit: 'ms', log: true },
      { id: 'makeup', label: '补偿', min: 0, max: 24, def: 6, unit: 'dB' },
    ],
    build(ctx, p) {
      const comp = ctx.createDynamicsCompressor();
      comp.knee.value = 6;
      const output = ctx.createGain();
      comp.connect(output);
      return {
        input: comp, output,
        set(id) {
          if (id === 'threshold') smooth(ctx, comp.threshold, p.threshold);
          if (id === 'ratio') smooth(ctx, comp.ratio, p.ratio);
          if (id === 'attack') smooth(ctx, comp.attack, p.attack / 1000);
          if (id === 'release') smooth(ctx, comp.release, p.release / 1000);
          if (id === 'makeup') smooth(ctx, output.gain, dB(p.makeup));
        },
      };
    },
  },
  drive: {
    cat: 'drive', name: '过载 / 失真', short: 'DRIVE',
    params: [
      { id: 'model', label: '型号', options: ['TS 过载', '失真', '法兹'], def: 0 },
      { id: 'drive', label: '增益', min: 0, max: 10, def: 5 },
      { id: 'tone', label: '音色', min: 0, max: 10, def: 5 },
      { id: 'level', label: '音量', min: -20, max: 10, def: 0, unit: 'dB' },
    ],
    build(ctx, p) {
      const input = ctx.createGain();
      const hp = biquad(ctx, 'highpass', 120);
      const mid = biquad(ctx, 'peaking', 720, 0.7, 0);
      const pre = ctx.createGain();
      const sh = ctx.createWaveShaper();
      sh.oversample = '4x';
      const lp = biquad(ctx, 'lowpass', 3000, 0.7);
      const output = ctx.createGain();
      chain(input, hp, mid, pre, sh, lp, output);
      return {
        input, output,
        set(id) {
          if (id === 'model') {
            sh.curve = curve(['soft', 'hard', 'fuzz'][p.model]);
            smooth(ctx, mid.gain, p.model === 0 ? 9 : p.model === 1 ? 3 : 0);
            smooth(ctx, hp.frequency, p.model === 2 ? 60 : 120);
          }
          if (id === 'model' || id === 'drive') {
            smooth(ctx, pre.gain, dB(6 + p.drive * 3.6 + (p.model === 2 ? 8 : 0)) / DRIVE_RANGE);
          }
          if (id === 'tone') smooth(ctx, lp.frequency, 700 * Math.pow(2, p.tone * 0.45));
          if (id === 'level') smooth(ctx, output.gain, 0.25 * dB(p.level));
        },
      };
    },
  },
  amp: {
    cat: 'amp', name: '箱头', short: 'AMP',
    params: [
      { id: 'model', label: '型号', options: ['清音 Clean', '过载 Crunch', '高增益 Lead'], def: 0 },
      { id: 'gain', label: '增益', min: 0, max: 10, def: 4 },
      { id: 'bass', label: '低音', min: 0, max: 10, def: 5 },
      { id: 'mid', label: '中音', min: 0, max: 10, def: 5 },
      { id: 'treble', label: '高音', min: 0, max: 10, def: 5 },
      { id: 'presence', label: '临场', min: 0, max: 10, def: 5 },
      { id: 'master', label: '总音量', min: -24, max: 6, def: -4, unit: 'dB' },
    ],
    build(ctx, p) {
      const input = ctx.createGain();
      const hp = biquad(ctx, 'highpass', 90);
      const push = biquad(ctx, 'peaking', 900, 0.8, 0);
      const pre = ctx.createGain();
      const sh = ctx.createWaveShaper();
      sh.oversample = '4x';
      const fizz = biquad(ctx, 'lowpass', 9000, 0.6);
      const bass = biquad(ctx, 'lowshelf', 120);
      const mid = biquad(ctx, 'peaking', 650, 0.7);
      const treble = biquad(ctx, 'highshelf', 2800);
      const presence = biquad(ctx, 'highshelf', 5500);
      const output = ctx.createGain();
      chain(input, hp, push, pre, sh, fizz, bass, mid, treble, presence, output);
      return {
        input, output,
        set(id) {
          if (id === 'model') {
            sh.curve = curve(['soft', 'asym', 'hard'][p.model]);
            smooth(ctx, push.gain, p.model === 2 ? 6 : 0);
          }
          if (id === 'model' || id === 'gain') {
            const g = [p.gain * 2, 10 + p.gain * 2.6, 20 + p.gain * 3][p.model];
            smooth(ctx, pre.gain, dB(g) / DRIVE_RANGE);
          }
          if (id === 'bass') smooth(ctx, bass.gain, (p.bass - 5) * 2.4);
          if (id === 'mid') smooth(ctx, mid.gain, (p.mid - 5) * 2.4);
          if (id === 'treble') smooth(ctx, treble.gain, (p.treble - 5) * 2.4);
          if (id === 'presence') smooth(ctx, presence.gain, (p.presence - 5) * 1.6);
          if (id === 'model' || id === 'master') {
            // Heavier models clip harder and sound louder; trim them to similar loudness.
            smooth(ctx, output.gain, 0.35 * [1, 0.75, 0.3][p.model] * dB(p.master));
          }
        },
      };
    },
  },
  cab: {
    cat: 'cab', name: '箱体', short: 'CAB',
    params: [
      { id: 'model', label: '型号', options: ['1x12 开背', '2x12', '4x12 闭背'], def: 1 },
      { id: 'mic', label: '麦克风', min: 0, max: 10, def: 5 },
      { id: 'lowcut', label: '低切', min: 40, max: 250, def: 80, unit: 'Hz', log: true },
      { id: 'highcut', label: '高切', min: 2000, max: 12000, def: 7000, unit: 'Hz', log: true },
      { id: 'level', label: '音量', min: -12, max: 12, def: 0, unit: 'dB' },
    ],
    build(ctx, p) {
      const input = ctx.createGain();
      const hp = biquad(ctx, 'highpass', 80, 0.9);
      const res = biquad(ctx, 'peaking', 100, 1.4, 4);
      const box = biquad(ctx, 'peaking', 450, 1, -3);
      const pres = biquad(ctx, 'peaking', 2500, 1.2, 0);
      const lp1 = biquad(ctx, 'lowpass', 5000, 0.8);
      const lp2 = biquad(ctx, 'lowpass', 5000, 0.6);
      const hc = biquad(ctx, 'lowpass', 7000, 0.5);
      const output = ctx.createGain();
      chain(input, hp, res, box, pres, lp1, lp2, hc, output);
      return {
        input, output,
        set(id) {
          if (id === 'model' || id === 'mic') {
            const cutoff = [5600, 5000, 4300][p.model] * Math.pow(2, (p.mic - 5) / 8);
            smooth(ctx, lp1.frequency, cutoff);
            smooth(ctx, lp2.frequency, cutoff * 1.15);
            smooth(ctx, res.frequency, [115, 100, 85][p.model]);
            smooth(ctx, res.gain, [3, 4, 5][p.model]);
            smooth(ctx, pres.gain, (p.mic - 5) * 1.2);
          }
          if (id === 'lowcut') smooth(ctx, hp.frequency, p.lowcut);
          if (id === 'highcut') smooth(ctx, hc.frequency, p.highcut);
          if (id === 'level') smooth(ctx, output.gain, 1.4 * dB(p.level));
        },
      };
    },
  },
  eq: {
    cat: 'eq', name: '均衡器', short: 'EQ',
    params: [
      { id: 'lowcut', label: '低切', min: 20, max: 400, def: 20, unit: 'Hz', log: true },
      { id: 'bass', label: '低频', min: -12, max: 12, def: 0, unit: 'dB' },
      { id: 'midfreq', label: '中频点', min: 200, max: 5000, def: 800, unit: 'Hz', log: true },
      { id: 'mid', label: '中频', min: -12, max: 12, def: 0, unit: 'dB' },
      { id: 'treble', label: '高频', min: -12, max: 12, def: 0, unit: 'dB' },
      { id: 'highcut', label: '高切', min: 2000, max: 20000, def: 20000, unit: 'Hz', log: true },
    ],
    build(ctx, p) {
      const lc = biquad(ctx, 'highpass', 20);
      const bass = biquad(ctx, 'lowshelf', 100);
      const mid = biquad(ctx, 'peaking', 800, 0.9);
      const treble = biquad(ctx, 'highshelf', 5000);
      const hc = biquad(ctx, 'lowpass', 20000);
      chain(lc, bass, mid, treble, hc);
      return {
        input: lc, output: hc,
        set(id) {
          if (id === 'lowcut') smooth(ctx, lc.frequency, p.lowcut);
          if (id === 'bass') smooth(ctx, bass.gain, p.bass);
          if (id === 'midfreq') smooth(ctx, mid.frequency, p.midfreq);
          if (id === 'mid') smooth(ctx, mid.gain, p.mid);
          if (id === 'treble') smooth(ctx, treble.gain, p.treble);
          if (id === 'highcut') smooth(ctx, hc.frequency, p.highcut);
        },
      };
    },
  },
  chorus: {
    cat: 'mod', name: '合唱', short: 'CHO',
    params: [
      { id: 'rate', label: '速度', min: 0.1, max: 5, def: 0.8, unit: 'Hz', log: true },
      { id: 'depth', label: '深度', min: 0, max: 10, def: 4 },
      { id: 'mix', label: '混合', min: 0, max: 100, def: 40, unit: '%' },
    ],
    build(ctx, p) {
      const input = ctx.createGain();
      const output = ctx.createGain();
      const dry = ctx.createGain();
      const wet = ctx.createGain();
      const d1 = ctx.createDelay(0.1);
      const d2 = ctx.createDelay(0.1);
      d1.delayTime.value = 0.012;
      d2.delayTime.value = 0.017;
      const lfo = ctx.createOscillator();
      const m1 = ctx.createGain();
      const m2 = ctx.createGain();
      const merger = ctx.createChannelMerger(2);
      chain(input, dry, output);
      input.connect(d1);
      input.connect(d2);
      d1.connect(merger, 0, 0);
      d2.connect(merger, 0, 1);
      chain(merger, wet, output);
      lfo.connect(m1).connect(d1.delayTime);
      lfo.connect(m2).connect(d2.delayTime);
      lfo.start();
      return {
        input, output,
        set(id) {
          if (id === 'rate') smooth(ctx, lfo.frequency, p.rate);
          if (id === 'depth') {
            smooth(ctx, m1.gain, p.depth * 0.0006);
            smooth(ctx, m2.gain, -p.depth * 0.0006);
          }
          if (id === 'mix') {
            smooth(ctx, wet.gain, p.mix / 100);
            smooth(ctx, dry.gain, 1 - p.mix / 200);
          }
        },
        dispose() { lfo.stop(); },
      };
    },
  },
  tremolo: {
    cat: 'mod', name: '颤音', short: 'TREM',
    params: [
      { id: 'rate', label: '速度', min: 1, max: 12, def: 5, unit: 'Hz', log: true },
      { id: 'depth', label: '深度', min: 0, max: 100, def: 50, unit: '%' },
    ],
    build(ctx, p) {
      const vca = ctx.createGain();
      const lfo = ctx.createOscillator();
      const amt = ctx.createGain();
      lfo.connect(amt).connect(vca.gain);
      lfo.start();
      return {
        input: vca, output: vca,
        set(id) {
          if (id === 'rate') smooth(ctx, lfo.frequency, p.rate);
          if (id === 'depth') {
            smooth(ctx, vca.gain, 1 - p.depth / 200);
            smooth(ctx, amt.gain, p.depth / 200);
          }
        },
        dispose() { lfo.stop(); },
      };
    },
  },
  delay: {
    cat: 'delay', name: '延迟', short: 'DLY',
    params: [
      { id: 'time', label: '时间', min: 20, max: 1500, def: 380, unit: 'ms', log: true },
      { id: 'feedback', label: '反馈', min: 0, max: 90, def: 30, unit: '%' },
      { id: 'tone', label: '音色', min: 1000, max: 12000, def: 5000, unit: 'Hz', log: true },
      { id: 'mix', label: '混合', min: 0, max: 100, def: 25, unit: '%' },
    ],
    build(ctx, p) {
      const input = ctx.createGain();
      const output = ctx.createGain();
      const delay = ctx.createDelay(2);
      const tone = biquad(ctx, 'lowpass', 5000);
      const fb = ctx.createGain();
      const wet = ctx.createGain();
      input.connect(output);
      chain(input, delay, tone, fb, delay);
      chain(tone, wet, output);
      return {
        input, output,
        set(id) {
          if (id === 'time') smooth(ctx, delay.delayTime, p.time / 1000);
          if (id === 'feedback') smooth(ctx, fb.gain, p.feedback / 100);
          if (id === 'tone') smooth(ctx, tone.frequency, p.tone);
          if (id === 'mix') smooth(ctx, wet.gain, p.mix / 100);
        },
      };
    },
    tail: (p) => (p.time / 1000) * Math.min(40, Math.log(0.001) / Math.log(Math.max(0.01, p.feedback / 100))),
  },
  reverb: {
    cat: 'reverb', name: '混响', short: 'VERB',
    params: [
      { id: 'decay', label: '衰减', min: 0.3, max: 8, def: 2.2, unit: 's', log: true },
      { id: 'predelay', label: '预延迟', min: 0, max: 200, def: 20, unit: 'ms' },
      { id: 'tone', label: '音色', min: 1500, max: 16000, def: 7000, unit: 'Hz', log: true },
      { id: 'mix', label: '混合', min: 0, max: 100, def: 25, unit: '%' },
    ],
    build(ctx, p) {
      const input = ctx.createGain();
      const output = ctx.createGain();
      const pre = ctx.createDelay(0.5);
      const conv = ctx.createConvolver();
      const tone = biquad(ctx, 'lowpass', 7000);
      const wet = ctx.createGain();
      input.connect(output);
      chain(input, pre, conv, tone, wet, output);
      let timer = null;
      return {
        input, output,
        set(id) {
          if (id === 'decay') {
            clearTimeout(timer);
            if (!conv.buffer) conv.buffer = reverbIR(ctx, p.decay);
            else timer = setTimeout(() => { conv.buffer = reverbIR(ctx, p.decay); }, 120);
          }
          if (id === 'predelay') smooth(ctx, pre.delayTime, p.predelay / 1000);
          if (id === 'tone') smooth(ctx, tone.frequency, p.tone);
          if (id === 'mix') smooth(ctx, wet.gain, (p.mix / 100) * 1.2);
        },
        dispose() { clearTimeout(timer); },
      };
    },
    tail: (p) => p.decay + p.predelay / 1000,
  },
};

const defaults = (type) => Object.fromEntries(TYPES[type].params.map((q) => [q.id, q.def]));
const block = (type, params = {}, bypass = false) => ({ type, params: { ...defaults(type), ...params }, bypass });
const pad = (slots) => Array.from({ length: SLOTS }, (_, i) => slots[i] ?? null);

const BUILTIN = [
  {
    name: 'Neo Soul 清音',
    slots: pad([
      block('gate', { threshold: -62 }),
      block('comp', { threshold: -28, ratio: 4, makeup: 6 }),
      block('amp', { model: 0, gain: 3.5, mid: 5.5, treble: 6, presence: 5.5, master: -4 }),
      block('cab', { model: 1, mic: 5.5 }),
      block('chorus', { rate: 0.6, depth: 3, mix: 25 }),
      block('delay', { time: 380, feedback: 22, mix: 16 }),
      block('reverb', { decay: 2.4, mix: 22 }),
    ]),
  },
  {
    name: '温暖过载',
    slots: pad([
      block('gate'),
      block('drive', { model: 0, drive: 4, tone: 5 }),
      block('amp', { model: 1, gain: 4.5 }),
      block('cab', { model: 2 }),
      block('reverb', { decay: 1.4, mix: 15 }),
    ]),
  },
  {
    name: '主音 Lead',
    slots: pad([
      block('gate', { threshold: -55 }),
      block('drive', { model: 0, drive: 2, tone: 6 }),
      block('amp', { model: 2, gain: 6, mid: 6.5 }),
      block('cab', { model: 2, mic: 6 }),
      block('eq', { lowcut: 90 }),
      block('delay', { time: 450, feedback: 30, mix: 22 }),
      block('reverb', { decay: 2.8, mix: 20 }),
    ]),
  },
  {
    name: '氛围 Ambient',
    slots: pad([
      block('comp'),
      block('amp', { model: 0, gain: 2.5 }),
      block('cab', { model: 0 }),
      block('chorus', { mix: 35 }),
      block('tremolo', { rate: 4, depth: 30 }, true),
      block('delay', { time: 600, feedback: 45, mix: 32 }),
      block('reverb', { decay: 6, mix: 45 }),
    ]),
  },
  { name: '干声 DI', slots: pad([]) },
];

// ---------------------------------------------------------------- state & persistence
const clone = (x) => JSON.parse(JSON.stringify(x));

function loadStore() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY));
    if (s?.current?.slots?.length === SLOTS) {
      s.current.slots = s.current.slots.map((b) => (b && TYPES[b.type] ? { ...b, params: { ...defaults(b.type), ...b.params } } : null));
      s.user = (s.user || []).filter((u) => u?.slots?.length === SLOTS);
      return s;
    }
  } catch {}
  return { current: { name: BUILTIN[0].name, enabled: true, out: 0, slots: clone(BUILTIN[0].slots) }, user: [] };
}

const store = loadStore();
const state = store.current;
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(store)); } catch {}
  }, 200);
}

// ---------------------------------------------------------------- chain instances
const instances = new Set();

function makeBlock(ctx, spec) {
  const fx = TYPES[spec.type].build(ctx, spec.params);
  const bin = ctx.createGain();
  const bout = ctx.createGain();
  const wet = ctx.createGain();
  const dry = ctx.createGain();
  bin.connect(fx.input);
  fx.output.connect(wet).connect(bout);
  bin.connect(dry).connect(bout);
  wet.gain.value = spec.bypass ? 0 : 1;
  dry.gain.value = spec.bypass ? 1 : 0;
  wet.gain.stInit = dry.gain.stInit = true;
  for (const q of TYPES[spec.type].params) fx.set(q.id);
  return {
    in: bin,
    out: bout,
    set: (id) => fx.set(id),
    bypass(b) {
      smooth(ctx, wet.gain, b ? 0 : 1);
      smooth(ctx, dry.gain, b ? 1 : 0);
    },
    dispose() {
      bin.disconnect();
      bout.disconnect();
      fx.dispose?.();
    },
  };
}

function wire(inst) {
  const { ctx } = inst;
  inst.input.disconnect();
  for (const b of inst.blocks.values()) b.dispose();
  inst.blocks.clear();
  let prev = inst.input;
  if (state.enabled) {
    for (const spec of state.slots) {
      if (!spec) continue;
      const b = makeBlock(ctx, spec);
      prev.connect(b.in);
      prev = b.out;
      inst.blocks.set(spec, b);
    }
  }
  prev.connect(inst.output);
  inst.output.gain.value = dB(state.out);
}

function buildInstance(ctx) {
  const input = ctx.createGain();
  // Guitar inputs are mono; fold stereo interfaces down so a signal on one side reaches both ears.
  input.channelCount = 1;
  input.channelCountMode = 'explicit';
  const inst = { ctx, input, output: ctx.createGain(), blocks: new Map() };
  wire(inst);
  return inst;
}

function forEachBlock(spec, fn) {
  for (const inst of instances) {
    const b = inst.blocks.get(spec);
    if (b) fn(b, inst);
  }
}

function structureChanged() {
  for (const inst of instances) wire(inst);
  save();
  render();
}

// ---------------------------------------------------------------- public API
export function attach(ctx) {
  const inst = buildInstance(ctx);
  instances.add(inst);
  return inst;
}

export function detach(inst) {
  instances.delete(inst);
  inst.input.disconnect();
  inst.output.disconnect();
  for (const b of inst.blocks.values()) b.dispose();
  inst.blocks.clear();
}

export function isActive() {
  return state.enabled && state.slots.some((b) => b && !b.bypass);
}

function tailSeconds() {
  let tail = 0.05;
  if (!state.enabled) return tail;
  for (const b of state.slots) {
    if (b && !b.bypass && TYPES[b.type].tail) tail = Math.max(tail, TYPES[b.type].tail(b.params));
  }
  return Math.min(tail, 12);
}

// Renders a (mono) take through the current chain; returns a stereo AudioBuffer including effect tails.
export async function renderOffline(buffer, gain = 1) {
  const sr = buffer.sampleRate;
  const len = buffer.length + Math.round(tailSeconds() * sr);
  const oc = new OfflineAudioContext(2, len, sr);
  const inst = buildInstance(oc);
  const src = oc.createBufferSource();
  src.buffer = buffer;
  const g = oc.createGain();
  g.gain.value = gain;
  src.connect(g).connect(inst.input);
  inst.output.connect(oc.destination);
  src.start(0);
  return oc.startRendering();
}

// ---------------------------------------------------------------- UI
let root = null;
let selected = state.slots.findIndex(Boolean);
let dragFrom = null;

const toNorm = (q, v) =>
  q.options ? v / (q.options.length - 1)
    : q.log ? Math.log(v / q.min) / Math.log(q.max / q.min)
      : (v - q.min) / (q.max - q.min);

function fromNorm(q, n) {
  n = clamp(n, 0, 1);
  if (q.options) return Math.round(n * (q.options.length - 1));
  return q.log ? q.min * Math.pow(q.max / q.min, n) : q.min + n * (q.max - q.min);
}

function fmtValue(q, v) {
  if (q.options) return q.options[v];
  const a = Math.abs(v);
  let s;
  if (q.unit === 'Hz' && v >= 1000) return `${(v / 1000).toFixed(v >= 10000 ? 1 : 2)} kHz`;
  if (a >= 100) s = v.toFixed(0);
  else if (a >= 10) s = v.toFixed(1);
  else s = v.toFixed(q.max <= 10 && !q.unit ? 1 : 2);
  return q.unit ? `${s}${q.unit === '%' || q.unit === ':1' ? '' : ' '}${q.unit}` : s;
}

function arc(r, a0, a1) {
  const pt = (a) => [32 + r * Math.sin(a), 32 - r * Math.cos(a)];
  const [x0, y0] = pt(a0);
  const [x1, y1] = pt(a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)} A${r} ${r} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}

const A0 = -0.75 * Math.PI;
const A1 = 0.75 * Math.PI;

function makeKnob(q, get, setValue, color) {
  const el = document.createElement('div');
  el.className = 'qc-knob';
  el.innerHTML = `
    <svg viewBox="0 0 64 64" aria-hidden="true">
      <path class="qc-k-track" d="${arc(26, A0, A1)}" />
      <path class="qc-k-val" />
      <circle class="qc-k-cap" cx="32" cy="32" r="18" />
      <line class="qc-k-ptr" x1="32" y1="32" x2="32" y2="17" />
    </svg>
    <div class="qc-k-value"></div>
    <div class="qc-k-label"></div>`;
  el.style.setProperty('--c', color);
  el.querySelector('.qc-k-label').textContent = q.label;
  el.title = '上下拖动调节，按住 Shift 微调，双击恢复默认';
  const valPath = el.querySelector('.qc-k-val');
  const ptr = el.querySelector('.qc-k-ptr');
  const valText = el.querySelector('.qc-k-value');
  const update = () => {
    const n = toNorm(q, get());
    const a = A0 + n * (A1 - A0);
    valPath.setAttribute('d', n > 0.001 ? arc(26, A0, a) : '');
    ptr.setAttribute('transform', `rotate(${(a * 180) / Math.PI} 32 32)`);
    valText.textContent = fmtValue(q, get());
  };
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    const n0 = toNorm(q, get());
    const y0 = e.clientY;
    el.classList.add('active');
    const move = (ev) => {
      const span = q.options ? 40 * (q.options.length - 1) : ev.shiftKey ? 800 : 180;
      setValue(fromNorm(q, n0 + (y0 - ev.clientY) / span));
      update();
    };
    const up = () => {
      el.classList.remove('active');
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  });
  el.addEventListener('dblclick', () => { setValue(q.def); update(); });
  el.addEventListener('wheel', (e) => {
    e.preventDefault();
    const step = q.options ? 1 / (q.options.length - 1) : e.shiftKey ? 0.002 : 0.02;
    setValue(fromNorm(q, toNorm(q, get()) + (e.deltaY < 0 ? step : -step)));
    update();
  }, { passive: false });
  update();
  return el;
}

function setParam(spec, id, value) {
  spec.params[id] = value;
  forEachBlock(spec, (b) => b.set(id));
  if (id === 'model') renderGrid();
  save();
}

function toggleBypass(i) {
  const spec = state.slots[i];
  if (!spec) return;
  spec.bypass = !spec.bypass;
  forEachBlock(spec, (b) => b.bypass(spec.bypass));
  save();
  render();
}

function blockLabel(spec) {
  const t = TYPES[spec.type];
  const model = t.params.find((q) => q.options);
  return model ? model.options[spec.params[model.id]] : t.name;
}

function renderGrid() {
  const grid = root.querySelector('.qc-grid-row');
  grid.innerHTML = '';
  state.slots.forEach((spec, i) => {
    const cell = document.createElement('div');
    cell.className = 'qc-cell';
    cell.dataset.i = String(i);
    if (spec) {
      const t = TYPES[spec.type];
      cell.innerHTML = `<button class="qc-block${spec.bypass ? ' off' : ''}${i === selected ? ' sel' : ''}" draggable="true">
          <span class="qc-b-short"></span><span class="qc-b-name"></span></button>`;
      const b = cell.firstElementChild;
      b.style.setProperty('--c', CATS[t.cat].color);
      b.querySelector('.qc-b-short').textContent = t.short;
      b.querySelector('.qc-b-name').textContent = blockLabel(spec);
      b.title = `${t.name}（双击开/关，可拖动换位置）`;
      b.addEventListener('click', () => { selected = i; render(); });
      b.addEventListener('dblclick', () => toggleBypass(i));
      b.addEventListener('dragstart', (e) => {
        dragFrom = i;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(i));
      });
    } else {
      cell.innerHTML = `<button class="qc-empty${i === selected ? ' sel' : ''}" title="添加效果块">+</button>`;
      cell.firstElementChild.addEventListener('click', () => { selected = i; openPicker(i); render(); });
    }
    cell.addEventListener('dragover', (e) => { if (dragFrom != null) { e.preventDefault(); cell.classList.add('drop'); } });
    cell.addEventListener('dragleave', () => cell.classList.remove('drop'));
    cell.addEventListener('drop', (e) => {
      e.preventDefault();
      cell.classList.remove('drop');
      if (dragFrom == null || dragFrom === i) return;
      const s = state.slots;
      [s[dragFrom], s[i]] = [s[i], s[dragFrom]];
      selected = i;
      dragFrom = null;
      structureChanged();
    });
    cell.addEventListener('dragend', () => { dragFrom = null; });
    grid.appendChild(cell);
  });
}

function renderPanel() {
  const panel = root.querySelector('.qc-panel');
  panel.innerHTML = '';
  const spec = state.slots[selected];
  if (!spec) {
    panel.innerHTML = '<div class="qc-panel-empty">点击上方的空位添加效果块；点击效果块在这里调节参数，双击效果块或踩下面的脚踏开关可以开/关。</div>';
    return;
  }
  const t = TYPES[spec.type];
  const color = CATS[t.cat].color;
  const head = document.createElement('div');
  head.className = 'qc-panel-head';
  head.innerHTML = `
    <span class="qc-chip"></span>
    <b></b><span class="qc-cat"></span>
    <button class="qc-btn qc-onoff"></button>
    <button class="qc-btn" data-act="replace">更换</button>
    <button class="qc-btn" data-act="remove">删除</button>`;
  head.querySelector('.qc-chip').style.background = color;
  head.querySelector('b').textContent = t.name;
  head.querySelector('.qc-cat').textContent = CATS[t.cat].name;
  const onoff = head.querySelector('.qc-onoff');
  onoff.textContent = spec.bypass ? '已关闭' : '已开启';
  onoff.classList.toggle('lit', !spec.bypass);
  onoff.style.setProperty('--c', color);
  onoff.addEventListener('click', () => toggleBypass(selected));
  head.querySelector('[data-act="replace"]').addEventListener('click', () => openPicker(selected));
  head.querySelector('[data-act="remove"]').addEventListener('click', () => {
    state.slots[selected] = null;
    structureChanged();
  });
  const knobs = document.createElement('div');
  knobs.className = 'qc-knobs';
  for (const q of t.params) {
    knobs.appendChild(makeKnob(q, () => spec.params[q.id], (v) => setParam(spec, q.id, v), color));
  }
  panel.append(head, knobs);
}

function renderFoot() {
  const foot = root.querySelector('.qc-foot');
  foot.innerHTML = '';
  state.slots.forEach((spec, i) => {
    const fs = document.createElement('div');
    fs.className = 'qc-fs';
    const color = spec ? CATS[TYPES[spec.type].cat].color : '#555';
    fs.innerHTML = `<div class="qc-fs-screen"></div><button class="qc-fs-sw${spec && !spec.bypass ? ' lit' : ''}" ${spec ? '' : 'disabled'}></button>`;
    fs.style.setProperty('--c', color);
    fs.querySelector('.qc-fs-screen').textContent = spec ? TYPES[spec.type].short : '—';
    fs.querySelector('button').title = spec ? `${TYPES[spec.type].name}：开/关` : '空';
    fs.querySelector('button').addEventListener('click', () => { selected = i; toggleBypass(i); });
    foot.appendChild(fs);
  });
}

function renderTop() {
  root.querySelector('.qc-name').textContent = state.name;
  const power = root.querySelector('.qc-power');
  power.classList.toggle('lit', state.enabled);
  power.textContent = state.enabled ? '效果器 开' : '效果器 关';
  root.classList.toggle('bypassed', !state.enabled);
  const sel = root.querySelector('.qc-presets');
  sel.innerHTML = '';
  sel.add(new Option('选择预设…', ''));
  const g1 = document.createElement('optgroup');
  g1.label = '内置预设';
  BUILTIN.forEach((p, i) => g1.appendChild(new Option(p.name, `b:${i}`)));
  sel.appendChild(g1);
  if (store.user.length) {
    const g2 = document.createElement('optgroup');
    g2.label = '我的预设';
    store.user.forEach((p, i) => g2.appendChild(new Option(p.name, `u:${i}`)));
    sel.appendChild(g2);
  }
  root.querySelector('.qc-delete-preset').hidden = !store.user.some((p) => p.name === state.name);
}

function render() {
  if (!root) return;
  renderTop();
  renderGrid();
  renderPanel();
  renderFoot();
}

function loadPreset(p) {
  state.name = p.name;
  state.slots = clone(p.slots).map((b) => (b ? { ...b, params: { ...defaults(b.type), ...b.params } } : null));
  selected = state.slots.findIndex(Boolean);
  structureChanged();
}

function openPicker(slot) {
  const picker = root.querySelector('.qc-picker');
  const list = picker.querySelector('.qc-picker-list');
  list.innerHTML = '';
  for (const [catId, cat] of Object.entries(CATS)) {
    const types = Object.entries(TYPES).filter(([, t]) => t.cat === catId);
    if (!types.length) continue;
    const sec = document.createElement('div');
    sec.className = 'qc-picker-cat';
    sec.innerHTML = `<h5></h5><div class="qc-picker-tiles"></div>`;
    sec.querySelector('h5').textContent = cat.name;
    sec.querySelector('h5').style.color = cat.color;
    for (const [id, t] of types) {
      const tile = document.createElement('button');
      tile.className = 'qc-tile';
      tile.style.setProperty('--c', cat.color);
      tile.innerHTML = '<span class="qc-b-short"></span><span class="qc-b-name"></span>';
      tile.querySelector('.qc-b-short').textContent = t.short;
      tile.querySelector('.qc-b-name').textContent = t.name;
      tile.addEventListener('click', () => {
        state.slots[slot] = block(id);
        selected = slot;
        picker.hidden = true;
        structureChanged();
      });
      sec.querySelector('.qc-picker-tiles').appendChild(tile);
    }
    list.appendChild(sec);
  }
  picker.hidden = false;
}

export function mount(el) {
  root = el;
  root.classList.add('qc');
  root.innerHTML = `
    <div class="qc-top">
      <div class="qc-display">
        <span class="qc-bank">PRESET</span>
        <span class="qc-name"></span>
      </div>
      <select class="qc-presets" title="载入预设"></select>
      <button class="qc-btn" data-act="save">另存为预设</button>
      <button class="qc-btn qc-delete-preset" data-act="delete">删除预设</button>
      <span class="qc-spacer"></span>
      <div class="qc-out"></div>
      <button class="qc-btn qc-power"></button>
    </div>
    <div class="qc-grid">
      <span class="qc-io">IN</span>
      <div class="qc-grid-row"></div>
      <span class="qc-io">OUT</span>
    </div>
    <div class="qc-panel"></div>
    <div class="qc-foot"></div>
    <div class="qc-picker" hidden>
      <div class="qc-picker-box">
        <div class="qc-picker-head"><b>选择效果块</b><button class="qc-btn" data-act="close">关闭</button></div>
        <div class="qc-picker-list"></div>
      </div>
    </div>`;

  const outQ = { id: 'out', label: 'OUT', min: -24, max: 12, def: 0, unit: 'dB' };
  root.querySelector('.qc-out').appendChild(makeKnob(outQ, () => state.out, (v) => {
    state.out = v;
    for (const inst of instances) smooth(inst.ctx, inst.output.gain, dB(v));
    save();
  }, '#e0e0e0'));

  root.querySelector('.qc-power').addEventListener('click', () => {
    state.enabled = !state.enabled;
    structureChanged();
  });
  root.querySelector('.qc-presets').addEventListener('change', (e) => {
    const [kind, idx] = e.target.value.split(':');
    if (kind === 'b') loadPreset(BUILTIN[Number(idx)]);
    else if (kind === 'u') loadPreset(store.user[Number(idx)]);
  });
  root.querySelector('[data-act="save"]').addEventListener('click', () => {
    const name = prompt('预设名称', state.name)?.trim();
    if (!name) return;
    const entry = { name, slots: clone(state.slots) };
    const i = store.user.findIndex((p) => p.name === name);
    if (i >= 0) store.user[i] = entry;
    else store.user.push(entry);
    state.name = name;
    save();
    render();
  });
  root.querySelector('[data-act="delete"]').addEventListener('click', () => {
    const i = store.user.findIndex((p) => p.name === state.name);
    if (i < 0 || !confirm(`删除预设「${state.name}」？`)) return;
    store.user.splice(i, 1);
    save();
    render();
  });
  const picker = root.querySelector('.qc-picker');
  picker.addEventListener('click', (e) => { if (e.target === picker) picker.hidden = true; });
  root.querySelector('[data-act="close"]').addEventListener('click', () => { picker.hidden = true; });
  render();
}

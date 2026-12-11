// Module worker: downloads the HTDemucs ONNX model (cached in CacheStorage) and separates a
// stereo 44.1 kHz track into 6 stems with ONNX Runtime Web (WebGPU when available, else WASM).
import * as ort from 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.webgpu.min.mjs';
import { separate, SEGMENT, FRAMES } from './demucs-dsp.js';

const MODEL_URL = new URL('/models/htdemucs_6s.f16w.onnx', self.location.origin).href;
const CACHE_NAME = 'stems-model-v1';

let session = null;
let backend = '';

const post = (msg, transfer) => self.postMessage(msg, transfer || []);

async function fetchModel() {
  const cache = 'caches' in self ? await caches.open(CACHE_NAME) : null;
  const cached = cache && (await cache.match(MODEL_URL));
  if (cached) return new Uint8Array(await cached.arrayBuffer());

  post({ type: 'status', text: '首次使用，正在下载模型（约 72 MB）…' });
  const res = await fetch(MODEL_URL);
  if (!res.ok) throw new Error(`模型下载失败：HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const reader = res.body.getReader();
  const parts = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    received += value.length;
    if (total) post({ type: 'progress', phase: 'download', value: received / total });
  }
  const bytes = new Uint8Array(received);
  let pos = 0;
  for (const p of parts) { bytes.set(p, pos); pos += p.length; }
  if (cache) {
    await cache.put(MODEL_URL, new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } }));
  }
  return bytes;
}

async function makeRunner(sess) {
  return async (mix, mag) => {
    const out = await sess.run({
      mix: new ort.Tensor('float32', mix, [1, 2, SEGMENT]),
      mag: new ort.Tensor('float32', mag, [1, 4, 2048, FRAMES]),
    });
    const spec = out.spec.data;
    const wave = out.wave.data;
    for (const t of Object.values(out)) t.dispose?.();
    return { spec, wave };
  };
}

async function createSession(bytes, provider) {
  return ort.InferenceSession.create(bytes, {
    executionProviders: [provider],
    graphOptimizationLevel: 'all',
  });
}

async function init() {
  if (session) return;
  const bytes = await fetchModel();
  post({ type: 'status', text: '正在初始化模型…' });
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 4) : 1;
  if ('gpu' in navigator) {
    try {
      session = await createSession(bytes, 'webgpu');
      backend = 'WebGPU';
      return;
    } catch (e) {
      console.warn('WebGPU unavailable, falling back to WASM', e);
    }
  }
  session = await createSession(bytes, 'wasm');
  backend = 'WASM (CPU)';
}

function isValid(x) {
  for (let i = 0; i < x.length; i += 997) if (!Number.isFinite(x[i])) return false;
  return true;
}

self.onmessage = async ({ data }) => {
  if (data.type !== 'separate') return;
  try {
    await init();
    let run = await makeRunner(session);
    // Guard against a WebGPU backend that loads but produces garbage on this device.
    const firstRun = run;
    let checked = false;
    run = async (mix, mag) => {
      let out = await firstRun(mix, mag);
      if (!checked) {
        checked = true;
        if (backend === 'WebGPU' && (!isValid(out.spec) || !isValid(out.wave))) {
          post({ type: 'status', text: 'WebGPU 输出异常，改用 CPU…' });
          await session.release();
          session = await createSession(await fetchModel(), 'wasm');
          backend = 'WASM (CPU)';
          const cpuRun = await makeRunner(session);
          run = cpuRun;
          out = await cpuRun(mix, mag);
        }
      }
      return out;
    };
    post({ type: 'status', text: `正在分离音轨（${backend}）…` });
    const t0 = performance.now();
    const stems = await separate(data.left, data.right, (m, g) => run(m, g), (v) =>
      post({ type: 'progress', phase: 'separate', value: v }),
    );
    const transfer = Object.values(stems).flatMap(([l, r]) => [l.buffer, r.buffer]);
    post({ type: 'done', stems, backend, seconds: (performance.now() - t0) / 1000 }, transfer);
  } catch (e) {
    post({ type: 'error', text: String(e?.message || e) });
  }
};

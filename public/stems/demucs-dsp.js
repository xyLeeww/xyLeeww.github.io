// Signal processing around the exported HTDemucs core network.
// The ONNX model only contains the neural network; the STFT / iSTFT and the
// overlap-add chunking from demucs (htdemucs.py `_spec` / `_ispec`, apply.py) live here.

export const SAMPLE_RATE = 44100;
export const SOURCES = ['drums', 'bass', 'other', 'vocals', 'guitar', 'piano'];
export const SEGMENT = Math.floor((39 / 5) * SAMPLE_RATE); // 343980 samples (7.8 s)
const NFFT = 4096;
const HOP = 1024;
const BINS = NFFT / 2; // the Nyquist bin is dropped by demucs
export const FRAMES = Math.ceil(SEGMENT / HOP); // 336
const PAD = (HOP / 2) * 3; // 1536

const WINDOW = new Float64Array(NFFT);
for (let n = 0; n < NFFT; n++) WINDOW[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / NFFT);

const LOG2N = Math.log2(NFFT);
const BITREV = new Uint32Array(NFFT);
for (let i = 0; i < NFFT; i++) {
  let r = 0;
  for (let b = 0; b < LOG2N; b++) r |= ((i >> b) & 1) << (LOG2N - 1 - b);
  BITREV[i] = r;
}
const COS = new Float64Array(NFFT / 2);
const SIN = new Float64Array(NFFT / 2);
for (let i = 0; i < NFFT / 2; i++) {
  COS[i] = Math.cos((2 * Math.PI * i) / NFFT);
  SIN[i] = -Math.sin((2 * Math.PI * i) / NFFT);
}

// In-place forward complex FFT of size NFFT.
function fft(re, im) {
  for (let i = 0; i < NFFT; i++) {
    const j = BITREV[i];
    if (j > i) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let size = 2; size <= NFFT; size <<= 1) {
    const half = size >> 1;
    const step = NFFT / size;
    for (let start = 0; start < NFFT; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = COS[k * step], wi = SIN[k * step];
        const a = start + k, b = a + half;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
}

const reBuf = new Float64Array(NFFT);
const imBuf = new Float64Array(NFFT);

// Complex-as-channels spectrogram of one SEGMENT-long stereo chunk:
// Float32Array laid out as [1, 4, BINS, FRAMES] with channels (L.re, L.im, R.re, R.im).
export function spectrogram(channels) {
  const out = new Float32Array(4 * BINS * FRAMES);
  const L = SEGMENT;
  const scale = 1 / Math.sqrt(NFFT);
  channels.forEach((x, c) => {
    for (let t = 0; t < FRAMES; t++) {
      for (let n = 0; n < NFFT; n++) {
        // Frame t covers x[t*HOP - PAD + n], reflect-padded at both ends.
        let i = t * HOP - PAD + n;
        if (i < 0) i = -i;
        else if (i >= L) i = 2 * (L - 1) - i;
        reBuf[n] = x[i] * WINDOW[n];
        imBuf[n] = 0;
      }
      fft(reBuf, imBuf);
      const baseRe = (c * 2) * BINS * FRAMES + t;
      const baseIm = (c * 2 + 1) * BINS * FRAMES + t;
      for (let f = 0; f < BINS; f++) {
        out[baseRe + f * FRAMES] = reBuf[f] * scale;
        out[baseIm + f * FRAMES] = imBuf[f] * scale;
      }
    }
  });
  return out;
}

// Overlap-add normalisation for the iSTFT, including the two zero frames demucs pads on each side.
const ENVELOPE = (() => {
  const env = new Float64Array(SEGMENT);
  for (let t = -2; t < FRAMES + 2; t++) {
    for (let n = 0; n < NFFT; n++) {
      const pos = t * HOP - PAD + n;
      if (pos >= 0 && pos < SEGMENT) env[pos] += WINDOW[n] * WINDOW[n];
    }
  }
  return env;
})();

// Inverse of `spectrogram` for one (source, channel) slice of the model's spec output
// [1, S, 4, BINS, FRAMES]. Adds the result into `dst` (length SEGMENT).
export function addInverse(spec, source, channel, dst) {
  const acc = new Float64Array(SEGMENT);
  const baseRe = (source * 4 + channel * 2) * BINS * FRAMES;
  const baseIm = baseRe + BINS * FRAMES;
  const scale = Math.sqrt(NFFT) / NFFT;
  for (let t = 0; t < FRAMES; t++) {
    // ifft(X) = conj(fft(conj(X))) / N; the output is real so only the real part is needed.
    reBuf[0] = spec[baseRe + t]; imBuf[0] = -spec[baseIm + t];
    for (let f = 1; f < BINS; f++) {
      const r = spec[baseRe + f * FRAMES + t];
      const i = spec[baseIm + f * FRAMES + t];
      reBuf[f] = r; imBuf[f] = -i;
      reBuf[NFFT - f] = r; imBuf[NFFT - f] = i;
    }
    reBuf[BINS] = 0; imBuf[BINS] = 0;
    fft(reBuf, imBuf);
    for (let n = 0; n < NFFT; n++) {
      const pos = t * HOP - PAD + n;
      if (pos >= 0 && pos < SEGMENT) acc[pos] += reBuf[n] * scale * WINDOW[n];
    }
  }
  for (let i = 0; i < SEGMENT; i++) dst[i] += acc[i] / ENVELOPE[i];
}

// Triangular cross-fade weight used when overlap-adding chunks (demucs apply.py).
export const CHUNK_WEIGHT = (() => {
  const w = new Float32Array(SEGMENT);
  const half = Math.floor(SEGMENT / 2);
  for (let i = 0; i < half; i++) w[i] = (i + 1) / half;
  for (let i = half; i < SEGMENT; i++) w[i] = (SEGMENT - i) / half;
  return w;
})();

// Splits a track into overlapping chunks the same way demucs' TensorChunk.padded does.
export function planChunks(length, overlap = 0.25) {
  const stride = Math.floor((1 - overlap) * SEGMENT);
  const chunks = [];
  for (let offset = 0; offset < length; offset += stride) {
    const chunkLength = Math.min(SEGMENT, length - offset);
    const start = offset - Math.floor((SEGMENT - chunkLength) / 2);
    chunks.push({ offset, chunkLength, start });
  }
  return chunks;
}

export function readChunk(x, start) {
  const out = new Float32Array(SEGMENT);
  const from = Math.max(0, start);
  const to = Math.min(x.length, start + SEGMENT);
  if (to > from) out.set(x.subarray(from, to), from - start);
  return out;
}

// Mean / unbiased std of the mono mix, used to normalise the whole track before separation.
export function trackStats(left, right) {
  const n = left.length;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += (left[i] + right[i]) / 2;
  const mean = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const d = (left[i] + right[i]) / 2 - mean;
    sq += d * d;
  }
  return { mean, std: Math.sqrt(sq / Math.max(1, n - 1)) || 1 };
}

// Runs the full separation. `runModel(mix, mag)` must resolve to { spec, wave } Float32Arrays.
export async function separate(left, right, runModel, onProgress = () => {}) {
  const length = left.length;
  const { mean, std } = trackStats(left, right);
  const norm = [left, right].map((ch) => {
    const out = new Float32Array(length);
    for (let i = 0; i < length; i++) out[i] = (ch[i] - mean) / std;
    return out;
  });
  const stems = SOURCES.map(() => [new Float32Array(length), new Float32Array(length)]);
  const weightSum = new Float32Array(length);
  const chunks = planChunks(length);
  const tmp = new Float32Array(SEGMENT);

  for (let k = 0; k < chunks.length; k++) {
    const { offset, chunkLength, start } = chunks[k];
    const input = norm.map((ch) => readChunk(ch, start));
    const mix = new Float32Array(2 * SEGMENT);
    mix.set(input[0], 0);
    mix.set(input[1], SEGMENT);
    const mag = spectrogram(input);
    const { spec, wave } = await runModel(mix, mag);
    const skip = offset - start; // center_trim of the padded chunk
    for (let s = 0; s < SOURCES.length; s++) {
      for (let c = 0; c < 2; c++) {
        tmp.set(wave.subarray((s * 2 + c) * SEGMENT, (s * 2 + c + 1) * SEGMENT));
        addInverse(spec, s, c, tmp);
        const dst = stems[s][c];
        for (let i = 0; i < chunkLength; i++) dst[offset + i] += CHUNK_WEIGHT[i] * tmp[skip + i];
      }
    }
    for (let i = 0; i < chunkLength; i++) weightSum[offset + i] += CHUNK_WEIGHT[i];
    onProgress((k + 1) / chunks.length);
  }

  for (const pair of stems) {
    for (const ch of pair) {
      for (let i = 0; i < length; i++) ch[i] = (ch[i] / weightSum[i]) * std + mean;
    }
  }
  return Object.fromEntries(SOURCES.map((name, s) => [name, stems[s]]));
}

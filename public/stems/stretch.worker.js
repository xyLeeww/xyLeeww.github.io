// Time-stretch worker (WSOLA): changes tempo without changing pitch.
// Message: { id, channels: Float32Array[], rate } -> { id, channels } where the output is
// `1 / rate` times as long as the input (rate < 1 = slower).

const N = 2048; // frame length
const HS = N / 2; // synthesis hop (50% overlap of a periodic Hann window sums to 1)
const TOL = 512; // search tolerance in samples
const DEC = 4; // decimation factor for the coarse similarity search
const OVL = N - HS; // samples compared between candidate and natural continuation

const WINDOW = new Float32Array(N);
for (let n = 0; n < N; n++) WINDOW[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / N);

function stretch(channels, rate) {
  const len = channels[0].length;
  const outLen = Math.round(len / rate);
  if (Math.abs(rate - 1) < 1e-6 || len < N * 2) {
    return channels.map((c) => c.slice());
  }
  // Mono guide signal (full rate and decimated) used to pick the best-aligned frames.
  const mono = new Float32Array(len + N + TOL);
  for (const c of channels) for (let i = 0; i < len; i++) mono[i] += c[i] / channels.length;
  const decLen = Math.floor(mono.length / DEC);
  const dec = new Float32Array(decLen);
  for (let i = 0; i < decLen; i++) {
    let s = 0;
    for (let j = 0; j < DEC; j++) s += mono[i * DEC + j];
    dec[i] = s / DEC;
  }

  const out = channels.map(() => new Float32Array(outLen + N));
  const ha = HS * rate;
  const maxPos = len - N;
  let prev = 0;
  for (let k = 0; ; k++) {
    const ks = k * HS;
    if (ks >= outLen) break;
    let pos;
    if (k === 0) pos = 0;
    else {
      const nominal = Math.round(k * ha);
      const nat = prev + HS; // where the previous frame would naturally continue
      const lo = Math.max(0, nominal - TOL);
      const hi = Math.min(maxPos, nominal + TOL);
      if (hi <= lo) pos = Math.max(0, Math.min(maxPos, nominal));
      else {
        // Coarse search on the decimated signal (normalised cross-correlation).
        const natD = Math.floor(nat / DEC);
        const lenD = OVL / DEC;
        let best = -Infinity, bestD = Math.floor(nominal / DEC);
        for (let cD = Math.ceil(lo / DEC); cD <= Math.floor(hi / DEC); cD++) {
          let xy = 0, yy = 1e-9;
          for (let i = 0; i < lenD; i++) {
            const y = dec[cD + i];
            xy += dec[natD + i] * y;
            yy += y * y;
          }
          const score = xy / Math.sqrt(yy);
          if (score > best) { best = score; bestD = cD; }
        }
        // Fine search around the coarse optimum at full rate.
        best = -Infinity;
        pos = bestD * DEC;
        for (let c = Math.max(lo, bestD * DEC - DEC); c <= Math.min(hi, bestD * DEC + DEC); c++) {
          let xy = 0, yy = 1e-9;
          for (let i = 0; i < OVL; i += 2) {
            const y = mono[c + i];
            xy += mono[nat + i] * y;
            yy += y * y;
          }
          const score = xy / Math.sqrt(yy);
          if (score > best) { best = score; pos = c; }
        }
      }
    }
    for (let c = 0; c < channels.length; c++) {
      const src = channels[c], dst = out[c];
      for (let n = 0; n < N; n++) {
        const i = pos + n;
        if (i < len) dst[ks + n] += WINDOW[n] * src[i];
      }
    }
    prev = pos;
  }
  // The very first half-frame only has one window contributing; undo its fade-in.
  for (const dst of out) for (let n = 0; n < HS; n++) dst[n] = WINDOW[n] > 1e-3 ? dst[n] / WINDOW[n] : dst[n];
  return out.map((c) => c.subarray(0, outLen).slice());
}

self.onmessage = ({ data }) => {
  const channels = stretch(data.channels, data.rate);
  self.postMessage({ id: data.id, channels }, channels.map((c) => c.buffer));
};

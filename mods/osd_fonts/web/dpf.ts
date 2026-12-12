// The .dpf file the mod serves, and EW's compressed bitmap stream inside it. No DOM here: the
// bundle build, the CLI and the app share it.
//
// "DPF1", u16 version 1, u16 sheet count, then per sheet a 64-byte header {char name[32]; u16
// cell_w, cell_h, frame_w, frame_h, cols, rows; u32 data_off; 16 bytes pad} and the sheets'
// streams, each a whole number of 32-bit words. A sheet's stream ends where the next one starts
// (the last at the end of the file). Pixels are straight-alpha RGBA, which the engine premultiplies
// when it decompresses (DJI's own sheets hold e.g. 239,239,239,221).

export type Sheet = {
  name: string; cw: number; ch: number; cols: number; rows: number;
  w: number; h: number; rgba: Uint8Array;
};

/** GIF-style LZW, the encoding EwDecompress expects: 9..12-bit codes, LSB first over 32-bit
 *  little-endian words, CLEAR 0x100, END 0x101. Widths follow the *decoder's* table schedule: it
 *  adds its entry one code later than a naive encoder, which is what DJI's own streams do (this
 *  encoder reproduced them byte for byte). */
export function lzwEncode(src: Uint8Array): Uint8Array {
  const out: number[] = [];
  let bits = 0, nbits = 0;
  let width = 9, decFree = 0x102, prevEmitted = false;
  // open addressing over (code << 8 | byte) + 1; 0 marks a free slot
  const HASH = 1 << 14;
  const keys = new Int32Array(HASH), vals = new Uint16Array(HASH);
  let nxt = 0x102, cur = -1;

  // shifts truncate at 32 bits, so the accumulator is a plain number drained 32 bits at a time
  // (it never holds more than 44)
  const emit = (code: number) => {
    bits += code * 2 ** nbits;
    nbits += width;
    while (nbits >= 32) {
      out.push(bits % 2 ** 32 >>> 0);
      bits = Math.floor(bits / 2 ** 32);
      nbits -= 32;
    }
    if (prevEmitted && decFree < 4096) {
      decFree++;
      if (decFree === 1 << width && width < 12) width++;
    }
    prevEmitted = true;
  };
  const clear = () => {
    emit(0x100);
    keys.fill(0);
    nxt = 0x102;
    width = 9;
    decFree = 0x102;
    prevEmitted = false;
  };

  clear();
  for (let i = 0; i < src.length; i++) {
    const byte = src[i];
    if (cur < 0) { cur = byte; continue; }
    const key = ((cur << 8) | byte) + 1;
    let slot = Math.imul(key, 0x9e3779b1) >>> 18;
    let hit = -1;
    while (keys[slot]) {
      if (keys[slot] === key) { hit = vals[slot]; break; }
      slot = (slot + 1) & (HASH - 1);
    }
    if (hit >= 0) { cur = hit; continue; }
    emit(cur);
    if (nxt < 4096) { keys[slot] = key; vals[slot] = nxt++; } else clear();
    cur = byte;
  }
  if (cur >= 0) emit(cur);
  emit(0x101);
  if (nbits > 0) out.push(bits % 2 ** 32 >>> 0);   // pad out the last word
  const bytes = new Uint8Array(out.length * 4);
  const dv = new DataView(bytes.buffer);
  out.forEach((w, i) => dv.setUint32(i * 4, w, true));
  return bytes;
}

/** Decode a stream into exactly `expect` bytes; a damaged stream, or one that ends early, throws. */
export function lzwDecode(stream: Uint8Array, expect: number): Uint8Array {
  const dv = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
  const bits = Math.floor(stream.length / 4) * 32;
  const prefix = new Int32Array(4096), suffix = new Uint8Array(4096), len = new Uint32Array(4096);
  const first = new Uint8Array(4096);
  for (let i = 0; i < 256; i++) { prefix[i] = -1; suffix[i] = i; len[i] = 1; first[i] = i; }
  const out = new Uint8Array(expect);
  let pos = 0, at = 0, free = 0x102, width = 9, prev = -1;
  const write = (code: number) => {
    const n = len[code];
    for (let k = n - 1, c = code; k >= 0; k--, c = prefix[c]) out[at + k] = suffix[c];
    at += n;
  };
  while (at < expect) {
    if (pos + width > bits) break;
    let c = 0;
    for (let i = 0; i < width; i++, pos++) c |= ((dv.getUint32((pos >>> 5) * 4, true) >>> (pos & 31)) & 1) << i;
    if (c === 0x101) break;
    if (c === 0x100) { free = 0x102; width = 9; prev = -1; continue; }
    if (c > free || (c === free && prev < 0)) throw new Error(`bad code ${c} (free ${free})`);
    const kwk = c === free;                       // string(prev) + its own first byte
    const from = kwk ? prev : c;
    if (at + len[from] + (kwk ? 1 : 0) > expect) throw new Error(`stream runs past ${expect} bytes`);
    write(from);
    if (kwk) out[at++] = first[prev];
    if (prev >= 0 && free < 4096) {
      prefix[free] = prev;
      suffix[free] = first[from];
      len[free] = len[prev] + 1;
      first[free] = first[prev];
      free++;
      if (free === 1 << width && width < 12) width++;
    }
    prev = c;
  }
  if (at !== expect) throw new Error(`decoded ${at} of ${expect} bytes`);
  return out;
}

/** The .dpf bytes for these sheets, pixels as given (straight alpha, colour kept). */
export function buildDpf(sheets: readonly Sheet[]): Uint8Array {
  const head = new Uint8Array(8 + 64 * sheets.length);
  head.set([0x44, 0x50, 0x46, 0x31], 0);          // "DPF1"
  const hv = new DataView(head.buffer);
  hv.setUint16(4, 1, true);
  hv.setUint16(6, sheets.length, true);
  let off = head.length;
  const streams = sheets.map((s, i) => {
    if (s.rgba.length !== s.w * s.h * 4 || s.w !== s.cw * s.cols || s.h !== s.ch * s.rows) {
      throw new Error(`${s.name}: ${s.w}x${s.h} with ${s.rgba.length} bytes is not ${s.cols}x${s.rows} cells of ${s.cw}x${s.ch}`);
    }
    const h = 8 + 64 * i;
    head.set(new TextEncoder().encode(s.name).subarray(0, 31), h);
    hv.setUint16(h + 32, s.cw, true);
    hv.setUint16(h + 34, s.ch, true);
    hv.setUint16(h + 36, s.w, true);
    hv.setUint16(h + 38, s.h, true);
    hv.setUint16(h + 40, s.cols, true);
    hv.setUint16(h + 42, s.rows, true);
    hv.setUint32(h + 44, off, true);
    const stream = lzwEncode(s.rgba);
    off += stream.length;
    return stream;
  });
  const out = new Uint8Array(off);
  out.set(head, 0);
  let at = head.length;
  for (const s of streams) { out.set(s, at); at += s.length; }
  return out;
}

/** Parse a .dpf into its sheets, pixels decoded; `only` decodes just the sheet of that name. */
export function readSheets(d: Uint8Array, only?: string): Sheet[] {
  if (d.length < 8 || new TextDecoder().decode(d.subarray(0, 4)) !== "DPF1") throw new Error("not a .dpf");
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const count = dv.getUint16(6, true);
  if (d.length < 8 + 64 * count) throw new Error(".dpf: headers cut short");
  const out: Sheet[] = [];
  for (let i = 0; i < count; i++) {
    const h = 8 + 64 * i;
    const name = new TextDecoder().decode(d.subarray(h, h + 32)).replace(/\0.*$/s, "");
    if (only && name !== only) continue;
    const cw = dv.getUint16(h + 32, true), ch = dv.getUint16(h + 34, true);
    const w = dv.getUint16(h + 36, true), hh = dv.getUint16(h + 38, true);
    const cols = dv.getUint16(h + 40, true), rows = dv.getUint16(h + 42, true);
    const off = dv.getUint32(h + 44, true);
    const end = i + 1 < count ? dv.getUint32(8 + 64 * (i + 1) + 44, true) : d.length;
    if (off < 8 + 64 * count || end > d.length || end <= off) throw new Error(`${name}: stream outside the file`);
    out.push({ name, cw, ch, cols, rows, w, h: hh, rgba: lzwDecode(d.subarray(off, end), w * hh * 4) });
  }
  return out;
}

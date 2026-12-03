// A minimal PNG reader and writer for the font tools, on Node's zlib: 8-bit greyscale, grey+alpha,
// RGB and RGBA, non-interlaced, all five row filters. Enough for font pictures; not a general decoder.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
import { crc32, deflateSync, inflateSync } from "node:zlib";
import type { Rgba } from "../web/convert.ts";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };

const paeth = (a: number, b: number, c: number) => {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/** Decode a PNG to straight-alpha RGBA. */
export function decodePng(png: Uint8Array): Rgba {
  const buf = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) throw new Error("not a PNG file");
  let pos = 8, width = 0, height = 0, ctype = -1, sawHeader = false;
  const idat: Buffer[] = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos), type = buf.toString("latin1", pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    if (body.length !== len) throw new Error(`PNG chunk ${type} is cut short`);
    pos += 12 + len;
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      const depth = body[8];
      ctype = body[9];
      if (depth !== 8) throw new Error(`PNG bit depth ${depth} is not supported (only 8)`);
      if (!(ctype in CHANNELS)) throw new Error(`PNG colour type ${ctype} is not supported (palette? save as RGBA)`);
      if (body[12] !== 0) throw new Error("interlaced PNGs are not supported");
      sawHeader = true;
    } else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") break;
  }
  if (!sawHeader || !idat.length) throw new Error("PNG has no IHDR or no IDAT");
  const ch = CHANNELS[ctype], stride = width * ch;
  const raw = inflateSync(Buffer.concat(idat));
  if (raw.length < (stride + 1) * height) throw new Error("PNG image data is cut short");

  const out = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride), cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const off = y * (stride + 1), filter = raw[off];
    for (let i = 0; i < stride; i++) {
      const x = raw[off + 1 + i], a = i >= ch ? cur[i - ch] : 0, b = prev[i], c = i >= ch ? prev[i - ch] : 0;
      let v: number;
      switch (filter) {
        case 0: v = x; break;
        case 1: v = x + a; break;
        case 2: v = x + b; break;
        case 3: v = x + ((a + b) >> 1); break;
        case 4: v = x + paeth(a, b, c); break;
        default: throw new Error(`PNG row ${y} has unknown filter ${filter}`);
      }
      cur[i] = v & 255;
    }
    for (let x = 0; x < width; x++) {
      const s = x * ch, d = (y * width + x) * 4;
      if (ch === 1 || ch === 2) {
        out[d] = out[d + 1] = out[d + 2] = cur[s];
        out[d + 3] = ch === 2 ? cur[s + 1] : 255;
      } else {
        out[d] = cur[s];
        out[d + 1] = cur[s + 1];
        out[d + 2] = cur[s + 2];
        out[d + 3] = ch === 4 ? cur[s + 3] : 255;
      }
    }
    [prev, cur] = [cur, prev];
  }
  return { width, height, data: out };
}

function chunk(type: string, body: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, "latin1");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, tail]);
}

/**
 * Encode RGBA (or RGB with `channels` 3) as a PNG. `filters` picks each row's filter (default 0);
 * tests use it to produce every filter type.
 */
export function encodePng(img: Rgba, channels: 3 | 4 = 4, filters?: (y: number) => number): Buffer {
  const { width, height, data } = img;
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const cur = new Uint8Array(stride);
    for (let x = 0; x < width; x++) for (let c = 0; c < channels; c++) cur[x * channels + c] = data[(y * width + x) * 4 + c];
    const f = filters ? filters(y) : 0, off = y * (stride + 1);
    raw[off] = f;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0, b = prev[i], c = i >= channels ? prev[i - channels] : 0;
      const p = f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : f === 4 ? paeth(a, b, c) : 0;
      raw[off + 1 + i] = (cur[i] - p) & 255;
    }
    prev = cur;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = channels === 4 ? 6 : 2;
  return Buffer.concat([SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array(0))]);
}

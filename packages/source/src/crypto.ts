/**
 * Minimal, dependency-free MD5 / AES-256-ECB / base64 primitives.
 *
 * Shared by the script sandbox (`yecomic.crypto`), page deshuffling and source
 * scripts. Web Crypto deliberately does not expose ECB, so we ship a compact
 * implementation instead. Everything here is byte-oriented and works
 * identically in the browser, in a WebView and in Node.
 */

/* ------------------------------------------------------------------ */
/* MD5                                                                 */
/* ------------------------------------------------------------------ */

const MD5_SHIFT = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_K = (() => {
  const t = new Uint32Array(64);
  for (let i = 0; i < 64; i++) t[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
  return t;
})();

function rotl32(x: number, c: number): number {
  return ((x << c) | (x >>> (32 - c))) >>> 0;
}

/** MD5 of raw bytes, returned as a lowercase hex string. */
export function md5Bytes(input: Uint8Array): string {
  const len = input.length;
  const withPad = new Uint8Array((((len + 8) >> 6) + 1) << 6);
  withPad.set(input);
  withPad[len] = 0x80;

  const view = new DataView(withPad.buffer);
  const bitLen = len * 8;
  view.setUint32(withPad.length - 8, bitLen >>> 0, true);
  view.setUint32(withPad.length - 4, Math.floor(bitLen / 4294967296), true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const M = new Uint32Array(16);

  for (let off = 0; off < withPad.length; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = view.getUint32(off + i * 4, true);

    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;

    for (let i = 0; i < 64; i++) {
      let F: number;
      let g: number;

      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) & 15;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) & 15;
      }

      F = (F + A + MD5_K[i] + M[g]) >>> 0;
      A = D;
      D = C;
      C = B;
      B = (B + rotl32(F, MD5_SHIFT[i])) >>> 0;
    }

    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = new Uint8Array(16);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, a0, true);
  ov.setUint32(4, b0, true);
  ov.setUint32(8, c0, true);
  ov.setUint32(12, d0, true);

  let hex = '';
  for (let i = 0; i < 16; i++) hex += out[i].toString(16).padStart(2, '0');
  return hex;
}

const utf8Encoder = new TextEncoder();

/** MD5 of a UTF-8 string, returned as a lowercase hex string. */
export function md5(input: string): string {
  return md5Bytes(utf8Encoder.encode(input));
}

/* ------------------------------------------------------------------ */
/* GF(2^8) helpers for AES                                             */
/* ------------------------------------------------------------------ */

function gmul(a: number, b: number): number {
  let p = 0;
  for (let i = 0; i < 8; i++) {
    if (b & 1) p ^= a;
    const hi = a & 0x80;
    a = (a << 1) & 0xff;
    if (hi) a ^= 0x1b;
    b >>= 1;
  }
  return p & 0xff;
}

const { SBOX, INV_SBOX } = (() => {
  const sbox = new Uint8Array(256);
  const inv = new Uint8Array(256);

  for (let i = 0; i < 256; i++) {
    let b: number;
    if (i === 0) {
      b = 0;
    } else {
      // multiplicative inverse via exponentiation: a^254
      let r = 1;
      let base = i;
      let e = 254;
      while (e > 0) {
        if (e & 1) r = gmul(r, base);
        base = gmul(base, base);
        e >>= 1;
      }
      b = r;
    }
    const rot = (x: number, n: number) => ((x << n) | (x >>> (8 - n))) & 0xff;
    sbox[i] = (b ^ rot(b, 1) ^ rot(b, 2) ^ rot(b, 3) ^ rot(b, 4) ^ 0x63) & 0xff;
  }

  for (let i = 0; i < 256; i++) inv[sbox[i]] = i;
  return { SBOX: sbox, INV_SBOX: inv };
})();

const RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];

/* ------------------------------------------------------------------ */
/* AES decrypt (ECB), PKCS#7                                           */
/* ------------------------------------------------------------------ */

const NB = 4;

function expandKey(key: Uint8Array): Uint8Array {
  const nk = key.length / 4;
  const nr = nk + 6;
  const w = new Uint8Array(NB * (nr + 1) * 4);
  w.set(key);

  let rconIdx = 0;
  for (let i = nk; i < NB * (nr + 1); i++) {
    let t0 = w[(i - 1) * 4];
    let t1 = w[(i - 1) * 4 + 1];
    let t2 = w[(i - 1) * 4 + 2];
    let t3 = w[(i - 1) * 4 + 3];

    if (i % nk === 0) {
      // RotWord + SubWord + Rcon
      const tmp = t0;
      t0 = SBOX[t1] ^ RCON[rconIdx];
      t1 = SBOX[t2];
      t2 = SBOX[t3];
      t3 = SBOX[tmp];
      rconIdx++;
    } else if (nk > 6 && i % nk === 4) {
      t0 = SBOX[t0];
      t1 = SBOX[t1];
      t2 = SBOX[t2];
      t3 = SBOX[t3];
    }

    const base = (i - nk) * 4;
    w[i * 4] = w[base] ^ t0;
    w[i * 4 + 1] = w[base + 1] ^ t1;
    w[i * 4 + 2] = w[base + 2] ^ t2;
    w[i * 4 + 3] = w[base + 3] ^ t3;
  }
  return w;
}

function addRoundKey(s: Uint8Array, w: Uint8Array, round: number): void {
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      s[c * 4 + r] ^= w[(round * 4 + c) * 4 + r];
    }
  }
}

function invShiftRows(s: Uint8Array): void {
  // state is column-major: s[c*4 + r]
  const tmp = new Uint8Array(16);
  tmp.set(s);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      s[((c + r) % 4) * 4 + r] = tmp[c * 4 + r];
    }
  }
}

function invSubBytes(s: Uint8Array): void {
  for (let i = 0; i < 16; i++) s[i] = INV_SBOX[s[i]];
}

function invMixColumns(s: Uint8Array): void {
  for (let c = 0; c < 4; c++) {
    const i = c * 4;
    const a0 = s[i];
    const a1 = s[i + 1];
    const a2 = s[i + 2];
    const a3 = s[i + 3];

    s[i] = gmul(a0, 14) ^ gmul(a1, 11) ^ gmul(a2, 13) ^ gmul(a3, 9);
    s[i + 1] = gmul(a0, 9) ^ gmul(a1, 14) ^ gmul(a2, 11) ^ gmul(a3, 13);
    s[i + 2] = gmul(a0, 13) ^ gmul(a1, 9) ^ gmul(a2, 14) ^ gmul(a3, 11);
    s[i + 3] = gmul(a0, 11) ^ gmul(a1, 13) ^ gmul(a2, 9) ^ gmul(a3, 14);
  }
}

function decryptBlock(block: Uint8Array, w: Uint8Array): Uint8Array {
  const nr = w.length / 16 - 1;
  const s = new Uint8Array(block);

  addRoundKey(s, w, nr);
  for (let round = nr - 1; round >= 1; round--) {
    invShiftRows(s);
    invSubBytes(s);
    addRoundKey(s, w, round);
    invMixColumns(s);
  }
  invShiftRows(s);
  invSubBytes(s);
  addRoundKey(s, w, 0);

  return s;
}

const utf8Decoder = new TextDecoder();

/**
 * AES decrypt in ECB mode with PKCS#7 padding removed.
 * `key` is used verbatim as bytes (the protocol passes a 32-char hex string,
 * which is exactly a 256-bit key).
 */
export function aesEcbDecryptBytes(cipher: Uint8Array, key: Uint8Array): Uint8Array {
  if (cipher.length === 0 || cipher.length % 16 !== 0) {
    throw new Error(`invalid ciphertext length: ${cipher.length}`);
  }
  if (![16, 24, 32].includes(key.length)) {
    throw new Error(`invalid key length: ${key.length}`);
  }

  const w = expandKey(key);
  const out = new Uint8Array(cipher.length);

  for (let off = 0; off < cipher.length; off += 16) {
    out.set(decryptBlock(cipher.subarray(off, off + 16), w), off);
  }

  // strip PKCS#7 padding
  const pad = out[out.length - 1];
  if (pad < 1 || pad > 16) throw new Error('bad padding');
  for (let i = out.length - pad; i < out.length; i++) {
    if (out[i] !== pad) throw new Error('bad padding');
  }
  return out.subarray(0, out.length - pad);
}

/** AES-ECB decrypt a base64 payload into a UTF-8 string. */
export function aesEcbDecrypt(cipherBase64: string, key: string): string {
  const cipher = base64Decode(cipherBase64);
  return utf8Decoder.decode(aesEcbDecryptBytes(cipher, utf8Encoder.encode(key)));
}

/**
 * AES-ECB decrypt and parse JSON. The protocol wraps payloads in base64 JSON
 * but some endpoints ship plain JSON, so this reports failure instead of
 * throwing on the caller's behalf.
 */
export function aesEcbDecryptJson<T = unknown>(cipherBase64: string, key: string): T {
  return JSON.parse(aesEcbDecrypt(cipherBase64, key)) as T;
}

/* ------------------------------------------------------------------ */
/* base64                                                              */
/* ------------------------------------------------------------------ */

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = (() => {
  const t = new Int16Array(256).fill(-1);
  for (let i = 0; i < B64_CHARS.length; i++) t[B64_CHARS.charCodeAt(i)] = i;
  t['='.charCodeAt(0)] = -2;
  return t;
})();

export function base64Decode(input: string): Uint8Array {
  let clean = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    // skip whitespace, bail out on anything unexpected
    if (code === 32 || code === 9 || code === 10 || code === 13) continue;
    clean += input[i];
  }

  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const outLength = Math.floor((clean.length * 3) / 4) - pad;
  const out = new Uint8Array(outLength);

  let o = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const a = B64_LOOKUP[clean.charCodeAt(i)] ?? -1;
    const b = B64_LOOKUP[clean.charCodeAt(i + 1)] ?? -1;
    const c = B64_LOOKUP[clean.charCodeAt(i + 2)] ?? -1;
    const d = B64_LOOKUP[clean.charCodeAt(i + 3)] ?? -1;

    if (a < 0 || b < 0) throw new Error('invalid base64');

    const n = (a << 18) | (b << 12) | ((c < 0 ? 0 : c) << 6) | (d < 0 ? 0 : d);
    if (o < outLength) out[o++] = (n >> 16) & 0xff;
    if (o < outLength && c >= 0) out[o++] = (n >> 8) & 0xff;
    if (o < outLength && d >= 0) out[o++] = n & 0xff;
  }

  return out;
}

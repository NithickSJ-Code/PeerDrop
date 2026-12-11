/**
 * Incremental SHA-256 Hasher (FIPS 180-4)
 *
 * Allows computing SHA-256 digests chunk-by-chunk as files are sliced or received,
 * using O(1) memory regardless of file size.
 * Also provides a Web Crypto API helper for single-buffer hashing when practical.
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

export class IncrementalSha256 {
  constructor() {
    this.state = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
    ]);
    this.buffer = new Uint8Array(64);
    this.bufferLen = 0;
    this.totalBytes = 0;
    this.w = new Uint32Array(64);
  }

  /**
   * Feeds an ArrayBuffer or Uint8Array chunk into the hash state.
   */
  update(chunk) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    this.totalBytes += bytes.length;
    let offset = 0;

    if (this.bufferLen > 0) {
      const needed = 64 - this.bufferLen;
      if (bytes.length < needed) {
        this.buffer.set(bytes, this.bufferLen);
        this.bufferLen += bytes.length;
        return;
      }
      this.buffer.set(bytes.subarray(0, needed), this.bufferLen);
      this._compress(this.buffer, 0);
      this.bufferLen = 0;
      offset = needed;
    }

    while (offset + 64 <= bytes.length) {
      this._compress(bytes, offset);
      offset += 64;
    }

    if (offset < bytes.length) {
      const remaining = bytes.subarray(offset);
      this.buffer.set(remaining, 0);
      this.bufferLen = remaining.length;
    }
  }

  _compress(block, offset) {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] =
        ((block[j] << 24) |
          (block[j + 1] << 16) |
          (block[j + 2] << 8) |
          block[j + 3]) >>> 0;
    }

    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = this.state;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.state[0] = (this.state[0] + a) >>> 0;
    this.state[1] = (this.state[1] + b) >>> 0;
    this.state[2] = (this.state[2] + c) >>> 0;
    this.state[3] = (this.state[3] + d) >>> 0;
    this.state[4] = (this.state[4] + e) >>> 0;
    this.state[5] = (this.state[5] + f) >>> 0;
    this.state[6] = (this.state[6] + g) >>> 0;
    this.state[7] = (this.state[7] + h) >>> 0;
  }

  /**
   * Finalizes the hash and returns lowercase hex string.
   */
  digestHex() {
    const bitLen = this.totalBytes * 8;
    const padLen = (this.bufferLen < 56 ? 56 : 120) - this.bufferLen;
    const padding = new Uint8Array(padLen + 8);
    padding[0] = 0x80;

    // 64-bit big-endian bit length
    const highBits = Math.floor(bitLen / 0x100000000);
    const lowBits = bitLen >>> 0;
    const lenOffset = padLen;
    padding[lenOffset] = (highBits >>> 24) & 0xff;
    padding[lenOffset + 1] = (highBits >>> 16) & 0xff;
    padding[lenOffset + 2] = (highBits >>> 8) & 0xff;
    padding[lenOffset + 3] = highBits & 0xff;
    padding[lenOffset + 4] = (lowBits >>> 24) & 0xff;
    padding[lenOffset + 5] = (lowBits >>> 16) & 0xff;
    padding[lenOffset + 6] = (lowBits >>> 8) & 0xff;
    padding[lenOffset + 7] = lowBits & 0xff;

    this.update(padding);

    let hex = '';
    for (let i = 0; i < 8; i++) {
      hex += this.state[i].toString(16).padStart(8, '0');
    }
    return hex;
  }
}

/**
 * Computes SHA-256 via native Web Crypto API when buffer is already in memory.
 */
export async function webCryptoSha256Hex(arrayBuffer) {
  if (!globalThis.crypto || !globalThis.crypto.subtle) {
    const hasher = new IncrementalSha256();
    hasher.update(arrayBuffer);
    return hasher.digestHex();
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256', arrayBuffer);
  const bytes = new Uint8Array(digest);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

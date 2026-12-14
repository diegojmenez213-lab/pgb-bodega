// api/pwa-icon.mjs
import zlib from "node:zlib";

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function generarPngNexus(size) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + size * 3;
  const raw = Buffer.alloc(stride * size);
  const dx = 0.34;
  const dy = 0.50;
  const diagLen = Math.hypot(dx, dy);

  for (let y = 0; y < size; y++) {
    const row = y * stride;
    raw[row] = 0;
    const ny = y / size;

    for (let x = 0; x < size; x++) {
      const nx = x / size;
      const t = Math.min(1, Math.max(0, nx * 0.55 + ny * 0.45));
      const sheen = Math.exp(-Math.pow((nx + ny - 0.85) * 4.5, 2)) * 22;

      let r = Math.min(255, Math.round(13 + 29 * t + sheen * 0.7));
      let g = Math.min(255, Math.round(30 + 60 * t + sheen * 0.85));
      let b = Math.min(255, Math.round(54 + 94 * t + sheen));

      const inLeft = nx >= 0.28 && nx <= 0.375 && ny >= 0.25 && ny <= 0.75;
      const inRight = nx >= 0.625 && nx <= 0.72 && ny >= 0.25 && ny <= 0.75;
      const dist = Math.abs((ny - 0.25) * dx - (nx - 0.33) * dy) / diagLen;
      const inDiag = ny >= 0.25 && ny <= 0.75 && nx >= 0.28 && nx <= 0.72 && dist <= 0.048;

      if (inLeft || inRight || inDiag) {
        r = 255;
        g = 255;
        b = 255;
      }

      const idx = row + 1 + x * 3;
      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
    }
  }

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", zlib.deflateSync(raw, { level: 6 })),
    makeChunk("IEND", Buffer.alloc(0))
  ]);
}

const cache = new Map();

export default function handler(req, res) {
  let rawSize = 192;
  try {
    const url = new URL(req.url, "http://localhost");
    rawSize = parseInt(url.searchParams.get("size") || "192", 10);
  } catch {}

  const size = rawSize === 512 ? 512 : 192;
  if (!cache.has(size)) {
    cache.set(size, generarPngNexus(size));
  }

  res.statusCode = 200;
  res.setHeader("Content-Type", "image/png");
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  res.end(cache.get(size));
}

import zlib from 'node:zlib';

/**
 * Imagen PNG de ejemplo generada en memoria, usada solo por el simulador
 * (modo sandbox) para demostrar la recepción de adjuntos sin conectarse a Meta.
 */
let cached: Buffer | null = null;

export function samplePng(): Buffer {
  if (cached) return cached;
  const W = 160;
  const H = 100;
  const raw = Buffer.alloc((W * 3 + 1) * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const t = x / W;
      const u = y / H;
      let px = [Math.round(150 + 90 * t), Math.round(48 + 150 * u * t), Math.round(94 + 120 * u)];
      const cx = x - W / 2;
      const cy = y - H / 2 + 5;
      const smile = Math.abs(Math.hypot(cx / 1.6, cy) - 28) < 3 && cy > 0;
      const eyes = Math.hypot(x - W / 2 + 22, y - H / 2 + 12) < 5 || Math.hypot(x - W / 2 - 22, y - H / 2 + 12) < 5;
      if (smile || eyes) px = [253, 244, 248];
      raw.set(px, y * (W * 3 + 1) + 1 + x * 3);
    }
  }
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = table[(c ^ b) & 255]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; // profundidad de bits
  ihdr[9] = 2; // RGB
  cached = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return cached;
}

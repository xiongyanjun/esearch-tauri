// 生成一个 1024x1024 的占位图标 assets/icon.png（无第三方依赖）。
// 之后运行 `npm run tauri icon assets/icon.png` 由 Tauri 生成各尺寸/ico/icns。
import { deflateSync } from "node:zlib";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SIZE = 1024;
const __dirname = dirname(fileURLToPath(import.meta.url));
const out = resolve(__dirname, "../assets/icon.png");
mkdirSync(dirname(out), { recursive: true });

// 构建 RGBA 像素：蓝色圆角底 + 中央白色 "e" 简化为圆点
const px = Buffer.alloc(SIZE * SIZE * 4);
function set(x, y, r, g, b, a = 255) {
  const i = (y * SIZE + x) * 4;
  px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = a;
}
const cx = SIZE / 2, cy = SIZE / 2;
const radius = SIZE * 0.46;
const dotR = SIZE * 0.16;
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    const dx = x - cx, dy = y - cy;
    const inside = Math.hypot(dx, dy) <= radius;
    if (!inside) { set(x, y, 0, 0, 0, 0); continue; }
    // 蓝色渐变
    const t = (x + y) / (2 * SIZE);
    const r = Math.round(43 + 30 * t);
    const g = Math.round(108 + 20 * t);
    const b = Math.round(255);
    // 中央白点
    if (Math.hypot(dx, dy) <= dotR) set(x, y, 255, 255, 255, 255);
    else set(x, y, r, g, b, 255);
  }
}

// PNG 编码
function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const t = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
}
const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
// 每行前加 filter byte 0
const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
for (let y = 0; y < SIZE; y++) {
  raw[y * (SIZE * 4 + 1)] = 0;
  px.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
}
const idat = deflateSync(raw, { level: 9 });
const png = Buffer.concat([
  sig,
  chunk("IHDR", ihdr),
  chunk("IDAT", idat),
  chunk("IEND", Buffer.alloc(0)),
]);
writeFileSync(out, png);
console.log(`wrote ${out} (${png.length} bytes)`);

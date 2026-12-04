// 生成扩展图标（extension/icons/icon{16,32,48,128}.png）。
// 运行：node tests/helpers/build-icons.cjs
// 不依赖第三方库：用带符号距离函数在 4 倍分辨率上绘制，再按面积平均缩小，最后手工编码 PNG。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const OUT = path.join(__dirname, '..', '..', 'extension', 'icons');
const SCALE = 4;

const clamp = (value, min = 0, max = 1) => Math.min(max, Math.max(min, value));
// 以像素为单位的抗锯齿：距离为负表示在形状内部
const coverage = (distance, px) => clamp(0.5 - distance / px);
const roundRect = (x, y, cx, cy, hw, hh, r) => {
  const dx = Math.abs(x - cx) - (hw - r);
  const dy = Math.abs(y - cy) - (hh - r);
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
};
const triangle = (x, y, [a, b, c]) => {
  // 三条边的有向距离取最小值：凸多边形是各半平面的交集，本图的顶点顺序下内部为正
  const edge = (p, q) => {
    const ex = q[0] - p[0];
    const ey = q[1] - p[1];
    return (ey * (x - p[0]) - ex * (y - p[1])) / Math.hypot(ex, ey);
  };
  return Math.min(edge(a, b), edge(b, c), edge(c, a));
};

function render(size) {
  const S = size * SCALE;
  const px = 1 / S;
  // 全程按预乘 alpha 累加（source-over）
  const out = new Float32Array(S * S * 4);
  for (let j = 0; j < S; j++) {
    for (let i = 0; i < S; i++) {
      const x = (i + 0.5) / S;
      const y = (j + 0.5) / S;
      const layer = (color, alpha) => {
        const target = (j * S + i) * 4;
        const a = clamp(alpha);
        for (let c = 0; c < 3; c++) out[target + c] = color[c] * a + out[target + c] * (1 - a);
        out[target + 3] = a + out[target + 3] * (1 - a);
      };
      // 蓝色圆角底，自上而下由天蓝到深蓝
      layer([0, (183 - 37 * y) / 255, (240 - 26 * y) / 255], coverage(roundRect(x, y, 0.5, 0.5, 0.47, 0.47, 0.21), px));
      // 白色对话气泡，左下带尾巴；上缘藏在气泡的圆角矩形内，衔接处不留缝
      const tail = Math.max(-triangle(x, y, [[0.37, 0.66], [0.31, 0.8], [0.5, 0.665]]), 0.66 - y);
      layer([1, 1, 1], coverage(Math.min(roundRect(x, y, 0.5, 0.455, 0.3, 0.225, 0.15), tail), px));
      // 气泡里的两条粉色文字线
      layer([251 / 255, 114 / 255, 153 / 255], coverage(roundRect(x, y, 0.5, 0.395, 0.145, 0.034, 0.034), px));
      layer([251 / 255, 114 / 255, 153 / 255], coverage(roundRect(x, y, 0.445, 0.525, 0.09, 0.034, 0.034), px));
    }
  }
  // 按面积平均缩小；预乘值相加后再还原为直通 alpha
  const result = Buffer.alloc(size * size * 4);
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const sum = [0, 0, 0, 0];
      for (let dj = 0; dj < SCALE; dj++) {
        for (let di = 0; di < SCALE; di++) {
          const source = ((j * SCALE + dj) * S + (i * SCALE + di)) * 4;
          for (let c = 0; c < 4; c++) sum[c] += out[source + c];
        }
      }
      const target = (j * size + i) * 4;
      for (let c = 0; c < 3; c++) result[target + c] = sum[3] ? Math.round((sum[c] / sum[3]) * 255) : 0;
      result[target + 3] = Math.round((sum[3] / (SCALE * SCALE)) * 255);
    }
  }
  return result;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buffer) => {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

function encodePng(width, height, rgba) {
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // 位深
  header[9] = 6; // RGBA
  const stride = width * 4;
  const rows = Buffer.alloc((stride + 1) * height);
  for (let j = 0; j < height; j++) rgba.copy(rows, j * (stride + 1) + 1, j * stride, (j + 1) * stride);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

module.exports = { render, encodePng };

if (require.main === module) {
  fs.mkdirSync(OUT, { recursive: true });
  for (const size of [16, 32, 48, 128]) {
    const file = path.join(OUT, `icon${size}.png`);
    fs.writeFileSync(file, encodePng(size, size, render(size)));
    console.log(`${path.relative(process.cwd(), file)}  ${fs.statSync(file).size} bytes`);
  }
}

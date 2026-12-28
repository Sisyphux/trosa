'use strict';

/**
 * Windows 任务栏角标图。
 *
 * Electron 的 nativeImage 不解码 SVG data URL，必须给真正的位图。
 * 这里不依赖画布/字体，直接用 3×5 点阵数字画一张 32×32 的 PNG。
 */

const zlib = require('node:zlib');

const GLYPHS = {
  '0': ['111', '101', '101', '101', '111'],
  '1': ['010', '110', '010', '010', '111'],
  '2': ['111', '001', '111', '100', '111'],
  '3': ['111', '001', '111', '001', '111'],
  '4': ['101', '101', '111', '001', '001'],
  '5': ['111', '100', '111', '001', '111'],
  '6': ['111', '100', '111', '101', '111'],
  '7': ['111', '001', '001', '010', '010'],
  '8': ['111', '101', '111', '101', '111'],
  '9': ['111', '101', '111', '001', '111'],
  '+': ['000', '010', '111', '010', '000'],
};

const SIZE = 32;
const BADGE = [164, 68, 58, 255];
const INK = [255, 253, 247, 255];

function badgeLabel(count) {
  const value = Math.max(0, Math.floor(Number(count) || 0));
  return value > 99 ? '99+' : String(value);
}

let crcTable = null;
function crc32(buffer) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) crc = crcTable[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const name = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])), 0);
  return Buffer.concat([length, name, data, crc]);
}

function setPixel(pixels, x, y, color) {
  if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return;
  const offset = (y * SIZE + x) * 4;
  pixels[offset] = color[0];
  pixels[offset + 1] = color[1];
  pixels[offset + 2] = color[2];
  pixels[offset + 3] = color[3];
}

function badgeOverlayPng(count) {
  const pixels = Buffer.alloc(SIZE * SIZE * 4);
  const center = 15.5;
  const radius = 15;
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      const dx = x + 0.5 - center;
      const dy = y + 0.5 - center;
      if (dx * dx + dy * dy <= radius * radius) setPixel(pixels, x, y, BADGE);
    }
  }
  const label = badgeLabel(count);
  const scale = label.length >= 3 ? 3 : 4;
  const gap = label.length >= 3 ? 1 : scale;
  const glyphWidth = 3 * scale;
  const totalWidth = label.length * glyphWidth + (label.length - 1) * gap;
  const totalHeight = 5 * scale;
  const startX = Math.floor((SIZE - totalWidth) / 2);
  const startY = Math.floor((SIZE - totalHeight) / 2);
  for (let index = 0; index < label.length; index += 1) {
    const glyph = GLYPHS[label[index]] || GLYPHS['+'];
    const left = startX + index * (glyphWidth + gap);
    for (let row = 0; row < 5; row += 1) {
      for (let col = 0; col < 3; col += 1) {
        if (glyph[row][col] !== '1') continue;
        for (let sy = 0; sy < scale; sy += 1) {
          for (let sx = 0; sx < scale; sx += 1) {
            setPixel(pixels, left + col * scale + sx, startY + row * scale + sy, INK);
          }
        }
      }
    }
  }

  const raw = Buffer.alloc(SIZE * (1 + SIZE * 4));
  for (let y = 0; y < SIZE; y += 1) {
    raw[y * (1 + SIZE * 4)] = 0;
    pixels.copy(raw, y * (1 + SIZE * 4) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(SIZE, 0);
  header.writeUInt32BE(SIZE, 4);
  header[8] = 8;
  header[9] = 6;
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

module.exports = { badgeLabel, badgeOverlayPng };

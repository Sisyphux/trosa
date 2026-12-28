'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');

const { badgeLabel, badgeOverlayPng } = require('../src/badge');

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function parseChunks(buffer) {
  const chunks = [];
  let offset = 8;
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    chunks.push({ type, data });
    offset += 12 + length;
  }
  return chunks;
}

test('角标文字最多 99+', () => {
  assert.equal(badgeLabel(0), '0');
  assert.equal(badgeLabel(7), '7');
  assert.equal(badgeLabel(99), '99');
  assert.equal(badgeLabel(100), '99+');
  assert.equal(badgeLabel(12345), '99+');
  assert.equal(badgeLabel('12'), '12');
});

test('Windows 角标 PNG：32×32 RGBA，能被解压成完整扫描行', () => {
  for (const count of [0, 1, 9, 42, 99, 120]) {
    const png = badgeOverlayPng(count);
    assert.ok(Buffer.isBuffer(png));
    assert.ok(png.subarray(0, 8).equals(SIGNATURE));
    const chunks = parseChunks(png);
    assert.deepEqual(chunks.map((chunk) => chunk.type), ['IHDR', 'IDAT', 'IEND']);
    const ihdr = chunks[0].data;
    assert.equal(ihdr.readUInt32BE(0), 32);
    assert.equal(ihdr.readUInt32BE(4), 32);
    assert.equal(ihdr[8], 8, '位深');
    assert.equal(ihdr[9], 6, 'RGBA');
    const raw = zlib.inflateSync(chunks[1].data);
    assert.equal(raw.length, 32 * (1 + 32 * 4));
    // 每一行的过滤字节都是 0。
    for (let y = 0; y < 32; y += 1) assert.equal(raw[y * (1 + 32 * 4)], 0);
    // 圆心是不透明的（数字白字或底色），圆上方是红色底，不能是空图。
    const center = 16 * (1 + 32 * 4) + 1 + 16 * 4;
    assert.equal(raw[center + 3], 255);
    const top = 4 * (1 + 32 * 4) + 1 + 16 * 4;
    assert.deepEqual(Array.from(raw.subarray(top, top + 4)), [164, 68, 58, 255]);
    // 有白色数字像素。
    let white = 0;
    for (let y = 0; y < 32; y += 1) {
      for (let x = 0; x < 32; x += 1) {
        const offset = y * (1 + 32 * 4) + 1 + x * 4;
        if (raw[offset] === 255 && raw[offset + 1] === 253 && raw[offset + 2] === 247) white += 1;
      }
    }
    assert.ok(white > 0);
  }
});

test('角标 PNG 的不同数字画出不同的图', () => {
  const one = badgeOverlayPng(1);
  const two = badgeOverlayPng(2);
  assert.notDeepEqual(one, two);
  assert.deepEqual(badgeOverlayPng(100), badgeOverlayPng(999));
});

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Pins } = require('../src/pins');

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trosa-pins-'));
  return path.join(dir, 'pins.json');
}

test('固定与取消固定', () => {
  const pins = new Pins(tempFile());
  assert.deepEqual(pins.list(), []);

  const added = pins.toggle(12, '测试客户 甲');
  assert.deepEqual(added, { ok: true, pinned: true, id: 12, name: '测试客户 甲' });
  assert.equal(pins.has(12), true);

  const removed = pins.toggle(12);
  assert.deepEqual(removed, { ok: true, pinned: false, id: 12 });
  assert.equal(pins.has(12), false);
});

test('重启后仍然固定，名字一起保存', () => {
  const file = tempFile();
  new Pins(file).toggle(7, 'ACME');
  const again = new Pins(file);
  assert.deepEqual(again.list(), [{ id: 7, name: 'ACME' }]);
});

test('没有名字时用 id 占位，之后能补上真名', () => {
  const pins = new Pins(tempFile());
  pins.toggle(9);
  assert.equal(pins.list()[0].name, '客户 9');
  pins.refreshNames([{ id: 9, name: '真实名称' }]);
  assert.equal(pins.list()[0].name, '真实名称');
});

test('非法 id 不写入，最多留 20 个', () => {
  const pins = new Pins(tempFile());
  assert.deepEqual(pins.toggle(0), { ok: false });
  assert.deepEqual(pins.toggle('abc'), { ok: false });
  assert.deepEqual(pins.list(), []);

  for (let id = 1; id <= 25; id += 1) pins.toggle(id, `客户${id}`);
  assert.equal(pins.list().length, 20);
});

test('坏文件不影响启动', () => {
  const file = tempFile();
  fs.writeFileSync(file, '{ not json', 'utf8');
  const pins = new Pins(file);
  assert.deepEqual(pins.list(), []);
  pins.toggle(3, '还是能写');
  assert.deepEqual(new Pins(file).list(), [{ id: 3, name: '还是能写' }]);
});

test('refreshNames 不认识的名字不动', () => {
  const pins = new Pins(tempFile());
  pins.toggle(1, 'A');
  pins.refreshNames([{ id: 99, name: 'X' }]);
  assert.deepEqual(pins.list(), [{ id: 1, name: 'A' }]);
});

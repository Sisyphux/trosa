'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * 固定客户：记在本地，托盘里排在最前，点一下直接开独立窗。
 * 只存 id 和名字；名字来自服务端快照，用来在托盘里显示，不参与判断。
 */
class Pins {
  constructor(file) {
    this.file = file;
    this.items = this._read();
  }

  _read() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const rows = Array.isArray(parsed && parsed.customers) ? parsed.customers : [];
      return rows
        .map((row) => ({ id: Number(row && row.id), name: String((row && row.name) || '') }))
        .filter((row) => row.id > 0)
        .slice(0, 20);
    } catch (error) {
      return [];
    }
  }

  _write() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify({ customers: this.items }, null, 2), 'utf8');
      fs.chmodSync(this.file, 0o600);
    } catch (error) {
      // 写不进磁盘时本次仍然生效，重启后丢失。
    }
  }

  list() {
    return this.items.slice();
  }

  has(id) {
    const key = Number(id);
    return this.items.some((row) => row.id === key);
  }

  /** 切换固定状态，返回切换后的结果。 */
  toggle(id, name) {
    const key = Number(id);
    if (!(key > 0)) return { ok: false };
    if (this.has(key)) {
      this.items = this.items.filter((row) => row.id !== key);
      this._write();
      return { ok: true, pinned: false, id: key };
    }
    const label = String(name || '').trim() || `客户 ${key}`;
    this.items = this.items.concat([{ id: key, name: label }]).slice(0, 20);
    this._write();
    return { ok: true, pinned: true, id: key, name: label };
  }

  /** 客户名以服务端为准，本地只是缓存：拿到新名字时替换掉旧的。 */
  refreshNames(rows) {
    const byId = new Map((rows || []).map((row) => [Number(row && row.id), String((row && row.name) || '')]));
    let changed = false;
    this.items = this.items.map((row) => {
      const name = byId.get(row.id);
      if (!name || name === row.name) return row;
      changed = true;
      return { id: row.id, name };
    });
    if (changed) this._write();
  }
}

module.exports = { Pins };

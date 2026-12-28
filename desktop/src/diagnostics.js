'use strict';

/**
 * 本机诊断日志：只记启动、崩溃、断网、退出这类关键事件，写在用户数据目录的
 * logs/desktop.log（超过 256KB 轮转一份 .1）。写不进去也绝不打断正常使用。
 */

const fs = require('node:fs');
const path = require('node:path');

function createDiagnostics(file, { maxBytes = 256 * 1024, now = () => new Date() } = {}) {
  let broken = false;
  function write(level, message) {
    if (broken) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        const stat = fs.statSync(file);
        if (stat.size > maxBytes) {
          const rotated = `${file}.1`;
          try { fs.rmSync(rotated, { force: true }); } catch (error) { /* 旧备份删不掉就覆盖 */ }
          fs.renameSync(file, rotated);
        }
      } catch (error) {
        // 文件还不存在。
      }
      const stamp = now().toISOString();
      fs.appendFileSync(file, `${stamp} ${level} ${String(message).replace(/\s+$/, '')}\n`, 'utf8');
    } catch (error) {
      broken = true;
    }
  }
  return {
    file,
    info: (message) => write('INFO', message),
    warn: (message) => write('WARN', message),
    error: (message) => write('ERROR', message),
  };
}

module.exports = { createDiagnostics };

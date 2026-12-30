#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { parseArgs } = require('node:util');
const { once } = require('node:events');

let server, scenario, interrupted = false;
function stop() {
  interrupted = true;
  scenario?.kill('SIGTERM');
  server?.kill('SIGTERM');
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      root: { type: 'string', default: process.cwd() }, out: { type: 'string' },
      page: { type: 'string', default: 'today' }, user: { type: 'string', default: 'hamid' },
    },
  });
  const [scene = 'open'] = positionals;
  if (positionals.length > 1 || !['open', 'weekly_return', 'logout', 'settings_nav'].includes(scene))
    throw new Error('可用场景为 open、weekly_return、logout、settings_nav');
  const { page, user } = values;
  if (!['today', 'inbox', 'customers', 'settings', 'login'].includes(page)) throw new Error('未知页面');
  if (!['hamid', 'amy', 'kelley'].includes(user)) throw new Error('未知隔离账号');
  const root = path.resolve(values.root);
  const python = path.join(root, '.venv/bin/python');
  if (!['app.py', 'db.py', '.venv/bin/python'].every(file => fs.existsSync(path.join(root, file))))
    throw new Error('请指定含 .venv 的 Trosa 工作树');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'trosa-repro-'));
  const cache = process.platform === 'darwin' ? 'Library/Caches' : '.cache';
  const env = {
    PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, LANG: process.env.LANG || 'en_US.UTF-8',
    TROSA_REPRO_ISOLATED: '1', TROSA_REPRO_SAVE: values.out ? '1' : '0', PYTHONDONTWRITEBYTECODE: '1',
    PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), cache, 'ms-playwright'),
  };
  let closed, timeout;
  try {
    server = spawn(python, [path.join(__dirname, 'repro_dev_server.py'), '--app-root', root,
      '--port', '0', '--db-dir', path.join(scratch, 'db')], {
      env, cwd: root, stdio: ['ignore', 'inherit', 'inherit', 'pipe'],
    });
    closed = new Promise(resolve => server.once('close', resolve));
    const ready = new Promise((resolve, reject) => {
      server.once('error', reject);
      timeout = setTimeout(() => reject(new Error('本地服务启动超时')), 30000);
      let port = '';
      server.stdio[3].on('error', reject).on('data', chunk => { port += chunk; }).on('end', () => {
        if (/^\d+$/.test(port) && +port >= 1024 && +port <= 65535) resolve(port);
        else reject(new Error('本地服务未能启动'));
      });
    });
    env.TROSA_REPRO_PORT = await ready;
    clearTimeout(timeout);
    if (interrupted || server.exitCode !== null || server.signalCode !== null) return 21;
    const url = 'http://127.0.0.1:' + env.TROSA_REPRO_PORT;
    const evidence = path.join(scratch, 'evidence');
    const args = scene === 'open' ? [url, page, user] : ['--url', url, '--out', evidence];
    console.log(root, url, scene);
    scenario = spawn(process.execPath, [path.join(__dirname, 'repro_' + scene + '.cjs'), ...args],
      { env, cwd: root, stdio: 'inherit' });
    closed.then(() => scenario?.kill('SIGTERM'));
    const [code] = await once(scenario, 'close');
    scenario = null;
    if (values.out && fs.existsSync(evidence)) {
      fs.cpSync(evidence, path.resolve(values.out), { recursive: true, errorOnExist: true, force: false });
    }
    return interrupted || ![0, 20, 21].includes(code) ? 21 : code;
  } finally {
    clearTimeout(timeout);
    stop();
    await closed;
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
main().then(code => { process.exitCode = code; }, error => { console.error(error.message); process.exitCode = 21; });

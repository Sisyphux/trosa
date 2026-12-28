#!/usr/bin/env node
'use strict';

/*
 * Real-browser reproduction: the account-selection dot-matrix letter on the
 * primary sign-in screen must be the initial of the selected account.
 *
 * Before the fix the four 9x9 glyphs were positional (A/H/K/generic mark), paired
 * with `/api/auth/users` by row number, so Amy=A, Emma=H, Hamid=K, Kelley=the
 * generic mark: only the first sorted account matched its own initial. The
 * orange bead was positional too.
 *
 * The script reads what the canvas actually painted (beads with r >= 2 are "on",
 * plus the orange bead position), crops it once per account and compares the
 * painted picture with:
 *   - the expected initial letter (reference 5x7 matrix rasterised to 9x9), and
 *   - the other reference letters, to make sure the letter is not merely "some"
 *     glyph but the right one.
 * It also checks cover behaviour (two accounts sharing an initial must show the
 * same letter without re-morphing) and the success mark.
 *
 * Usage:
 *   node tools/repro_login_initials.cjs --url http://127.0.0.1:18189 --label before \
 *     --out docs/repro/login-initials/before
 *
 * Exit codes: 0 pass, 20 reproduced defect/failed expectation, 21 infrastructure.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const EXIT_PASS = 0;
const EXIT_DEFECT = 20;
const EXIT_INFRA = 21;

function parseArgs(argv) {
  const options = { url: process.env.TROSA_REPRO_URL || 'http://127.0.0.1:18189', label: 'run', out: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--url') { options.url = value; i += 1; }
    else if (key === '--label') { options.label = value; i += 1; }
    else if (key === '--out') { options.out = value; i += 1; }
    else throw new Error(`unknown argument: ${key}`);
  }
  if (!options.out) throw new Error('--out <directory> is required');
  return options;
}

function loadPlaywright() {
  try {
    return require(path.join(ROOT, 'browser-extension', 'node_modules', 'playwright'));
  } catch (error) {
    console.error('Playwright 未安装：请在 browser-extension 执行 npm ci');
    process.exit(EXIT_INFRA);
  }
}

// Reference 5x7 capitals (classic dot-matrix proportions) used only by the
// test to recognise what the canvas painted. Independent of app code.
const REFERENCE_5X7 = {
  A: ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  E: ['#####', '#....', '#....', '####.', '#....', '#....', '#####'],
  H: ['#...#', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  K: ['#...#', '#..#.', '#.#..', '##...', '#.#..', '#..#.', '#...#'],
  Z: ['#####', '....#', '...#.', '..#..', '.#...', '#....', '#####'],
};

function expand5x7(rows) {
  // Paint each 5x7 cell as a 2x2 block on the 9x9 field; the last row/column
  // stays single-width so odd widths stay centred.
  const out = Array.from({ length: 9 }, () => Array(9).fill('.'));
  for (let y = 0; y < 7; y += 1) {
    const py = Math.round(y * 8 / 6);
    for (const yy of new Set([py, Math.min(8, py + 1)])) {
      for (let x = 0; x < 5; x += 1) {
        if (rows[y][x] !== '#') continue;
        const px = x * 2;
        for (const xx of new Set([px, Math.min(8, px + 1)])) out[yy][xx] = '#';
      }
    }
  }
  return out.map((row) => row.join(''));
}

// Similarity between two 9x9 patterns, tolerant to one bead of thickness.
function similarity(a, b) {
  const onA = new Set();
  const onB = new Set();
  for (let y = 0; y < 9; y += 1) {
    for (let x = 0; x < 9; x += 1) {
      if (a[y][x] === '#') onA.add(`${x},${y}`);
      if (b[y][x] === '#') onB.add(`${x},${y}`);
    }
  }
  if (!onA.size && !onB.size) return 1;
  let hit = 0;
  for (const key of onA) if (onB.has(key)) hit += 1;
  // Allow the reference to be one bead thinner than the painted glyph: count a
  // reference bead as matched when any of its 8 neighbours was painted.
  let near = 0;
  for (const key of onA) {
    const [x, y] = key.split(',').map(Number);
    let found = false;
    for (let dy = -1; dy <= 1 && !found; dy += 1) {
      for (let dx = -1; dx <= 1 && !found; dx += 1) {
        if (onB.has(`${x + dx},${y + dy}`)) found = true;
      }
    }
    if (found) near += 1;
  }
  return (near + hit * 0.25) / (onA.size + onB.size * 0.25);
}

// Read the drawn picture: beads with radius >= 2 are painted, the orange bead
// is its own colour and recorded by its centre.
async function paintedLetter(page) {
  return page.evaluate(() => new Promise((resolve) => {
    const canvas = document.getElementById('loginDots');
    const ctx = canvas.getContext('2d');
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const scale = canvas.width / 230.4;
    const origin = canvas.width * 2 / 9;
    const rows = [];
    let orange = null;
    for (let gy = 0; gy < 9; gy += 1) {
      let row = '';
      for (let gx = 0; gx < 9; gx += 1) {
        // Grid cell centre in canvas pixels: grid coordinate 64 + (gx - 4) * 10.
        const cx = Math.round(origin + scale * (64 + (gx - 4) * 10));
        const cy = Math.round(origin + scale * (64 + (gy - 4) * 10));
        let dark = 0;
        let orangeCount = 0;
        const radius = Math.max(2, Math.round(scale * 2.2));
        for (let dy = -radius; dy <= radius; dy += 1) {
          for (let dx = -radius; dx <= radius; dx += 1) {
            const px = cx + dx;
            const py = cy + dy;
            if (px < 0 || py < 0 || px >= img.width || py >= img.height) continue;
            const i = (py * img.width + px) * 4;
            const r = img.data[i];
            const g = img.data[i + 1];
            const b = img.data[i + 2];
            const a = img.data[i + 3];
            if (a < 80) continue;
            if (r > 180 && g > 40 && g < 150 && b < 90) orangeCount += 1;
            else if (r < 120 && g < 120 && b < 120) dark += 1;
          }
        }
        row += dark > 18 ? '#' : '.';
        if (orangeCount > 6) orange = [gx, gy];
      }
      rows.push(row);
    }
    resolve({ rows, orange });
  }));
}

async function runScenario(browser, options, outDir, report) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    locale: 'zh-CN',
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push(String(error.message).slice(0, 240)));
  const check = (id, title, pass, detail) => {
    report.checks.push({ id, title, pass: !!pass, detail });
  };
  const shot = async (name) => {
    await page.waitForTimeout(750);
    await page.screenshot({ path: path.join(outDir, name) });
    report.screenshots.push(name);
  };

  // Production has four accounts (Amy / Emma / Hamid / Kelley); the throwaway
  // dev database only seeds three, which coincidentally line up with the old
  // positional A/H/K glyphs. Intercept just the account list so the real page
  // renders the same names production does (Erin is a fifth, shared-initial
  // fixture). No server data is written.
  const productionAccounts = [
    { id: 'amy', name: 'Amy', label: 'Amy', color: '#C4877A', role: 'member' },
    { id: 'emma', name: 'Emma', label: 'Emma', color: '#BEC6B8', role: 'member' },
    { id: 'erin', name: 'Erin', label: 'Erin', color: '#D6CBB4', role: 'member' },
    { id: 'hamid', name: 'Hamid', label: 'Hamid', color: '#8B9DAF', role: 'admin' },
    { id: 'kelley', name: 'Kelley', label: 'Kelley', color: '#8BA88A', role: 'member' },
  ].map((user) => Object.assign({}, user, {
    pin_setup_required: false, password_login: false,
  }));
  await page.route('**/api/auth/users', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ users: productionAccounts, requires_pin: true }),
  }));

  try {
    await page.goto(`${options.url}/`, { waitUntil: 'load', timeout: 30000 });
    // Loopback counts as an internal viewer, so the first screen is the shared
    // weekly board with the personal nav collapsed; open the nav sheet and hit
    // its login button to reach the account selection like a real user does.
    await page.waitForTimeout(1200);
    await page.click('#roomBrand');
    await page.waitForFunction(() => !document.getElementById('roomIndex').hidden, null, { timeout: 8000 });
    await page.click('#accountButton');
    await page.waitForSelector('#loginUsers .entry-field[data-user-id]', { state: 'visible', timeout: 25000 });
    await page.waitForTimeout(900);

    const accounts = await page.evaluate(() => Array.from(
      document.querySelectorAll('#loginUsers .entry-field[data-user-id]'),
    ).map((el) => ({ id: el.dataset.userId, name: el.querySelector('.entry-name').textContent.trim() })));
    report.accounts = accounts;
    check('accounts-listed', '账号列表读到', accounts.length >= 3,
      accounts.map((item) => `${item.name}(${item.id})`).join(' / '));

    const reference = {};
    for (const [letter, rows] of Object.entries(REFERENCE_5X7)) reference[letter] = expand5x7(rows);
    // The old positional fallback mark is also a reference picture, so a
    // generic swoosh cannot be mistaken for an account's real initial.
    reference.MARK = [
      '.........', '........#', '.......##', '......##.', '#....##..', '##..##...', '.####....', '..##.....', '.........',
    ];

    const seen = [];
    for (const account of accounts) {
      const initial = Array.from(account.name)[0].toUpperCase();
      await page.hover(`#loginUsers [data-user-id="${account.id}"]`);
      await page.waitForTimeout(900);
      const painted = await paintedLetter(page);
      const matches = Object.entries(reference).map(([letter, rows]) => ({
        letter,
        score: Number(similarity(painted.rows, rows).toFixed(3)),
      })).sort((a, b) => b.score - a.score);
      const best = matches[0];
      const own = matches.find((item) => item.letter === initial) || null;
      const onCount = painted.rows.join('').split('#').length - 1;
      const detail = `painted=${onCount} beads, best=${best.letter}@${best.score}` +
        (own ? `, own(${initial})=${own.score}` : `, ${initial} 不在参考集`) +
        `, orange=${painted.orange ? painted.orange.join(',') : 'none'}`;
      report.accountsPaint = report.accountsPaint || {};
      report.accountsPaint[account.id] = { name: account.name, initial, rows: painted.rows, orange: painted.orange, matches };
      seen.push({ account, initial, painted, best, own });
      check(`initial-${account.id}`,
        `${account.name} 选中/悬停时点阵应显示首字母 ${initial}`,
        onCount >= 12 && best.letter === initial && best.score >= 0.55,
        detail);
      await shot(`${String(seen.length).padStart(2, '0')}-hover-${account.id}.png`);
    }

    // Orange bead rests on the painted letter's last stroke (its bottom-right
    // most bead), not at a position tied to the row number. Compare against
    // the reference letter because the orange bead replaces one painted bead.
    for (const item of seen) {
      if (!item.painted.orange) continue;
      const rows = reference[item.initial] || item.painted.rows;
      let expected = null;
      for (let y = 8; y >= 0 && !expected; y -= 1) {
        const x = rows[y].lastIndexOf('#');
        if (x >= 0) expected = [x, y];
      }
      const near = expected && Math.abs(item.painted.orange[0] - expected[0]) <= 1 &&
        Math.abs(item.painted.orange[1] - expected[1]) <= 1;
      check(`orange-${item.account.id}`, `${item.account.name} 的橙点应落在字形最后一笔附近`,
        !!(near || !expected), `orange=${item.painted.orange.join(',')} expected≈${expected ? expected.join(',') : 'n/a'}`);
    }

    // Two accounts sharing an initial: the second must show the same letter
    // and must not trigger a fresh morph (the canvas state target is reused).
    const sharing = seen.find((item) => seen.filter((other) => other.initial === item.initial).length > 1);
    if (sharing) {
      const same = seen.filter((item) => item.initial === sharing.initial);
      const pictures = new Set(same.map((item) => item.painted.rows.join('|')));
      check('shared-initial-same-letter', '同首字母的两个账号显示同一个字母',
        pictures.size === 1, same.map((item) => item.account.name).join(' / ') + ` → ${pictures.size} 种画面`);
      await page.hover(`#loginUsers [data-user-id="${same[0].account.id}"]`);
      await page.waitForTimeout(750);
      const settled = await paintedLetter(page);
      const startBefore = await page.evaluate(() => (window._loginArt ? window._loginArt.start : null));
      await page.hover(`#loginUsers [data-user-id="${same[1].account.id}"]`);
      await page.waitForTimeout(250);
      const afterSwitch = await paintedLetter(page);
      const startAfter = await page.evaluate(() => (window._loginArt ? window._loginArt.start : null));
      check('shared-initial-no-remorph', '同首字母之间切换不重新播放字形动画',
        settled.rows.join('|') === afterSwitch.rows.join('|') && startBefore === startAfter,
        `settled=${settled.rows.join('|')} afterSwitch=${afterSwitch.rows.join('|')} start=${startBefore}->${startAfter}`);
    }

    // Choosing an account then cancelling must bring the same letter back.
    const first = seen[0];
    await page.click(`#loginUsers [data-user-id="${first.account.id}"]`);
    await page.waitForTimeout(500);
    await page.keyboard.press('Escape').catch(() => {});
    if (!(await page.evaluate(() => document.getElementById('entryLaunch').getAttribute('aria-hidden') !== 'false'))) {
      await page.click('#entryLaunchBack');
    }
    await page.waitForTimeout(200);
    const reopened = await paintedLetter(page);
    check('cancel-restores-letter', '取消进入后点阵回到该账号的首字母',
      reopened.rows.join('|') === first.painted.rows.join('|'),
      `before=${first.painted.rows.join('|')} after=${reopened.rows.join('|')}`);
  } catch (error) {
    report.error = String(error && error.stack ? error.stack : error).slice(0, 1000);
  }
  return report;
}

(async () => {
  const options = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(options.out);
  fs.mkdirSync(outDir, { recursive: true });
  const report = { label: options.label, url: options.url, startedAt: new Date().toISOString(),
    checks: [], screenshots: [], pageErrors: [] };
  const { chromium } = loadPlaywright();
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch (error) {
    console.error('无法启动 Chromium：', error.message);
    process.exit(EXIT_INFRA);
  }
  try {
    await runScenario(browser, options, outDir, report);
  } finally {
    await browser.close().catch(() => {});
  }
  report.finishedAt = new Date().toISOString();
  report.passed = report.checks.filter((item) => item.pass).length;
  report.failed = report.checks.filter((item) => !item.pass).length;
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(`[${report.label}] checks passed=${report.passed} failed=${report.failed} pageErrors=${report.pageErrors.length}`);
  for (const item of report.checks) {
    console.log(`  ${item.pass ? 'PASS' : 'FAIL'} ${item.id}: ${item.title} (${item.detail})`);
  }
  if (report.error) console.error(report.error);
  process.exit(report.failed || report.error ? EXIT_DEFECT : EXIT_PASS);
})();

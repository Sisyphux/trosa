'use strict';

/**
 * 把随 App 打包的新版前端（app/static）盖在正式站点上：页面 HTML 和静态资源
 * 从本地读，其他所有请求（/api/*、附件、下载、授权回调……）原样交给正式服务。
 *
 * 关键点是**不改 origin**：窗口地址仍然是 https://app.trosa.space，所以正式站
 * 的 Secure 会话 cookie、系统浏览器授权（Gmail / WorkBuddy）、下载和外链判断
 * 全都按原来的代码工作；只有"网页壳子"换成了这一版前端。
 *
 * 这仅仅是本机试用用的桥；团队版本以后把前端部署上线时，不应该启用它。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// 与 app.py 里返回 index() 的路由一致（/today /inbox /customers/... 等）。
const PAGE_PATH = /^\/(?:today|inbox|customers(?:\/[^/]+)?|calendar|history|logs|weekly|settings|invite\/[^/]+)?\/?$/;

const MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
};

function isPagePath(pathname) {
  return PAGE_PATH.test(String(pathname || ''));
}

/** 把 URL 路径解析成静态目录里的文件；找不到或越界返回 null。 */
function resolveAsset(staticDir, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(String(pathname || ''));
  } catch (error) {
    return null;
  }
  if (!decoded || decoded.includes('\0') || decoded.includes('\\')) return null;
  const segments = decoded.split('/').filter(Boolean);
  if (!segments.length) return null;
  if (segments.some((segment) => segment === '..' || segment === '.')) return null;
  // index.html 是带 {{VERSION}} 的模板，只能走页面渲染，不能原样当静态文件发。
  if (segments.length === 1 && segments[0] === 'index.html') return null;
  const root = path.resolve(staticDir);
  const target = path.resolve(root, ...segments);
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  try {
    const stat = fs.statSync(target);
    if (!stat.isFile()) return null;
  } catch (error) {
    return null;
  }
  return target;
}

/** 本地前端的内容指纹：拿不到线上版本号时给 checkVersion 一个稳定值。 */
function localVersion(staticDir) {
  const hash = crypto.createHash('sha256');
  let entries = [];
  try {
    entries = fs.readdirSync(staticDir, { withFileTypes: true });
  } catch (error) {
    return 'local';
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile()) continue;
    try {
      const stat = fs.statSync(path.join(staticDir, entry.name));
      hash.update(`${entry.name}:${stat.size}:${Math.floor(stat.mtimeMs)}\n`);
    } catch (error) {
      // 文件刚被删掉就跳过
    }
  }
  return 'local-' + hash.digest('hex').slice(0, 12);
}

function contentType(file) {
  return MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
}

/**
 * 在窗口会话上注册 https 协议处理器。
 *
 * @param {object} options
 * @param {import('electron').Session} options.session
 * @param {string} options.staticDir  本地 app/static 目录
 * @param {string} options.baseUrl    正式服务地址（如 https://app.trosa.space）
 * @param {(msg: string) => void} [options.log]
 */
function installLocalUi({ session, staticDir, baseUrl, log, preview = false }) {
  const base = new URL(baseUrl);
  const root = path.resolve(staticDir);
  const fallbackVersion = localVersion(root);
  const say = log || (() => {});
  if (!fs.existsSync(path.join(root, 'index.html'))) {
    say(`local ui skipped: ${root}/index.html not found`);
    return false;
  }

  let cachedVersion = '';
  let cachedAt = 0;
  async function upstreamVersion() {
    if (cachedVersion && Date.now() - cachedAt < 60000) return cachedVersion;
    try {
      const target = new URL('/api/version', base).href;
      const response = await session.fetch(target, {
        bypassCustomProtocolHandlers: true,
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) {
        const data = await response.json();
        if (data && typeof data.version === 'string' && data.version) {
          cachedVersion = data.version;
          cachedAt = Date.now();
          return cachedVersion;
        }
      }
    } catch (error) {
      // 线上取不到版本号时退回本地指纹；此时 checkVersion 的请求也同样会失败，不会误报新版本。
    }
    return cachedVersion || fallbackVersion;
  }

  function localPage(version) {
    let html;
    try {
      html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    } catch (error) {
      return null;
    }
    const hasMeta = /<meta\s+name="app-version"/i.test(html);
    html = html.split('{{VERSION}}').join(version);
    if (!hasMeta) {
      html = html.replace('<meta charset="UTF-8">', `<meta charset="UTF-8">\n<meta name="app-version" content="${version}">`);
    }
    return new Response(html, {
      status: 200,
      headers: { 'content-type': MIME['.html'], 'cache-control': 'no-store' },
    });
  }

  function localAsset(file) {
    let body;
    try {
      body = fs.readFileSync(file);
    } catch (error) {
      return null;
    }
    return new Response(body, {
      status: 200,
      headers: { 'content-type': contentType(file), 'cache-control': 'no-store' },
    });
  }

  session.protocol.handle('https', async (request) => {
    try {
      const url = new URL(request.url);
      const reading = request.method === 'GET' || request.method === 'HEAD';
      if (url.origin === base.origin && reading) {
        if (isPagePath(url.pathname)) {
          // Source previews use the current local files, even when the server version is unchanged.
          const page = localPage(preview ? localVersion(root) : await upstreamVersion());
          if (page) return page;
          if (preview) return new Response('本机页面暂时不可读，请刷新重试。', { status: 503 });
        } else {
          const file = resolveAsset(root, url.pathname);
          if (file) {
            const asset = localAsset(file);
            if (asset) return asset;
          }
        }
      }
    } catch (error) {
      say(`local ui error: ${error && error.message}`);
    }
    // Everything else (API, downloads, uploads, other hosts) goes to the real
    // network exactly as Chromium would send it, cookies included.
    return session.fetch(request, { bypassCustomProtocolHandlers: true });
  });

  say(`local ui active: ${root} over ${base.origin} (offline version ${fallbackVersion})`);
  return true;
}

module.exports = { installLocalUi, isPagePath, resolveAsset, localVersion };

'use strict';

/**
 * 注入页面的一段小脚本（预加载里通过 executeJavaScript 执行）。
 *
 * 只做三件事，全部复用网页已有的界面和接口：
 * 1. 拦截 Gmail 授权跳转，交给系统浏览器（同一个会话 cookie 已由主进程抄过去）；
 * 2. WorkBuddy 登录的 window.open 交给系统浏览器，页面自己的轮询照旧；
 * 3. 拖文件到窗口 -> 把文件放进客户工作区块已有的上传框，人在原地确认后上传。
 * 另外把主进程发来的"打开客户窗口 / 固定客户"转成页面已有的调用。
 *
 * 网页里每个拦截点都检查"是不是桌面端"，普通浏览器里这段脚本根本不会注入。
 */
function injectSource() {
  return `(() => {
  const bridge = window.trosaDesktop;
  if (!bridge) return;
  const FLAG = 'trosaDesktopShell';
  if (window[FLAG]) return;
  window[FLAG] = true;
  window.__TROSA_DESKTOP__ = true;

  // ---- 1. Gmail 授权：交给系统浏览器 ----
  const nativeAssign = window.location.assign.bind(window.location);
  try {
    Object.defineProperty(window.location, 'assign', {
      configurable: true,
      value: function (url) {
        try {
          if (/\\/api\\/integrations\\/gmail\\/authorize(?:[?#]|$)/.test(String(url || ''))) {
            bridge.gmailAuthorize();
            return undefined;
          }
        } catch (error) {}
        return nativeAssign(url);
      }
    });
  } catch (error) {}

  // ---- 2. WorkBuddy 登录：系统浏览器打开，页面内继续轮询 ----
  // 只接管站外地址：站内的 window.open（预览、下载、客户页）留给桌面端自己
  // 按下载/独立客户窗处理，别把站内页面也推给浏览器。
  const nativeOpen = window.open.bind(window);
  window.open = function (url, name, features) {
    try {
      const target = String(url || '');
      const frameName = String(name || '');
      let external = false;
      try { external = new URL(target, location.href).origin !== location.origin; } catch (error) { external = false; }
      if (external && /^https?:\\/\\//i.test(target)
          && frameName !== '_self' && frameName !== '_parent' && frameName !== '_top') {
        bridge.openWorkbuddyLogin(target);
        return null;
      }
    } catch (error) {}
    return nativeOpen(url, name, features);
  };

  // ---- 3. 拖文件到窗口：交给客户工作区现有的上传框 ----
  const dropzone = () => document.getElementById('customerFileDropzone');
  const fileInput = () => document.getElementById('customerFileInput');
  // SPA 里这些元素一直都在，只有客户工作区打开时才真的看得见。
  const dropzoneVisible = () => {
    const zone = dropzone();
    return Boolean(zone && zone.isConnected && zone.getClientRects().length);
  };
  let dragDepth = 0;

  // 拖动时给一个整窗提示，明确"文件会放进哪里"。
  (function installDragStyle() {
    if (document.getElementById('trosaDesktopDragStyle')) return;
    const style = document.createElement('style');
    style.id = 'trosaDesktopDragStyle';
    // 和网页现在的瑞士式一致：白底、2px 直角、纯黑与那一支红，不加阴影。
    style.textContent = 'html[data-trosa-desktop-drag]::after{content:"";position:fixed;inset:8px;z-index:120;' +
      'border:1px dashed rgba(17,17,17,.4);border-radius:2px;background:rgba(255,255,255,.55);pointer-events:none;}' +
      'html[data-trosa-desktop-drag] body::after{content:"松手放进客户文件";position:fixed;z-index:121;left:50%;top:24px;' +
      'transform:translateX(-50%);padding:8px 16px;border-radius:2px;background:#111;color:#fff;' +
      'font:500 13px/1.4 "Hanken Grotesk","PingFang SC","Microsoft YaHei UI",sans-serif;pointer-events:none;}';
    document.head.appendChild(style);
  })();

  function hasFiles(transfer) {
    if (!transfer) return false;
    const types = Array.prototype.slice.call(transfer.types || []);
    return types.indexOf('Files') >= 0;
  }

  function hint(message) {
    if (typeof window.showToast === 'function') {
      window.showToast(message, 'info');
      return;
    }
    let node = document.getElementById('trosaDesktopDropHint');
    if (!node) {
      node = document.createElement('div');
      node.id = 'trosaDesktopDropHint';
      node.style.cssText = 'position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:130;' +
        'padding:10px 16px;border-radius:2px;background:#111;color:#fff;' +
        'font:500 13px/1.4 "Hanken Grotesk","PingFang SC","Microsoft YaHei UI",sans-serif;pointer-events:none;';
      document.body.appendChild(node);
    }
    node.textContent = message;
    node.hidden = false;
    clearTimeout(node._timer);
    node._timer = setTimeout(() => { node.hidden = true; }, 3200);
  }

  window.addEventListener('dragenter', (event) => {
    if (!hasFiles(event.dataTransfer)) return;
    dragDepth += 1;
    document.documentElement.setAttribute('data-trosa-desktop-drag', '1');
  }, true);

  window.addEventListener('dragleave', (event) => {
    if (!hasFiles(event.dataTransfer)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) document.documentElement.removeAttribute('data-trosa-desktop-drag');
  }, true);

  window.addEventListener('dragover', (event) => {
    if (!hasFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  }, true);

  // 客户工作区是否真的开着（里面才有文件和上传框）。
  const customerOpen = () => {
    const modal = document.getElementById('customerEditModal');
    return Boolean(modal && modal.classList.contains('show'));
  };

  window.addEventListener('drop', (event) => {
    if (!hasFiles(event.dataTransfer)) return;
    const input = fileInput();
    const zone = dropzone();
    if (!input || !zone) return;
    const onZone = event.target === zone || (zone.contains && zone.contains(event.target));
    if (onZone) return; // 客户工作区自己的拖放区会处理（保留它原有的提示与选中列表）。
    event.preventDefault();
    event.stopPropagation();
    if (!customerOpen()) {
      hint('先打开客户，再拖入文件');
      return;
    }
    // 不管当前停在哪个分区，拖进来都直接切到"文件"并打开上传表单。
    try {
      if (typeof window.desktopCompany?.openFilesForm === 'function') window.desktopCompany.openFilesForm();
      else if (typeof window.setCwForm === 'function') window.setCwForm('customerFileCompose', true);
      const transfer = new DataTransfer();
      Array.prototype.forEach.call(event.dataTransfer.files || [], (file) => transfer.items.add(file));
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      hint('已加入 ' + transfer.files.length + ' 个文件，请确认并上传');
    } catch (error) {
      hint('无法添加此文件，请在文件区手动选择');
    }
  }, true);

  // 拖到页面上的文件不要被当成链接打开。
  window.addEventListener('dragover', (event) => {
    if (hasFiles(event.dataTransfer)) event.preventDefault();
  }, false);
  window.addEventListener('drop', (event) => {
    if (hasFiles(event.dataTransfer)) event.preventDefault();
  }, false);

  // ---- 主进程请求 ----
  window.addEventListener('trosa-desktop:open-customer', (event) => {
    const detail = (event && event.detail) || {};
    const id = Number(detail.customerId || detail.id);
    if (id > 0) bridge.openCustomerWindow(id);
  });

  // ---- 4. 登录/退出：工作台显隐一变就让主进程马上轮询 ----
  // 页面是 SPA，登录成功不会触发任何导航，主进程只能靠这个信号知道
  // "现在该刷新待办和角标了"。观察 style 变化，开销可以忽略。
  const layout = document.getElementById('appLayout');
  if (layout && typeof MutationObserver === 'function') {
    let lastState = layout.style.display || '';
    const observer = new MutationObserver(() => {
      const next = layout.style.display || '';
      if (next === lastState) return;
      lastState = next;
      try { bridge.sessionChanged(next !== 'none'); } catch (error) {}
    });
    observer.observe(layout, { attributes: true, attributeFilter: ['style'] });
  }

  bridge.ready();
})();`;
}

module.exports = { injectSource };

// 隔离世界：把设置和页面命令在扩展与页面世界之间转发。
//
// 记录正文、标题、删除和剪贴板都不经过这里。页面世界的脚本在需要「记录…」时
// 只把当前打开的预览交给带操作编号的请求，真正的保存由扩展界面确认。
(() => {
  'use strict';
  if (typeof chrome === 'undefined' || !chrome.runtime?.id) return;

  const CHANNEL = 'BCE_EXT_BRIDGE_V1';
  const PREFIX = 'BCE_';
  const SETTINGS = new Set(['BCE_ENABLED', 'BCE_ALL_PAGES', 'BCE_AUTOSCROLL', 'BCE_OPTIONS']);
  const pending = new Map(); // 转发给页面世界的请求
  let seq = 0;
  let settingsRead = 0;
  let nonce = ''; // 从页面世界的首个请求里记住，之后的事件和回复都带上它

  const post = (message) => window.postMessage({ channel: CHANNEL, ...message }, location.origin);

  function settingsOnly(values) {
    return Object.fromEntries(Object.entries(values || {}).filter(([key]) => SETTINGS.has(key) && key.startsWith(PREFIX)));
  }

  async function settings() {
    const response = await chrome.runtime.sendMessage({ type: 'BCE_GET_SETTINGS' });
    if (!response?.ok) throw new Error(response?.error || '无法读取设置');
    return settingsOnly(response.payload);
  }

  async function handle(type, payload = {}) {
    switch (type) {
      case 'hello':
        return { values: await settings() };
      case 'menus:list':
        return pageRequest('menus:list');
      case 'menus:run': {
        if (typeof payload.menuId !== 'string') throw new Error('无效的命令');
        return pageRequest('menus:run', { menuId: payload.menuId });
      }
      case 'draft:capture':
        // 读取页面当前打开的预览。页面只返回这份结构化的草稿，不接触持久存储。
        return pageRequest('draft:capture');
      default:
        throw new Error('unknown request');
    }
  }

  // 页面世界用数字编号发请求、用字符串编号接收扩展命令。这里只转发有限操作。
  function pageRequest(type, payload = {}) {
    return new Promise((resolve, reject) => {
      if (!nonce) {
        reject(new Error('not connected'));
        return;
      }
      // 字符串编号表示「隔离世界发起的页面命令」，页面世界只应答这一类
      const id = `iso-${++seq}`;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('timeout'));
      }, 2500);
      pending.set(id, { resolve, reject, timer });
      post({ kind: 'req', nonce, id, type, payload });
    });
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.channel !== CHANNEL) return;
    if (data.kind === 'req' && Number.isInteger(data.id)) {
      if (!nonce && data.type === 'hello' && typeof data.nonce === 'string' && data.nonce.length >= 8) {
        nonce = data.nonce;
      }
      if (!nonce || data.nonce !== nonce) {
        post({ kind: 'res', nonce: data.nonce, id: data.id, ok: false, error: 'invalid session' });
        return;
      }
      handle(data.type, data.payload).then(
        (payload) => post({ kind: 'res', nonce: data.nonce, id: data.id, ok: true, payload }),
        (e) => post({ kind: 'res', nonce: data.nonce, id: data.id, ok: false, error: e.message }),
      );
    } else if (data.kind === 'res' && data.nonce === nonce && typeof data.id === 'string' && pending.has(data.id)) {
      const entry = pending.get(data.id);
      pending.delete(data.id);
      clearTimeout(entry.timer);
      entry.resolve(data.ok ? { ok: true, payload: data.payload } : { ok: false, error: data.error });
    }
  });

  // 有些浏览器版本仍会把存储变更事件送到内容脚本；无论来源如何，都只再取裁剪后的设置。
  // 受限的存储区域可能拒绝注册事件，不能让这里中断后面的弹窗命令监听。
  try {
    chrome.storage?.onChanged?.addListener((changes, area) => {
      if (area !== 'local' || !Object.keys(changes).some((key) => SETTINGS.has(key))) return;
      void pushSettings();
    });
  } catch {
    // 由 service worker 的 BCE_SETTINGS_CHANGED 广播和下次握手补偿。
  }

  // 设置变化只推送给页面世界一份经过裁剪的快照，不广播记录目录或正文。
  async function pushSettings() {
    if (!nonce) return;
    const revision = ++settingsRead;
    try {
      const values = await settings();
      if (revision !== settingsRead) return;
      for (const key of SETTINGS) if (!Object.hasOwn(values, key)) values[key] = null;
      post({ kind: 'event', nonce, type: 'settings:changed', payload: { values } });
    } catch {
      // 页面仍保留上一次的设置；网络或 worker 暂时不可达时不让页面自行改写存储。
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return false;
    if (message?.type === 'BCE_SETTINGS_CHANGED') {
      void pushSettings();
      return false;
    }
    const type = message?.type;
    if (type !== 'BCE_MENUS' && type !== 'BCE_RUN' && type !== 'BCE_CAPTURE_DRAFT') return false;
    if (!nonce) {
      sendResponse({ ok: false, error: 'not connected' });
      return false;
    }
    const id = `popup-${++seq}`;
    const timer = setTimeout(() => {
      pending.delete(id);
      sendResponse({ ok: false, error: 'timeout' });
    }, 2500);
    pending.set(id, { resolve: sendResponse, timer });
    const pageType = type === 'BCE_MENUS' ? 'menus:list' : type === 'BCE_RUN' ? 'menus:run' : 'draft:capture';
    post({ kind: 'req', nonce, id, type: pageType, payload: { menuId: message.menuId } });
    return true; // 稍后异步 sendResponse
  });

  // 页面世界可能早于本脚本启动并已停止握手：主动通知一次
  post({ kind: 'event', type: 'iso:ready' });
})();

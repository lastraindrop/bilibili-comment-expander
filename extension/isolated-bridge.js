// 隔离世界：持有扩展接口（chrome.storage、剪贴板、与弹窗通信），为页面世界代为读写。
//
// 本脚本只能访问页面的 DOM，看不到评论组件的实例属性，因此不运行脚本逻辑；
// 它与 main-bridge.js 之间通过当前页面的 window 消息通信，只处理 BCE_ 前缀的存储键。
(() => {
  'use strict';
  if (typeof chrome === 'undefined' || !chrome.storage?.local || !chrome.runtime?.id) return;

  const CHANNEL = 'BCE_EXT_BRIDGE_V1';
  const PREFIX = 'BCE_';
  const own = (key) => typeof key === 'string' && key.startsWith(PREFIX);
  const storage = chrome.storage.local;
  const pending = new Map(); // 转发给页面世界的请求
  let seq = 0;
  let nonce = ''; // 从页面世界的首个请求里记住，之后的事件和回复都带上它

  const post = (message) => window.postMessage({ channel: CHANNEL, ...message }, location.origin);

  async function handle(type, payload = {}) {
    switch (type) {
      case 'hello': {
        const all = await storage.get(null);
        return { values: Object.fromEntries(Object.entries(all).filter(([key]) => own(key))) };
      }
      case 'storage:get': {
        if (!own(payload.key)) throw new Error('forbidden key');
        return { value: (await storage.get(payload.key))[payload.key] };
      }
      case 'storage:set': {
        if (!own(payload.key) || payload.value === undefined) throw new Error('forbidden key');
        await storage.set({ [payload.key]: payload.value });
        return {};
      }
      case 'storage:delete': {
        if (!own(payload.key)) throw new Error('forbidden key');
        await storage.remove(payload.key);
        return {};
      }
      case 'storage:list': {
        const all = await storage.get(null);
        return { keys: Object.keys(all).filter(own) };
      }
      case 'clipboard': {
        await navigator.clipboard.writeText(String(payload.text));
        return {};
      }
      default:
        throw new Error('unknown request');
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.channel !== CHANNEL) return;
    if (data.kind === 'req' && Number.isInteger(data.id)) {
      if (typeof data.nonce === 'string' && data.nonce.length >= 8) nonce = data.nonce;
      handle(data.type, data.payload).then(
        (payload) => post({ kind: 'res', nonce: data.nonce, id: data.id, ok: true, payload }),
        (e) => post({ kind: 'res', nonce: data.nonce, id: data.id, ok: false, error: e.message }),
      );
    } else if (data.kind === 'res' && typeof data.id === 'string' && pending.has(data.id)) {
      const entry = pending.get(data.id);
      pending.delete(data.id);
      clearTimeout(entry.timer);
      entry.resolve(data.ok ? { ok: true, payload: data.payload } : { ok: false, error: data.error });
    }
  });

  // 扩展选项页或弹窗改了设置：推送给页面世界，由脚本即时应用
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !nonce) return;
    for (const [key, { newValue }] of Object.entries(changes)) {
      if (own(key)) post({ kind: 'event', nonce, type: 'storage:changed', payload: { key, value: newValue ?? null } });
    }
  });

  // 弹窗的请求：列出页面世界登记的菜单命令，或执行其中一条
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return false;
    const type = message?.type;
    if (type !== 'BCE_MENUS' && type !== 'BCE_RUN') return false;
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
    post({ kind: 'req', nonce, id, type: type === 'BCE_MENUS' ? 'menus:list' : 'menus:run',
      payload: { menuId: message.menuId } });
    return true; // 稍后异步 sendResponse
  });

  // 页面世界可能早于本脚本启动并已停止握手：主动通知一次
  post({ kind: 'event', type: 'iso:ready' });
})();

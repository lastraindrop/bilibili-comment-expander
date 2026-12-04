// 页面世界：在脚本与隔离世界之间转发设置和有限的页面命令。
//
// 脚本要读取 B 站评论组件的实例属性（list、user、getList 等），这些只在页面的主世界里可见，
// 所以脚本本身作为 world: "MAIN" 的内容脚本运行。记录正文、标题和剪贴板不经过这里：
// 「记录…」只把当前打开的预览交给扩展工作台，由扩展自己的界面确认保存。
(() => {
  'use strict';
  if (window.__BCE_MAIN_BRIDGE__) return;
  window.__BCE_MAIN_BRIDGE__ = true;

  const CHANNEL = 'BCE_EXT_BRIDGE_V1';
  const SETTINGS = new Set(['BCE_ENABLED', 'BCE_ALL_PAGES', 'BCE_AUTOSCROLL', 'BCE_OPTIONS', 'BCE_AUTO_SUBMIT']);
  const READY_TIMEOUT = 4000; // 存储一直连不上时不再等待
  const GIVE_UP_AFTER = 30000; // 之后不再重试握手
  const tag = '[B站评论展开/扩展]';
  const own = (key) => typeof key === 'string' && SETTINGS.has(key);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  // 扩展可能被临时加载到普通 HTTP 页面；randomUUID 只在安全上下文提供，
  // 这里退化为 getRandomValues，避免桥接在创建 BCE_storageReady 之前中断。
  function randomToken() {
    try {
      if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
      const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
      return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    } catch {
      return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    }
  }
  const nonce = randomToken();
  const values = new Map(); // 扩展存储中的设置快照；不含记录和标题
  const pending = new Map();
  const menus = new Map();
  const listeners = new Map(); // 设置键 → Map(监听器 ID → 回调)
  let menuSeq = 0;
  let listenerSeq = 0;
  let requestSeq = 0;
  let ready = false;
  let connected = false;
  let timedOut = false; // 超时后用占位值关闭自动展开；晚到握手要清除占位
  let resolveReady;

  // 脚本启动前等待它：true 表示已读到设置，false 表示存储不可用（此时不自动展开）
  window.BCE_storageReady = new Promise((resolve) => { resolveReady = resolve; });
  // 共享脚本在初始化时填入：当前「记录…」的预览、打开搜索和打开评论工具。
  // 页面可能预先放同名对象，必须由桥接创建全新对象，不能读取页面提供的属性。
  window.BCE_EXTENSION = { version: 1, preview: null, openSearch: null, openTools: null };
  // 用户点击「在扩展中确认保存」后才把预览交给扩展；页面本身不会写入记录库。
  window.BCE_EXTENSION.openSave = () => request('record:present', { id: window.BCE_EXTENSION.preview?.id || null });

  const post = (message) => window.postMessage({ channel: CHANNEL, nonce, ...message }, location.origin);

  function request(type, payload = {}, timeout = 4000) {
    return new Promise((resolve, reject) => {
      const id = ++requestSeq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout:${type}`));
      }, timeout);
      pending.set(id, { resolve, reject, timer });
      post({ kind: 'req', id, type, payload });
    });
  }

  function fire(key, previous, value, remote) {
    for (const listener of [...(listeners.get(key)?.values() || [])]) {
      try {
        listener(key, previous, value, remote);
      } catch (e) {
        console.warn(tag, '设置监听器出错', e);
      }
    }
  }

  // 写入本地快照。本地写入总是触发 remote=false；来自扩展存储的变更在值确有不同时触发 remote=true
  function store(key, value, remote) {
    const previous = values.get(key);
    const changed = !same(previous, value);
    if (value === undefined) values.delete(key);
    else values.set(key, value);
    if (!remote || changed) fire(key, previous, value, remote);
  }

  function adopt(snapshot, remote) {
    const values = snapshot || {};
    // 超时期间用 BCE_ENABLED=false 防止误派发；握手晚到时，快照中缺失的键
    // 应回到「从未设置」的语义，而不是保留临时关闭值。
    if (timedOut) {
      for (const key of SETTINGS) if (!Object.hasOwn(values, key)) store(key, undefined, remote);
      timedOut = false;
    }
    for (const [key, value] of Object.entries(values)) {
      if (own(key)) store(key, value, remote);
    }
    ready = true;
    resolveReady(true);
  }

  let greeting = false;
  async function hello() {
    if (greeting || connected) return;
    greeting = true;
    try {
      // 首次读取只填充快照；之后成功的重试按「设置变更」通知脚本
      adopt((await request('hello', {}, 2500)).values, ready);
      connected = true;
    } catch (e) {
      // 隔离世界可能尚未注入：由定时重试和对方的就绪通知补上
    } finally {
      greeting = false;
    }
  }

  async function answer({ id, type, payload = {} }) {
    let ok = true;
    let result = {};
    let error;
    try {
      if (type === 'menus:list') {
        result = { menus: [...menus].map(([menuId, entry]) => ({ menuId, title: entry.title })) };
      } else if (type === 'menus:run') {
        const entry = menus.get(String(payload.menuId));
        if (!entry) throw new Error('unknown menu');
        entry.run();
      } else if (type === 'draft:capture') {
        result = { record: window.BCE_EXTENSION.preview || null };
      } else if (type === 'ui:search') {
        if (typeof window.BCE_EXTENSION.openSearch !== 'function') throw new Error('搜索面板未就绪');
        window.BCE_EXTENSION.openSearch(String(payload.query || ''));
      } else if (type === 'ui:tools') {
        if (typeof window.BCE_EXTENSION.openTools !== 'function') throw new Error('评论工具未就绪');
        window.BCE_EXTENSION.openTools();
      } else {
        throw new Error('unknown request');
      }
    } catch (e) {
      ok = false;
      error = e.message;
    }
    post({ kind: 'res', id, ok, payload: result, error });
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.channel !== CHANNEL) return;
    if (data.kind === 'res' && data.nonce === nonce) {
      const entry = pending.get(data.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(data.id);
      if (data.ok) entry.resolve(data.payload);
      else entry.reject(new Error(data.error || 'bridge error'));
    } else if (data.kind === 'req' && typeof data.id === 'string' && data.nonce === nonce) {
      // 扩展经隔离世界转来的页面命令用字符串编号。本脚本自己发出的请求是数字编号，
      // 由隔离世界处理，不能在这里应答
      void answer(data);
    } else if (data.kind === 'event') {
      if (data.type === 'iso:ready') {
        // 隔离世界可能晚于本脚本启动；它的通知不带 nonce，回应只会触发一次读取
        void hello();
      } else if (data.type === 'settings:changed' && data.nonce === nonce && ready) {
        adopt(data.payload?.values || {}, true);
      }
    }
  });

  hello();
  const startedAt = Date.now();
  const retry = setInterval(() => {
    if (connected || Date.now() - startedAt > GIVE_UP_AFTER) clearInterval(retry);
    else void hello();
  }, 500);
  setTimeout(() => {
    if (ready) return;
    // 连不上设置时停用自动展开，避免违背用户此前保存的设置
    timedOut = true;
    values.set('BCE_ENABLED', false);
    ready = true;
    resolveReady(false);
    console.warn(tag, '未能连接扩展设置：本次不自动展开，评论工具不保存到记录库');
  }, READY_TIMEOUT);

  window.GM_getValue = (key, fallback) => {
    if (!own(key)) return fallback;
    return ready && values.has(key) ? values.get(key) : fallback;
  };

  window.GM_setValue = (key, value) => {
    if (value === undefined) return Promise.resolve();
    if (!own(key)) return Promise.reject(new Error('forbidden key'));
    const previous = values.get(key);
    if (ready) store(key, value, false);
    return request('settings:set', { key, value }).catch((error) => {
      // 写入失败时回到最后一个已确认值，并让页面重新应用它。
      if (ready) store(key, previous, true);
      throw error;
    });
  };

  // 扩展模式不提供记录库的列举、删除和剪贴板能力。共享脚本据此把「保存到本地记录」
  // 改为交给扩展工作台；油猴模式仍由脚本管理器提供这些接口。
  window.GM_registerMenuCommand = (title, run) => {
    if (typeof run !== 'function') throw new TypeError('menu handler must be a function');
    const menuId = String(++menuSeq);
    menus.set(menuId, { title: String(title), run });
    return menuId;
  };

  window.GM_unregisterMenuCommand = (menuId) => {
    menus.delete(String(menuId));
  };

  window.GM_addValueChangeListener = (key, listener) => {
    if (!own(key) || typeof listener !== 'function') throw new TypeError('invalid change listener');
    const id = String(++listenerSeq);
    if (!listeners.has(key)) listeners.set(key, new Map());
    listeners.get(key).set(id, listener);
    return id;
  };

  window.GM_removeValueChangeListener = (id) => {
    for (const map of listeners.values()) map.delete(String(id));
  };
})();

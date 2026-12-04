// 页面世界：为 bilibili-comment-expander.user.js 提供 GM_* 接口。
//
// 脚本要读取 B 站评论组件的实例属性（list、user、getList 等），这些只在页面的主世界里可见，
// 所以脚本本身作为 world: "MAIN" 的内容脚本运行。扩展存储、剪贴板和弹窗通信属于隔离世界
// （isolated-bridge.js），两边通过当前页面的 window 消息桥接。
(() => {
  'use strict';
  if (window.__BCE_MAIN_BRIDGE__) return;
  window.__BCE_MAIN_BRIDGE__ = true;

  const CHANNEL = 'BCE_EXT_BRIDGE_V1';
  const PREFIX = 'BCE_';
  const RECORD_PREFIX = 'BCE_RECORD_';
  const READY_TIMEOUT = 4000; // 存储一直连不上时不再等待
  const GIVE_UP_AFTER = 30000; // 之后不再重试握手
  const tag = '[B站评论展开/扩展]';
  const own = (key) => typeof key === 'string' && key.startsWith(PREFIX);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const nonce = crypto.randomUUID();
  const values = new Map(); // 扩展存储中 BCE_ 前缀键的快照
  const pending = new Map();
  const menus = new Map();
  const listeners = new Map(); // 存储键 → Map(监听器 ID → 回调)
  let menuSeq = 0;
  let listenerSeq = 0;
  let requestSeq = 0;
  let ready = false;
  let connected = false;
  let resolveReady;
  // 脚本启动前等待它：true 表示已读到扩展存储，false 表示存储不可用（此时不自动展开）
  window.BCE_storageReady = new Promise((resolve) => { resolveReady = resolve; });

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
    for (const [key, value] of Object.entries(snapshot || {})) {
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
      // 首次读取只填充快照；之后成功的重试按「存储变更」通知脚本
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
      // 弹窗经隔离世界转来的请求用字符串编号。本脚本自己发出的请求也会回声到这里，
      // 它们是数字编号，由隔离世界处理，不能在这里应答
      void answer(data);
    } else if (data.kind === 'event') {
      if (data.type === 'iso:ready') {
        // 隔离世界可能晚于本脚本启动；它的通知不带 nonce，回应只会触发一次读取
        void hello();
      } else if (data.type === 'storage:changed' && data.nonce === nonce && ready) {
        const { key, value } = data.payload || {};
        if (own(key)) store(key, value, true);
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
    // 连不上扩展存储时停用自动展开，避免违背用户此前保存的设置
    values.set('BCE_ENABLED', false);
    ready = true;
    resolveReady(false);
    console.warn(tag, '未能连接扩展存储：本次不自动展开，本地记录不可用');
  }, READY_TIMEOUT);

  window.GM_getValue = (key, fallback) => {
    if (!own(key)) return fallback;
    // 设置键同步读取快照；本地记录总是向扩展存储取最新值（调用方会 await）
    if (key.startsWith(RECORD_PREFIX)) {
      return request('storage:get', { key }).then(({ value }) => (value === undefined ? fallback : value));
    }
    return ready && values.has(key) ? values.get(key) : fallback;
  };

  window.GM_setValue = (key, value) => {
    if (!own(key)) return Promise.reject(new Error('forbidden key'));
    if (value === undefined) return Promise.resolve();
    if (ready) store(key, value, false);
    return request('storage:set', { key, value });
  };

  window.GM_deleteValue = (key) => {
    if (!own(key)) return Promise.reject(new Error('forbidden key'));
    return request('storage:delete', { key }).then(() => values.delete(key));
  };

  window.GM_listValues = () => request('storage:list').then(({ keys }) => keys);

  window.GM_setClipboard = (text) => request('clipboard', { text: String(text) });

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

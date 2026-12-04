const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const zlib = require('node:zlib');
const { webcrypto } = require('node:crypto');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
// vm ???????????? realm ??????????????
const plain = (value) => JSON.parse(JSON.stringify(value));
const loadGlobals = (file, extras = {}) => {
  const context = vm.createContext({ console, ...extras });
  vm.runInContext(read(file), context);
  return context;
};

const manifest = JSON.parse(read('manifest.json'));
const userscript = read('bilibili-comment-expander.user.js');

// 在隔离的上下文里加载脚本本体，取出常量并收集它登记的菜单标题
function scriptFacts() {
  const titles = [];
  const context = vm.createContext({
    console, TextEncoder, location: { href: 'https://www.bilibili.com/video/BVtest' }, titles, window: {},
    document: { readyState: 'loading', addEventListener() {} },
    GM_registerMenuCommand: (title) => (titles.push(title), String(titles.length)),
    GM_unregisterMenuCommand: () => {},
  });
  vm.runInContext(userscript.replace('  function launch() {', `
    globalThis.facts = { OPTION_RANGES, DEFAULT_OPTIONS, PRESETS, registerMenus, state, titles };
  function launch() {`), context);
  const { facts } = context;
  facts.registerMenus();
  facts.state.paused = true;
  facts.state.debug = true;
  facts.registerMenus();
  return facts;
}

test('manifest mirrors the userscript header and references existing files', () => {
  const match = [...userscript.matchAll(/^\/\/ @match\s+(\S+)/gm)].map(([, pattern]) => pattern);
  assert.equal(match.length, 10);
  assert.equal(manifest.version, userscript.match(/^\/\/ @version\s+(\S+)/m)[1]);
  for (const entry of manifest.content_scripts) assert.deepEqual(entry.matches, match);
  // host_permissions 在 Chromium 中按主机生效，路径会被忽略；这里保留主机级范围。
  assert.deepEqual([...manifest.host_permissions].sort(), ['*://space.bilibili.com/*', '*://t.bilibili.com/*', '*://www.bilibili.com/*']);
  // 脚本读取评论组件的实例属性，必须整体运行在页面世界，且桥接脚本先于它加载
  const main = manifest.content_scripts.find((entry) => entry.world === 'MAIN');
  assert.deepEqual(main.js, ['extension/main-bridge.js', 'bilibili-comment-expander.user.js']);
  assert.equal(main.all_frames, undefined, 'userscript declares @noframes');
  assert.equal(main.run_at, 'document_idle');
  assert.ok(manifest.content_scripts.some((entry) => entry.js.includes('extension/isolated-bridge.js')));
  assert.equal(manifest.background?.service_worker, 'extension/service-worker.js');
  const files = [
    ...manifest.content_scripts.flatMap((entry) => entry.js),
    manifest.action.default_popup,
    manifest.options_ui.page,
    manifest.background.service_worker,
    ...Object.values(manifest.icons),
  ];
  for (const file of files) assert.ok(fs.existsSync(path.join(root, file)), file);
  for (const page of [manifest.action.default_popup, manifest.options_ui.page, 'extension/tools.html']) {
    for (const [, ref] of read(page).matchAll(/(?:src|href)="([^"]+)"/g)) {
      if (/^(?:https?:|#)/.test(ref)) continue;
      assert.ok(fs.existsSync(path.join(root, path.dirname(page), ref)), `${page} -> ${ref}`);
    }
  }
});

test('option schema and popup command table stay in step with the script', () => {
  const facts = scriptFacts();
  const schema = plain(loadGlobals('extension/options-schema.js').BCE_OPTION_SCHEMA);
  assert.deepEqual(schema.ranges, plain(facts.OPTION_RANGES));
  assert.deepEqual(schema.presets, plain(facts.PRESETS));
  const { version, ...rest } = plain(facts.DEFAULT_OPTIONS);
  assert.deepEqual(schema.defaults, { ...rest, version });
  assert.deepEqual([...schema.integers].sort(), Object.keys(facts.OPTION_RANGES).filter((key) => key !== 'viewportMargin').sort());

  const commands = loadGlobals('extension/commands.js').BCE_COMMANDS;
  const { normalizeTitle } = loadGlobals('extension/ui.js').BCE_UI;
  const known = new Set([...Object.keys(commands.actions), ...commands.pauseTitles, ...commands.stored.map((item) => item.menuTitle)]);
  const titles = new Set(facts.titles.map(normalizeTitle));
  assert.ok(titles.size >= 13, 'both states of every stateful command are collected');
  for (const title of titles) assert.ok(known.has(title), `popup has no presentation for menu "${title}"`);
  assert.equal(normalizeTitle('✅ 自动展开楼中楼'), '自动展开楼中楼');
  assert.equal(normalizeTitle('🐞 切换调试日志'), '切换调试日志');
  assert.equal(normalizeTitle('💬 评论工具：搜索与本地记录'), '评论工具：搜索与本地记录');
});

test('icons are valid RGBA PNGs at the declared sizes', () => {
  for (const [size, file] of Object.entries(manifest.icons)) {
    const png = fs.readFileSync(path.join(root, file));
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', file);
    assert.equal(png.readUInt32BE(16), Number(size), `${file} width`);
    assert.equal(png.readUInt32BE(20), Number(size), `${file} height`);
    assert.equal(png[24], 8, 'bit depth');
    assert.equal(png[25], 6, 'RGBA');
    let offset = 8;
    let pixels = null;
    while (offset < png.length) {
      const length = png.readUInt32BE(offset);
      const type = png.toString('ascii', offset + 4, offset + 8);
      if (type === 'IDAT') pixels = zlib.inflateSync(png.subarray(offset + 8, offset + 8 + length));
      offset += length + 12;
    }
    assert.equal(pixels.length, (Number(size) * 4 + 1) * Number(size), `${file} pixel data`);
    const visible = pixels.filter((byte, index) => index % 4 === 3 && byte > 200).length;
    assert.ok(visible > Number(size) ** 2 * 0.5, `${file} is not blank`);
  }
});

// 两个世界的集成：页面世界（main-bridge.js）与隔离世界（isolated-bridge.js）通过模拟的 window 消息相连
function harness() {
  const store = new Map();
  const storageListeners = [];
  const runtimeListeners = [];
  const clipboard = [];
  const queue = [];
  const worlds = {};
  const timers = (() => {
    let now = 0;
    let seq = 0;
    const tasks = new Map();
    const add = (fn, delay, repeat) => {
      tasks.set(++seq, { fn, at: now + delay, delay, repeat });
      return seq;
    };
    return {
      setTimeout: (fn, delay) => add(fn, delay, false),
      setInterval: (fn, delay) => add(fn, delay, true),
      clearTimeout: (id) => tasks.delete(id),
      clearInterval: (id) => tasks.delete(id),
      async advance(ms) {
        const end = now + ms;
        for (;;) {
          const next = [...tasks].filter(([, task]) => task.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
          if (!next) break;
          now = next[1].at;
          if (next[1].repeat) next[1].at += next[1].delay;
          else tasks.delete(next[0]);
          next[1].fn();
          await settle();
        }
        now = end;
      },
    };
  })();

  function world(name, extras) {
    const listeners = new Set();
    const context = vm.createContext({
      location: { origin: 'https://www.bilibili.com' }, console: { log() {}, warn() {}, info() {} },
      crypto: webcrypto, Date, ...timers, ...extras,
    });
    // 浏览器里 window 就是全局对象本身（vm 内部看到的 globalThis 是代理，须从内部取出）
    const global = vm.runInContext('globalThis', context);
    context.window = global;
    context.addEventListener = (type, listener) => { if (type === 'message') listeners.add(listener); };
    context.postMessage = (data) => queue.push(data);
    worlds[name] = { context, global, listeners };
  }

  async function settle() {
    await new Promise((resolve) => setImmediate(resolve));
  }
  async function flush(rounds = 6) {
    for (let i = 0; i < rounds; i++) {
      // 与 window.postMessage 一致：同一条消息投递给同一窗口的所有世界，包括发送方自己
      for (const data of queue.splice(0)) {
        for (const name of ['iso', 'main']) deliver(name, data);
      }
      await settle();
    }
  }
  function deliver(to, data) {
    const target = worlds[to];
    for (const listener of target.listeners) listener({ source: target.global, data: structuredClone(data) });
  }

  const SETTING_KEYS = ['BCE_ENABLED', 'BCE_ALL_PAGES', 'BCE_AUTOSCROLL', 'BCE_OPTIONS', 'BCE_AUTO_SUBMIT'];
  const settings = () => Object.fromEntries([...store].filter(([key]) => SETTING_KEYS.includes(key)).map(([key, value]) => [key, structuredClone(value)]));
  // 模拟扩展 service worker 的最小契约：只返回设置，记录正文从不进入页面消息。
  function pushSettingsChanged() {
    for (const listener of runtimeListeners) listener({ type: 'BCE_SETTINGS_CHANGED' }, { id: 'test-extension' }, () => {});
  }
  const serviceWorker = {
    async sendMessage(message) {
      switch (message?.type) {
        case 'BCE_GET_SETTINGS':
          return { ok: true, payload: settings() };
        case 'BCE_PATCH_SETTINGS': {
          const changes = {};
          for (const [key, value] of Object.entries(message.patch || {})) {
            if (!SETTING_KEYS.includes(key)) return { ok: false, error: 'forbidden key' };
            if (JSON.stringify(store.get(key)) === JSON.stringify(value)) continue;
            changes[key] = { oldValue: store.get(key), newValue: structuredClone(value) };
            store.set(key, structuredClone(value));
          }
          if (Object.keys(changes).length) {
            for (const listener of storageListeners) await listener(changes, 'local');
            pushSettingsChanged();
          }
          return { ok: true, payload: { changed: Object.keys(changes) } };
        }
        case 'BCE_CAPTURE_DRAFT':
          return { ok: false, error: 'no draft' };
        default:
          return { ok: false, error: 'unknown request' };
      }
    },
  };

  world('main');
  world('iso', {
    chrome: {
      storage: {
        local: {
          async get(keys) {
            if (keys == null) return Object.fromEntries(store);
            const wanted = typeof keys === 'string' ? [keys] : keys;
            return Object.fromEntries(wanted.filter((key) => store.has(key)).map((key) => [key, structuredClone(store.get(key))]));
          },
          async set(items) {
            const changes = {};
            for (const [key, value] of Object.entries(items)) {
              if (JSON.stringify(store.get(key)) === JSON.stringify(value)) continue;
              changes[key] = { oldValue: store.get(key), newValue: structuredClone(value) };
              store.set(key, structuredClone(value));
            }
            if (Object.keys(changes).length) {
              for (const listener of storageListeners) await listener(changes, 'local');
              pushSettingsChanged();
            }
          },
          async remove(key) {
            if (store.delete(key)) {
              for (const listener of storageListeners) await listener({ [key]: { oldValue: undefined, newValue: undefined } }, 'local');
              pushSettingsChanged();
            }
          },
        },
        onChanged: { addListener: (listener) => storageListeners.push(listener) },
      },
      runtime: {
        id: 'test-extension',
        onMessage: { addListener: (listener) => runtimeListeners.push(listener) },
        sendMessage: (message) => serviceWorker.sendMessage(message),
      },
    },
    navigator: { clipboard: { writeText: async (text) => clipboard.push(text) } },
  });

  // 消息只在 flush() 时投递：等待一个请求期间持续泵送
  async function until(promise) {
    let done = false;
    // 另一个 realm 的 Promise 要同步挂上处理器，否则会被判为未处理的拒绝
    promise.then(() => { done = true; }, () => { done = true; });
    for (let round = 0; round < 40 && !done; round++) await flush(1);
    return promise;
  }

  return {
    store, clipboard, timers, worlds, flush, until,
    main: worlds.main.context,
    load(order = ['iso', 'main']) {
      for (const name of order) vm.runInContext(read(`extension/${name === 'main' ? 'main-bridge' : 'isolated-bridge'}.js`), worlds[name].context);
    },
    // 模拟页面脚本直接向某个世界投递消息
    inject(name, data) {
      deliver(name, data);
    },
    // 模拟弹窗经 chrome.tabs.sendMessage 发来的请求
    async popupMessage(message) {
      let done = false;
      const answer = new Promise((resolve) => {
        const keep = runtimeListeners[0](message, { id: 'test-extension' }, (value) => { done = true; resolve(value); });
        assert.equal(keep, true, 'listener keeps the message channel open');
      });
      await flush();
      if (!done) {
        // 监听器同步回复时不会经过消息队列
        await Promise.resolve();
      }
      return done ? answer : { ok: false, error: 'no response' };
    },
  };
}

test('the stored settings are available before the script starts, in either load order', async () => {
  for (const order of [['iso', 'main'], ['main', 'iso']]) {
    const h = harness();
    h.store.set('BCE_ENABLED', false);
    h.store.set('SECRET', 'not ours');
    h.load(order);
    let state = 'pending';
    h.main.BCE_storageReady.then((value) => { state = value; }, () => { state = 'rejected'; });
    await h.flush();
    assert.equal(state, true);
    assert.equal(h.main.GM_getValue('BCE_ENABLED', true), false);
    assert.equal(h.main.GM_getValue('BCE_MISSING', 'fallback'), 'fallback');
    assert.equal(h.main.GM_getValue('SECRET', null), null, 'keys outside the BCE_ prefix are invisible');
  }
});

test('writes reach extension storage, echo other tabs, and never leave the BCE_ prefix', async () => {
  const h = harness();
  h.load();
  await h.flush();
  const seen = [];
  h.main.GM_addValueChangeListener('BCE_ENABLED', (key, previous, value, remote) => seen.push([key, value, remote]));
  await h.until(h.main.GM_setValue('BCE_ENABLED', false));
  assert.equal(h.store.get('BCE_ENABLED'), false);
  await assert.rejects(h.until(h.main.GM_setValue('SECRET', 1)), /forbidden/);
  assert.equal(typeof h.main.GM_deleteValue, 'undefined');
  assert.equal(typeof h.main.GM_listValues, 'undefined');
  assert.equal(h.store.has('SECRET'), false);
  await h.until(h.main.GM_setValue('BCE_ENABLED', true));
  await h.flush();
  // 自己写入：一次本地回声；随后存储未变，不再重复通知
  assert.deepEqual(seen.filter(([, , remote]) => !remote).length, 2);
  // 选项页在别处改了设置：页面世界收到 remote 通知并更新快照
  const options = { enabled: false };
  await h.worlds.iso.context.chrome.storage.local.set({ BCE_ENABLED: options.enabled });
  await h.flush();
  assert.deepEqual(seen.at(-1), ['BCE_ENABLED', false, true]);
  assert.equal(h.main.GM_getValue('BCE_ENABLED', true), false);
});

test('the page bridge cannot read, write, list or delete saved records', async () => {
  const h = harness();
  const key = `BCE_RECORD_${webcrypto.randomUUID()}`;
  h.store.set(key, { schemaVersion: 1, id: key.slice('BCE_RECORD_'.length), title: 'secret', comments: [{ text: '不应进入页面' }] });
  h.load();
  await h.flush();
  assert.equal(await h.until(h.main.BCE_storageReady), true);
  assert.equal(h.main.GM_getValue(key, null), null, 'record bodies are not in the page snapshot');
  await assert.rejects(h.main.GM_setValue(key, { text: 'spoof' }), /forbidden/);
  assert.equal(typeof h.main.GM_deleteValue, 'undefined');
  assert.equal(typeof h.main.GM_listValues, 'undefined');
  assert.equal(typeof h.main.GM_setClipboard, 'undefined');
  assert.equal(h.store.get(key).comments[0].text, '不应进入页面');
});

test('the popup lists and runs page menu commands through the isolated world', async () => {
  const h = harness();
  h.load();
  await h.flush();
  let runs = 0;
  const menuId = h.main.GM_registerMenuCommand('✅ 自动展开楼中楼', () => { runs++; });
  const listed = await h.popupMessage({ type: 'BCE_MENUS' });
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.payload.menus, [{ menuId, title: '✅ 自动展开楼中楼' }]);
  assert.equal((await h.popupMessage({ type: 'BCE_RUN', menuId })).ok, true);
  assert.equal(runs, 1);
  h.main.GM_unregisterMenuCommand(menuId);
  assert.equal((await h.popupMessage({ type: 'BCE_RUN', menuId })).ok, false);
  assert.equal((await h.popupMessage({ type: 'BCE_MENUS' })).payload.menus.length, 0);
  assert.throws(() => h.main.GM_registerMenuCommand('标题', null), (error) => error.name === 'TypeError');
});

test('clipboard requests are not exposed to the page world', async () => {
  const h = harness();
  h.load();
  await h.flush();
  assert.equal(typeof h.main.GM_setClipboard, 'undefined');
  const before = h.clipboard.length;
  h.inject('iso', { channel: 'BCE_EXT_BRIDGE_V1', kind: 'req', nonce: 'attacker-nonce', id: 7, type: 'clipboard', payload: { text: 'secret' } });
  await h.flush();
  assert.equal(h.clipboard.length, before);
});

test('spoofed messages cannot reach keys outside the BCE_ prefix', async () => {
  const h = harness();
  h.load();
  await h.flush();
  const channel = 'BCE_EXT_BRIDGE_V1';
  for (const [type, payload] of [['storage:set', { key: 'SECRET', value: 'x' }], ['storage:get', { key: 'SECRET' }],
    ['storage:delete', { key: 'SECRET' }], ['storage:list', {}]]) {
    const answers = [];
    h.worlds.iso.context.postMessage = (data) => answers.push(data);
    h.inject('iso', { channel, kind: 'req', nonce: 'attacker-nonce', id: 1, type, payload });
    await h.flush();
    if (type === 'storage:set' || type === 'storage:get' || type === 'storage:delete') {
      assert.equal(answers.at(-1).ok, false, type);
    }
  }
  assert.equal(h.store.has('SECRET'), false);
});

test('without the isolated world the script starts with auto-expansion switched off', async () => {
  const h = harness();
  h.load(['main']);
  let state = 'pending';
  h.main.BCE_storageReady.then((value) => { state = value; }, () => { state = 'rejected'; });
  await h.flush();
  assert.equal(state, 'pending', 'still waiting for storage');
  await h.timers.advance(4100);
  assert.equal(state, false);
  assert.equal(h.main.GM_getValue('BCE_ENABLED', true), false, 'fail closed');
  assert.equal(h.main.GM_getValue('BCE_ALL_PAGES', false), false);
  assert.equal(typeof h.main.GM_listValues, 'undefined');
  assert.equal(typeof h.main.GM_setClipboard, 'undefined');
});

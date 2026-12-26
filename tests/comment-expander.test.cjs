const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'bilibili-comment-expander.user.js'), 'utf8');
const entry = '  function launch() {';
assert.ok(source.includes(entry));
const script = new vm.Script(source.replace(entry, `
  globalThis.api = { state, scan, scheduleScan, maybeDispatchPage, buildReport, registerMenus,
    queueVisibleThread, queueThread, cancelThreadPages, trackManualInteraction, retryFailed, syncLocation, validateOptions,
    refreshCommentTools, commentContexts, searchTerms, findComments, parseUid, commentAuthors,
    recordScope, makeCommentRecord, saveCommentRecord, listCommentRecords, deleteInvalidRecords, recordExport,
    watchStoredSettings, setEnabled, setOptions, OPTION_RANGES, DEFAULT_OPTIONS, PRESETS };
${entry}`));

function fixture(saved = {}, sharedRecords = new Map(), hooks = {}) {
  let time = 0;
  let nextTimer = 0;
  const timers = new Map();
  const calls = [];
  const menus = [];
  const messages = [];
  const rows = [];
  const location = { href: 'https://www.bilibili.com/video/BVprivate?p=1&vd_source=tracking' };
  const metadata = [];
  const domListeners = [];
  const valueListeners = [];
  const writes = [];
  const document = { readyState: 'loading', hidden: false, addEventListener(type, handler) { domListeners.push({ type, handler }); },
    querySelectorAll: (selector) => selector === 'bili-comments' ? hosts : metadata };
  const window = { innerHeight: 900, innerWidth: 1200, getComputedStyle: (el) => el.style ?? {} };
  const host = {
    isConnected: true,
    getAttribute: () => '{"oid":"private-host-id"}',
    shadowRoot: {
      querySelector: () => null,
      querySelectorAll: () => rows.map((row) => row.thread),
      querySelector: () => rows[0]?.thread,
    },
  };
  const hosts = [host];
  const context = vm.createContext({
    document, window, URL, URLSearchParams, location, TextEncoder, crypto: require('node:crypto').webcrypto,
    performance: { now: () => time },
    console: { log: (...args) => messages.push(args), info: (...args) => messages.push(args) },
    GM_getValue: (key, fallback) => {
      if (hooks.getError?.(key)) throw new Error('storage read failed');
      return sharedRecords.get(key) ?? saved[key] ?? fallback;
    },
    GM_setValue: (key, value) => { writes.push(key); sharedRecords.set(key, structuredClone(value)); },
    GM_listValues: () => [...sharedRecords.keys()],
    GM_deleteValue: (key) => sharedRecords.delete(key),
    GM_registerMenuCommand: (title, handler) => menus.push({ title, handler }),
    GM_addValueChangeListener: (key, listener) => valueListeners.push({ key, listener }),
    BCE_storageReady: hooks.storageReady,
    setTimeout(callback, delay) {
      assert.ok(Number.isFinite(delay));
      timers.set(++nextTimer, { callback, due: time + delay });
      return nextTimer;
    },
    clearTimeout: (id) => timers.delete(id),
  });
  script.runInContext(context);
  const { api } = context;
  api.state.pageKey = 'https://www.bilibili.com/video/BVprivate?p=1';

  function row(name, top = 50) {
    const r = {
      name, top, root: name, isConnected: true, user: {}, button: true, currentPage: 1, totalPage: 1,
      list: [{ rpid_str: `${name}-preview` }], showSpinner: false, showPagination: false,
      localName: 'bili-comment-replies-renderer',
      getRootNode: () => ({}),
      getBoundingClientRect: () => ({ width: 800, height: 100, top: r.top, bottom: r.top + 100 }),
      shadowRoot: { querySelector: () => r.button ? { click: () => r.open() } : null, querySelectorAll: () => [] },
      handleViewMore() { assert.fail('first expansion must use the native button'); },
      open() {
        calls.push({ name, page: 1, time });
        r.button = false;
        r.showSpinner = true;
      },
      getList() { r.open(); },
      finish(page = 1) {
        r.currentPage = page;
        r.list = [{ rpid_str: `${name}-${page}` }];
        r.showSpinner = false;
        r.showPagination = r.totalPage > 1;
      },
      handleChangePage({ idx }) {
        r.currentPage = idx + 1;
        calls.push({ name, page: r.currentPage, time });
        r.showSpinner = true;
      },
    };
    r.thread = { shadowRoot: { querySelector: (selector) => selector.startsWith('bili-comment-renderer') ? r.topRenderer : r } };
    rows.push(r);
    return r;
  }

  async function advance(end) {
    for (let i = 0; i < 250; i++) {
      const next = [...timers].sort((a, b) => a[1].due - b[1].due)[0];
      if (!next || next[1].due > end) {
        time = end;
        return;
      }
      timers.delete(next[0]);
      time = next[1].due;
      next[1].callback();
      for (let j = 0; j < 5; j++) await Promise.resolve();
    }
    assert.fail('scheduler failed to become idle');
  }

  function enableTwoSlots() {
    api.state.options = { ...api.state.options, preset: 'custom', triggerGap: 300, maxInFlight: 2 };
  }

  return { api, row, rows, calls, menus, messages, location, document, advance, enableTwoSlots, host, hosts, metadata,
    domListeners, valueListeners, writes, saved };
}

test('an exhausted budget skips candidate layout and drops stale failures', () => {
  const f = fixture();
  f.api.state.stats.dispatched = f.api.state.options.pageBudget;
  f.api.state.stats.failed = 1;
  const row = f.row('idle');
  let reads = 0;
  row.getBoundingClientRect = () => { reads++; return { top: 0, bottom: 10 }; };
  f.api.scan();
  assert.equal(reads, 0);
  assert.equal(f.api.state.stats.failed, 0);
});

test('removing in-flight rows releases their slots without waiting for timeout', async () => {
  const f = fixture();
  f.enableTwoSlots();
  const a = f.row('a');
  const b = f.row('b');
  f.api.scan();
  await f.advance(300);
  a.isConnected = b.isConnected = false;
  f.rows.length = 0;
  f.row('next');
  await f.advance(600);
  assert.deepEqual(f.calls.map(({ name }) => name), ['a', 'b', 'next']);
  assert.equal(f.api.buildReport().queue.inFlight, 1);
});

test('settles both responses when a candidate has been inserted before them', async () => {
  const f = fixture();
  f.enableTwoSlots();
  const a = f.row('a');
  const b = f.row('b');
  f.api.scan();
  await f.advance(300);
  a.finish();
  b.finish();
  const next = f.row('next');
  f.rows.unshift(f.rows.pop());
  await f.advance(600);
  assert.equal(f.api.state.stats.expanded, 2);
  assert.equal(f.calls.at(-1).name, next.name);
});

test('a long retry cannot overwrite an immediate wakeup', async () => {
  const f = fixture();
  f.row('ready');
  f.api.scheduleScan(0);
  f.api.scheduleScan(6000);
  await f.advance(0);
  assert.equal(f.calls.length, 1);
});

test('a late same-length response is recognized even after leaving the viewport', async () => {
  const f = fixture();
  const r = f.row('late');
  f.api.scan();
  await f.advance(8100);
  r.top = 5000;
  r.finish();
  f.api.scan();
  assert.equal(f.api.state.stats.expanded, 1);
  await f.advance(12000);
  assert.equal(f.calls.length, 1);
});

test('site navigation clears old row state but tracking rewrites preserve it', async () => {
  const f = fixture();
  const r = f.row('reused');
  f.api.scan();
  r.finish();
  await f.advance(150);
  r.button = true;
  f.location.href += '&spm_id_from=another';
  await f.advance(500);
  f.api.scan();
  assert.equal(f.calls.length, 1);
  assert.equal(f.api.state.rewrites, 1);
  f.location.href = 'https://www.bilibili.com/video/BVprivate?p=2';
  // 真正的切页会换成新的评论对象；复用宿主但身份变化时才允许继续派发。
  f.host.getAttribute = () => '{"oid":"private-host-id-2"}';
  f.api.scan();
  assert.equal(f.calls.length, 2);
  assert.equal(f.api.buildReport().sessionStats.expanded, 1);
});

test('navigation waits for the old comment host to leave before dispatching again', async () => {
  const f = fixture();
  const r = f.row('old');
  f.api.scan();
  r.finish();
  await f.advance(500);
  r.button = true;
  f.location.href = 'https://www.bilibili.com/video/BVother';
  f.api.scan();
  assert.equal(f.calls.length, 1, '旧宿主在过渡期不接收新派发');
  await f.advance(5600);
  f.api.scan();
  assert.equal(f.calls.length, 2, '超时后仍挂载的旧宿主可以恢复处理');
});

test('changing host identity does not dispatch a reply row still tied to the old content', async () => {
  const f = fixture();
  f.host.getAttribute = () => '1,501';
  const r = f.row('old');
  r.oid = '501';
  f.api.scan();
  r.finish();
  await f.advance(500);

  f.location.href = 'https://www.bilibili.com/video/BVother';
  f.host.getAttribute = () => '1,502';
  r.button = true;
  f.api.scan();
  assert.equal(f.calls.length, 1);
  assert.equal(f.api.state.stats.dispatched, 0);

  r.oid = '502';
  f.api.scan();
  assert.equal(f.calls.length, 2);
});

test('a still-mounted old host is retired once a new host appears', async () => {
  const f = fixture();
  const r = f.row('old');
  f.api.scan();
  r.finish();
  await f.advance(500);
  r.button = true;
  f.location.href = 'https://www.bilibili.com/video/BVother';
  f.hosts.push({
    isConnected: true,
    getAttribute: () => '{"oid":"new-content"}',
    shadowRoot: { querySelector: () => null, querySelectorAll: () => [] },
  });
  f.api.scan();
  await f.advance(5600);
  f.api.scan();
  assert.equal(f.calls.length, 1, '新宿主出现后旧宿主不会再被超时恢复');
});

test('reused reply renderer starts fresh when the root ID changes without navigation', async () => {
  const f = fixture();
  const r = f.row('reused');
  f.api.scan();
  r.finish();
  await f.advance(500);
  r.root = 'different';
  r.button = true;
  f.api.scan();
  assert.equal(f.calls.length, 2);
});

test('visible rows take priority and a zero margin excludes offscreen rows', async () => {
  const f = fixture();
  f.api.state.options.viewportMargin = 0;
  f.row('offscreen', 901);
  const visible = f.row('visible');
  f.api.scan();
  visible.finish();
  await f.advance(3000);
  assert.deepEqual(f.calls.map(({ name }) => name), ['visible']);
});

test('the visible row nearest the effective viewport center is dispatched first', () => {
  const f = fixture();
  f.row('edge', 0);
  f.row('center', 400);
  f.api.scan();
  assert.equal(f.calls[0].name, 'center');
});

test('the effective viewport is clipped by an internal scroll container', () => {
  const f = fixture();
  f.api.state.options.viewportMargin = 0;
  const r = f.row('clipped', 300);
  r.parentElement = { style: { overflowY: 'auto' }, getRootNode: () => ({}),
    getBoundingClientRect: () => ({ top: 50, bottom: 200 }) };
  f.api.scan();
  assert.equal(f.calls.length, 0);
  r.top = 120;
  f.api.scan();
  assert.equal(f.calls.length, 1);
});

test('catch-up can be disabled and never expands a skipped row', async () => {
  for (const catchUp of [false, true]) {
    const f = fixture();
    f.api.state.options.catchUp = catchUp;
    const a = f.row('first', 400);
    const b = f.row('visited', 100);
    f.row('skipped', 5000);
    f.api.scan();
    b.top = 6000;
    a.finish();
    await f.advance(700);
    assert.deepEqual(f.calls.map(({ name }) => name), catchUp ? ['first', 'visited'] : ['first']);
  }
});

test('a user click on a first-page control takes ownership of the row', async () => {
  const f = fixture();
  const r = f.row('manual');
  f.api.scan();
  f.api.trackManualInteraction({ isTrusted: true, composedPath: () => [{ id: 'pagination' }, r] });
  r.finish();
  r.button = true;
  await f.advance(2000);
  assert.equal(f.api.state.stats.expanded, 0);
  assert.equal(f.calls.length, 1);
});

function readyPager(f, total = 2) {
  const r = f.row('pager');
  r.button = false;
  r.totalPage = total;
  r.count = total;
  r.showPagination = true;
  return r;
}

test('over-cap pagination keeps the native pager and sends no requests', async () => {
  for (const total of [11, 12]) {
    const f = fixture();
    const r = readyPager(f, total);
    f.api.queueVisibleThread();
    await f.advance(2000);
    assert.equal(f.calls.length, 0);
    assert.equal(r.showPagination, true);
    assert.equal(f.api.state.stats.partial, 1);
  }
});

test('only page counts 2 through the configured cap start and complete pagination', async () => {
  for (const total of [1, 10]) {
    const f = fixture();
    const r = readyPager(f, total);
    f.api.queueVisibleThread();
    for (let page = 2; page <= total; page++) {
      const at = 500 * (page - 2);
      await f.advance(at);
      assert.equal(r.currentPage, page);
      r.finish(page);
      await f.advance(at + 150);
      assert.equal(r.showPagination, page !== total);
    }
    await f.advance(5000);
    assert.equal(f.calls.length, total - 1);
    assert.equal(f.api.state.stats.pagesMerged, total === 10 ? 1 : 0);
    assert.equal(r.list.length, total);
  }
});

test('single-thread paging shares the request gap and the in-flight limit', async () => {
  const f = fixture();
  f.enableTwoSlots();
  const a = f.row('a');
  const b = f.row('b');
  const pager = readyPager(f);
  f.api.scan();
  await f.advance(300);
  f.api.queueVisibleThread();
  await f.advance(600);
  assert.equal(f.calls.length, 2);
  a.finish();
  await f.advance(900);
  assert.equal(f.calls.at(-1).page, 2);
  assert.ok(f.calls.at(-1).time - f.calls[1].time >= 300);
  assert.equal(f.api.buildReport().queue.inFlight, 2);
  pager.finish(2);
  b.finish();
  await f.advance(1200);
  assert.equal(pager.showPagination, false);
  assert.equal(f.api.state.stats.pagesMerged, 1);
});

test('a specific floor can be queued for pagination', async () => {
  const f = fixture();
  const r = readyPager(f, 2);
  r.root = '4242';
  f.api.queueThread(r);
  await f.advance(0);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].page, 2);
  assert.equal(f.calls[0].name, 'pager');
});

test('paging rejects a different page and retains native controls', async () => {
  const f = fixture();
  const r = readyPager(f, 3);
  f.api.queueVisibleThread();
  await f.advance(0);
  r.finish(3);
  await f.advance(150);
  assert.equal(f.api.state.stats.pagesMerged, 0);
  assert.equal(r.showPagination, true);
  assert.equal(r.currentPage, 3);
});

test('a confirmed page failure restores the matching page and retries after backoff', async () => {
  const f = fixture();
  const r = readyPager(f);
  f.api.queueVisibleThread();
  await f.advance(0);
  r.showSpinner = false;
  await f.advance(300);
  assert.equal(r.currentPage, 1);
  await f.advance(2299);
  assert.equal(f.calls.length, 1);
  await f.advance(2300);
  assert.equal(f.calls.length, 2);
  r.finish(2);
  await f.advance(2450);
  assert.equal(f.api.state.stats.pagesMerged, 1);
});

test('stopping while pagination is in flight does not merge a late response or count a failure', async () => {
  const f = fixture();
  const r = readyPager(f);
  f.api.registerMenus();
  f.api.queueVisibleThread();
  await f.advance(0);
  f.menus.find(({ title }) => title.includes('暂停')).handler();
  r.finish(2);
  await f.advance(150);
  assert.equal(r.showPagination, true);
  assert.equal(r.currentPage, 2);
  assert.equal(r.list[0].rpid_str, 'pager-2');
  assert.equal(f.api.state.stats.pagesMerged, 0);
  assert.equal(f.api.state.stats.pagesFailed, 0);
});

test('cancelling one floor keeps its native pager and never requests the following page', async () => {
  const f = fixture();
  const r = readyPager(f, 3);
  f.api.queueThread(r);
  await f.advance(0);
  assert.equal(f.api.cancelThreadPages(r), true);
  await f.advance(150);
  assert.equal(f.api.buildReport().queue.inFlight, 0);
  r.finish(2);
  await f.advance(1000);
  assert.deepEqual(f.calls.map(({ page }) => page), [2]);
  assert.equal(r.showPagination, true);
});

test('rapidly toggling automatic pagination never lets an old page job commit', async () => {
  const f = fixture({ BCE_ALL_PAGES: true });
  const r = f.row('auto');
  r.totalPage = 2;
  r.count = 2;
  f.api.registerMenus();
  f.api.scan();
  r.finish();
  await f.advance(500);
  assert.equal(f.calls.at(-1).page, 2);
  const toggle = f.menus.find(({ title }) => title.includes('全部页'));
  toggle.handler();
  toggle.handler();
  r.finish(2);
  await f.advance(1200);
  assert.equal(f.api.state.loadAllPages, true);
  assert.equal(r.showPagination, true);
  assert.equal(f.api.state.stats.pagesMerged, 0);
  assert.equal(f.api.state.stats.pagesFailed, 0);
});

test('merge write failure is recorded and leaves the original page accessible', async () => {
  const f = fixture();
  const r = readyPager(f);
  Object.defineProperty(r, 'showPagination', {
    get: () => true,
    set: (value) => { if (!value) throw new Error('private error detail'); },
  });
  f.api.queueVisibleThread();
  await f.advance(0);
  r.finish(2);
  await f.advance(150);
  assert.equal(f.api.state.stats.pagesMerged, 0);
  assert.equal(f.api.state.stats.pagesFailed, 1);
  assert.equal(r.list.length, 1);
  assert.equal(r.showPagination, true);
  assert.match(JSON.stringify(f.api.buildReport()), /合并分页/);
  assert.doesNotMatch(JSON.stringify(f.api.buildReport()), /private error detail/);
});

test('a repeated page does not merge or hide the native pager', async () => {
  const f = fixture();
  const r = readyPager(f, 2);
  f.api.queueVisibleThread();
  await f.advance(0);
  // 第 2 页返回新数组，但内容仍是第 1 页的回复；不能据此推进页码。
  r.list = [{ rpid_str: 'pager-preview' }];
  r.currentPage = 2;
  r.showSpinner = false;
  await f.advance(150);
  assert.equal(f.api.state.stats.pagesMerged, 0);
  assert.equal(r.showPagination, true);
  assert.equal(r.list.length, 1);
});

test('novel replies do not hide the native pager when the expected count is unmet', async () => {
  const f = fixture();
  const r = readyPager(f, 2);
  r.count = 3;
  f.api.queueVisibleThread();
  await f.advance(0);
  r.finish(2);
  await f.advance(150);
  assert.equal(f.api.state.stats.pagesMerged, 0);
  assert.equal(r.showPagination, true);
});

test('a first page with the same reply IDs as the preview is confirmed once', async () => {
  const f = fixture();
  const r = f.row('same');
  f.api.scan();
  r.list = [...r.list];
  r.showSpinner = false;
  await f.advance(300);
  assert.equal(f.calls.length, 1);
  assert.equal(f.api.state.stats.expanded, 1);
});

test('request budget includes initial expansion and suppresses pagination over the remaining budget', async () => {
  const f = fixture();
  f.api.state.options.pageBudget = 1;
  f.row('one');
  const r = readyPager(f);
  f.api.scan();
  f.api.queueVisibleThread();
  await f.advance(1000);
  assert.equal(r.showPagination, true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.api.buildReport().queue.budgetRemaining, 0);
});

test('fallback menus register once, validate old settings and redact diagnostics', () => {
  const f = fixture({ BCE_ENABLED: 'false', BCE_ALL_PAGES: true,
    BCE_OPTIONS: { version: 1, preset: 'custom', triggerGap: 2, maxInFlight: 1.5, viewportMargin: 0 } });
  const r = f.row('private-row-id');
  r.user = undefined;
  assert.equal(f.api.state.enabled, true);
  assert.equal(f.api.state.loadAllPages, true);
  assert.equal(f.api.state.options.viewportMargin, 0);
  assert.equal(f.api.state.options.triggerGap, 500);
  assert.equal(f.api.state.options.maxInFlight, 1);
  f.api.registerMenus();
  const registrations = f.menus.length;
  f.menus[0].handler();
  assert.equal(f.menus.length, registrations);
  const exported = JSON.stringify(f.api.buildReport());
  assert.doesNotMatch(exported, /private|tracking|vd_source/);
  assert.match(exported, /"pageType":"video"/);
});

const payload = (id, text, options = {}) => ({
  rpid_str: String(id), content: { message: text }, mid_str: options.uid, member: { uname: options.name },
  root_str: options.root, parent_str: options.parent, oid_str: options.oid, type: 1, rcount: options.count,
});
const keys = (items) => Array.from(items, (item) => item.id);

test('keyword lookup reads roots and replies while disabled, preserves old pages, and deduplicates IDs', () => {
  const f = fixture({ BCE_ENABLED: false });
  const r = f.row('floor');
  r.topRenderer = { data: payload(101, 'ＦＰＳ 画质 很清楚', { count: 4 }) };
  r.list = [payload(102, '画质失真', { root: '101', parent: '101' })];
  f.api.refreshCommentTools();
  const [context] = f.api.commentContexts.values();
  const version = context.version;
  f.api.refreshCommentTools();
  assert.equal(context.version, version);
  r.list = [payload(102, '画质失真', { root: '101', parent: '101' }), payload(103, '新的评论', { root: '101' })];
  f.api.refreshCommentTools();
  r.list = [];
  f.api.refreshCommentTools();
  assert.deepEqual(keys(f.api.findComments(context, f.api.searchTerms('"画质 很清楚" fps'), 'all', null)), ['101']);
  assert.deepEqual(keys(f.api.findComments(context, f.api.searchTerms('画质'), 'reply', null)), ['102']);
  assert.deepEqual(keys(f.api.findComments(context, [], 'all', null)), ['101', '102', '103']);
  assert.equal(f.api.searchTerms('未闭合"'), null);
  assert.equal(f.calls.length, 0);
});

test('verified uploader and author filters use exact IDs and keep same-name identities separate', () => {
  const large = '9007199254740993';
  const f = fixture();
  f.metadata.push({ textContent: JSON.stringify({ '@type': 'VideoObject', url: f.location.href,
    author: { url: `https://space.bilibili.com/${large}` } }) });
  const r = f.row('authors');
  r.topRenderer = { data: payload(101, '原作者', { uid: large, name: '旧昵称' }) };
  r.list = [
    payload(102, '改名后的发言', { uid: large, name: '同名', root: '101' }),
    payload(103, '@同名', { uid: '8', name: '同名', root: '101' }),
    payload(104, '只有昵称', { name: '同名', root: '101' }),
  ];
  f.api.refreshCommentTools();
  const [context] = f.api.commentContexts.values();
  assert.equal(context.uploader, large);
  assert.equal(f.api.parseUid(`https://space.bilibili.com/${large}/dynamic`), large);
  assert.equal(f.api.parseUid(`https://space.bilibili.com.evil.example/${large}`), null);
  assert.deepEqual(keys(f.api.findComments(context, [], 'all', { uid: context.uploader })), ['101', '102']);
  assert.deepEqual(keys(f.api.findComments(context, [], 'all', { nickname: '同名' })), ['104']);
  assert.deepEqual([...f.api.commentAuthors(context).get(`uid:${large}`).names], ['旧昵称', '同名']);
});

test('in-place navigation waits for the new content and keeps matching tracking rewrites', () => {
  const f = fixture();
  let params = '1,501';
  f.host.getAttribute = () => params;
  const r = f.row('reused-host');
  r.topRenderer = { data: payload(101, '旧视频', { oid: '501' }) };
  f.api.refreshCommentTools();
  const [before] = f.api.commentContexts.values();
  f.location.href += '&from=tracking';
  f.api.refreshCommentTools();
  assert.equal([...f.api.commentContexts.values()][0], before);
  f.location.href = 'https://www.bilibili.com/video/BVother';
  f.api.refreshCommentTools();
  assert.equal(f.api.commentContexts.size, 0);
  params = '1,502';
  f.api.refreshCommentTools();
  assert.deepEqual(keys(f.api.findComments([...f.api.commentContexts.values()][0], [], 'all', null)), []);
  r.topRenderer.data = payload(201, '新视频', { oid: '502' });
  f.api.refreshCommentTools();
  assert.deepEqual(keys(f.api.findComments([...f.api.commentContexts.values()][0], [], 'all', null)), ['201']);
});

test('a stale floor preview cannot overwrite a current page reply after paging forward', () => {
  const f = fixture({ BCE_ENABLED: false });
  const r = f.row('floor');
  r.topRenderer = { data: { ...payload(101, 'root'), replies: [payload(102, 'old preview', { root: '101' })] } };
  r.list = [payload(102, 'new text', { root: '101' })];
  f.api.refreshCommentTools();
  const [context] = f.api.commentContexts.values();
  assert.equal(context.items.get('102').comment.text, 'new text');
  const version = context.version;
  f.api.refreshCommentTools();
  assert.equal(context.version, version, 'unchanged content must not bump the index version');
  r.list = [payload(103, 'next page', { root: '101' })];
  f.api.refreshCommentTools();
  assert.equal(context.items.get('102').comment.text, 'new text', 'preview must not overwrite current text');
});

test('an unchanged oversized cache stays stable and reports skipped entries', () => {
  const f = fixture({ BCE_ENABLED: false });
  const r = f.row('large');
  r.topRenderer = { data: payload(101, 'root') };
  r.list = Array.from({ length: 5050 }, (_, index) => payload(index + 102, 'same', { root: '101' }));
  f.api.refreshCommentTools();
  const [context] = f.api.commentContexts.values();
  const version = context.version;
  f.api.refreshCommentTools();
  assert.equal(context.items.size, 5000);
  assert.equal(context.skippedKeys.size, 51);
  assert.equal(context.version, version, 'a second unchanged scan must not churn the index');
});

test('records preserve a confirmed branch, distinguish missing parents, and redact only author fields', async () => {
  const shared = new Map();
  const f = fixture({}, shared);
  const r = f.row('branch');
  r.topRenderer = { data: payload(101, '<p>原文</p>', { count: 8 }) };
  r.list = [
    payload(102, 'B', { root: '101', parent: '101', name: '作者', uid: '11' }),
    payload(103, 'C', { root: '101', parent: '101' }),
    payload(104, 'D', { root: '101', parent: '102' }),
    payload(105, 'E', { root: '101', parent: '104' }),
    payload(106, '@作者', { root: '101' }),
    payload(107, '跨楼引用', { root: '601', parent: '101' }),
  ];
  f.api.refreshCommentTools();
  const [context] = f.api.commentContexts.values();
  const selected = context.items.get('104').comment;
  assert.deepEqual(keys(f.api.recordScope(context, selected, 'floor', false).comments), ['101', '102', '103', '104', '105', '106']);
  assert.deepEqual(keys(f.api.recordScope(context, selected, 'chain', true).comments), ['101', '102', '104', '105']);
  assert.deepEqual(keys(f.api.recordScope(context, selected, 'chain', false).comments), ['101', '102', '104']);
  assert.equal(f.api.recordScope(context, context.items.get('106').comment, 'chain', true).gap, true);
  const first = f.api.makeCommentRecord(context, selected, 'chain', true, '链');
  const secondClient = fixture({}, shared);
  const second = secondClient.api.makeCommentRecord(context, selected, 'single', false, '单条');
  await Promise.all([f.api.saveCommentRecord(first), secondClient.api.saveCommentRecord(second)]);
  r.topRenderer.data.content.message = '站点后来改写';
  f.api.refreshCommentTools();
  const { records } = await fixture({}, shared).api.listCommentRecords();
  assert.equal(records.length, 2);
  const stored = records.find(({ id }) => id === first.id);
  assert.equal(stored.comments[0].text, '<p>原文</p>');
  assert.equal(stored.coverage.expected, 8);
  assert.equal(stored.coverage.incomplete, 1);
  assert.doesNotMatch(stored.source.url, /vd_source/);
  const redacted = f.api.recordExport([stored], true);
  assert.equal(redacted.records[0].comments[1].author.uid, null);
  assert.equal(stored.comments[1].author.uid, '11');
});

test('cyclic relationships are excluded rather than treated as a confirmed chain', () => {
  const f = fixture();
  const r = f.row('cycle');
  r.topRenderer = { data: payload(101, 'root') };
  r.list = [
    payload(102, 'cycle A', { root: '101', parent: '103' }),
    payload(103, 'cycle B', { root: '101', parent: '102' }),
    payload(104, 'child', { root: '101', parent: '102' }),
  ];
  f.api.refreshCommentTools();
  const [context] = f.api.commentContexts.values();
  const { comments, gap } = f.api.recordScope(context, context.items.get('102').comment, 'chain', true);
  assert.deepEqual(keys(comments), ['102', '104']);
  assert.equal(gap, true);
});

test('corrupt storage entries are isolated and capacity errors preserve the original library', async () => {
  const shared = new Map();
  for (let index = 1; index <= 200; index++) {
    shared.set(`BCE_RECORD_00000000-0000-0000-0000-${String(index).padStart(12, '0')}`, { schemaVersion: 9 });
  }
  const f = fixture({}, shared);
  const library = await f.api.listCommentRecords();
  assert.equal(library.invalid, 200);
  assert.equal(library.records.length, 0);
  await assert.rejects(f.api.saveCommentRecord({ id: crypto.randomUUID() }), /容量/);
  assert.equal(shared.size, 200);
});

const storedRecord = (id, title) => ({
  schemaVersion: 1, id, title, scope: 'single', savedAt: '2026-12-05T00:00:00.000Z',
  source: { type: 'video', url: 'https://www.bilibili.com/video/BVtest' },
  comments: [{ id: '1', text: '正文', author: { uid: '7', nickname: '作者' } }],
});

test('one unreadable record does not block the rest of the library', async () => {
  const shared = new Map();
  const goodId = '00000000-0000-0000-0000-000000000001';
  const badId = '00000000-0000-0000-0000-000000000002';
  shared.set(`BCE_RECORD_${goodId}`, storedRecord(goodId, '好记录'));
  shared.set(`BCE_RECORD_${badId}`, storedRecord(badId, '坏记录'));
  const f = fixture({}, shared, { getError: (key) => key.includes(badId) });
  const library = await f.api.listCommentRecords();
  assert.equal(library.records.length, 1);
  assert.equal(library.records[0].id, goodId);
  assert.equal(library.unreadable, 1);
  assert.equal(library.invalid, 0);
  await f.api.saveCommentRecord(storedRecord(crypto.randomUUID(), '新记录'));
  assert.equal(shared.size, 3);
});

test('a failed title read still shows the saved title', async () => {
  const shared = new Map();
  const id = '00000000-0000-0000-0000-000000000003';
  shared.set(`BCE_RECORD_${id}`, storedRecord(id, '保存时标题'));
  const f = fixture({}, shared, { getError: (key) => key === `BCE_RECORD_TITLE_${id}` });
  const library = await f.api.listCommentRecords();
  assert.equal(library.records.length, 1);
  assert.equal(library.records[0].title, '保存时标题');
  assert.equal(library.titleErrors, 1);
  assert.equal(library.unreadable, 0);
});

test('startup waits for an async storage hook and re-reads settings once it resolves', async () => {
  const shared = new Map();
  let resolveReady;
  const f = fixture({}, shared, { storageReady: new Promise((resolve) => { resolveReady = resolve; }) });
  assert.equal(f.api.state.enabled, true);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(f.domListeners.length, 0, 'must not start before storage is ready');
  shared.set('BCE_ENABLED', false);
  resolveReady(true);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(f.domListeners.filter(({ type }) => type === 'DOMContentLoaded').length, 1);
  assert.equal(f.api.state.enabled, false);
});

test('a rejected storage hook still starts the script with defaults', async () => {
  const f = fixture({}, new Map(), { storageReady: Promise.reject(new Error('storage unavailable')) });
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(f.domListeners.filter(({ type }) => type === 'DOMContentLoaded').length, 1);
  assert.equal(f.api.state.enabled, true);
});

test('remote setting changes apply without writing back to storage', () => {
  const f = fixture();
  f.api.registerMenus();
  f.api.watchStoredSettings();
  assert.deepEqual(f.valueListeners.map(({ key }) => key), ['BCE_ENABLED', 'BCE_ALL_PAGES', 'BCE_AUTOSCROLL', 'BCE_OPTIONS']);
  const listener = (key) => f.valueListeners.find((entry) => entry.key === key).listener;
  listener('BCE_ENABLED')('BCE_ENABLED', true, false, false); // 自己写入的回声：忽略
  assert.equal(f.api.state.enabled, true);
  listener('BCE_ENABLED')('BCE_ENABLED', true, false, true);
  assert.equal(f.api.state.enabled, false);
  listener('BCE_ALL_PAGES')('BCE_ALL_PAGES', false, true, true);
  assert.equal(f.api.state.loadAllPages, true);
  listener('BCE_OPTIONS')('BCE_OPTIONS', null, { version: 1, preset: 'economy', catchUp: false }, true);
  assert.equal(f.api.state.options.triggerGap, 1000);
  assert.equal(f.api.state.options.catchUp, false);
  listener('BCE_OPTIONS')('BCE_OPTIONS', null, { version: 1, preset: 'economy', catchUp: false }, true);
  assert.equal(f.writes.length, 0);
  f.menus.find(({ title }) => title.includes('自动展开')).handler();
  assert.equal(f.api.state.enabled, true);
  assert.deepEqual(f.writes, ['BCE_ENABLED']);
});

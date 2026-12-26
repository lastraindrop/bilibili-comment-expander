// ==UserScript==
// @name         B站评论一键展开 (Bilibili Comment Expander)
// @namespace    http://tampermonkey.net/
// @version      2.4.0
// @description  就近展开 B 站楼中楼，搜索已读评论、查找作者并保存本地记录
// @author       Sisyphus
// @license      MIT
// 注意：B 站会把页面重定向到带语言前缀的路径（如 /zh-Hans/video/...），两种形态都要匹配
// 浏览器扩展版直接把本文件作为页面世界的内容脚本加载，改动后需同步根目录 manifest.json 的版本与匹配规则
// @match        *://www.bilibili.com/video/*
// @match        *://www.bilibili.com/*/video/*
// @match        *://www.bilibili.com/bangumi/play/*
// @match        *://www.bilibili.com/*/bangumi/play/*
// @match        *://www.bilibili.com/medialist/play/*
// @match        *://www.bilibili.com/*/medialist/play/*
// @match        *://www.bilibili.com/opus/*
// @match        *://www.bilibili.com/*/opus/*
// @match        *://t.bilibili.com/*
// @match        *://space.bilibili.com/*
// @icon         https://www.bilibili.com/favicon.ico
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_listValues
// @grant        GM_deleteValue
// @grant        GM_setClipboard
// @grant        GM_addValueChangeListener
// @noframes
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const TAG = '[B站评论展开]';
  const VERSION = '2.4.0';

  // ============================================================
  // 配置
  // ============================================================
  const CONFIG = {
    scanIdle: 150, // DOM 停止变更后多久扫描
    scanMaxWait: 1000, // DOM 持续变更时，最多拖延多久必须扫一次
    scrollDelay: 150, // 滚动停止后多久扫描
    pollInterval: 1500, // 空闲轮询（单次扫描 <1ms）
    settleCheck: 150, // 有请求在途时的高频复查间隔

    catchUpGap: 600, // 「已滚过但被限速队列落下」的楼层的补展开间隔
    catchUpBudget: 30, // 每个评论上下文最多主动补展开多少次
    settleDelay: 200, // 触发后至少等多久再判定结果
    settleTimeout: 8000, // 请求在途多久后不再主动等待（释放并发名额；之后仍可被识别为已加载）
    maxAttempts: 3, // 单个楼层最多尝试次数
    retryBackoff: [2000, 6000], // 失败后的退避间隔（第 1、2 次重试前）

    scrollMaxTries: 3, // 自动滚动：每个页面最多尝试次数
    scrollWindow: 10000, // 自动滚动：仅在进入页面后的这段时间内尝试
    transitionTimeout: 5000, // 站内切页后等待旧评论区退场的最长时间
  };

  const PRESETS = {
    balanced: { triggerGap: 500, maxInFlight: 1 },
    economy: { triggerGap: 1000, maxInFlight: 1 },
  };
  const DEFAULT_OPTIONS = {
    version: 1, preset: 'balanced', triggerGap: 500, maxInFlight: 1,
    viewportMargin: 1, catchUp: true, maxPages: 10, pageBudget: 120,
  };
  const OPTION_RANGES = {
    triggerGap: [300, 2000], maxInFlight: [1, 2], viewportMargin: [0, 2],
    maxPages: [1, 10], pageBudget: [1, 300],
  };
  const newStats = () => ({
    triggered: 0, retried: 0, expanded: 0, failed: 0, catchUp: 0,
    pagesMerged: 0, pagesFailed: 0, dispatched: 0, partial: 0,
  });
  function readSettings() {
    return {
      enabled: loadBoolean('BCE_ENABLED', true),
      loadAllPages: loadBoolean('BCE_ALL_PAGES', false),
      autoScroll: loadBoolean('BCE_AUTOSCROLL', false),
      options: validateOptions(load('BCE_OPTIONS', null)),
    };
  }

  const state = {
    ...readSettings(),
    paused: false,
    debug: false,
    startedAt: Date.now(),
    rawUrl: location.href, // 用于区分「真正的切页」与「站点自己改写 URL」
    pageKey: '', // 在 init 里初始化
    rewrites: 0, // 页面内 URL 被站点改写的次数（如追加 ?vd_source=）
    stats: newStats(),
    previousStats: newStats(),
    errors: [], // 最近若干条脚本内部错误（用于诊断报告）
    transition: null, // 站内切页后：旧宿主在退场前不接收新派发
    retiredHosts: new Map(), // 新宿主出现后，旧宿主保留退役时的标识
  };

  function loadBoolean(key, fallback) {
    const value = load(key, fallback);
    return typeof value === 'boolean' ? value : fallback;
  }

  function reloadSettings() {
    Object.assign(state, readSettings());
  }

  function validateOptions(saved) {
    const options = { ...DEFAULT_OPTIONS };
    if (!saved || saved.version !== options.version) return options;
    if (typeof saved.preset === 'string' && (saved.preset === 'custom' || Object.hasOwn(PRESETS, saved.preset))) {
      options.preset = saved.preset;
    }
    for (const [key, [min, max]] of Object.entries(OPTION_RANGES)) {
      const value = saved[key];
      if (Number.isFinite(value) && (key === 'viewportMargin' || Number.isInteger(value)) && value >= min && value <= max) {
        options[key] = value;
      }
    }
    if (typeof saved.catchUp === 'boolean') options.catchUp = saved.catchUp;
    return Object.assign(options, PRESETS[options.preset]);
  }

  function load(key, fallback) {
    try {
      const v = typeof GM_getValue === 'function' ? GM_getValue(key) : undefined;
      return v === undefined ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }
  function save(key, value) {
    try {
      const writing = typeof GM_setValue === 'function' ? GM_setValue(key, value) : undefined;
      // 部分宿主的写入是异步的，失败同样要记账
      if (writing && typeof writing.then === 'function') writing.catch((e) => recordError('保存设置', e));
    } catch (e) {
      recordError('保存设置', e);
    }
  }
  function log(...args) {
    if (state.debug) console.log(TAG, ...args);
  }
  function recordError(scope, err) {
    try {
      const kind = err && err.name;
      state.errors.push({ t: new Date().toISOString(), scope, kind: ['Error', 'TypeError', 'RangeError', 'SecurityError'].includes(kind) ? kind : 'UnknownError' });
      if (state.errors.length > 20) state.errors.shift();
    } catch (e) {
      /* 忽略 */
    }
    log(`${scope} 出错（已忽略）`, err);
  }

  // ============================================================
  // 楼层状态
  // 楼层元素与评论标识一起决定状态是否仍可复用。
  // ============================================================
  let rstates = new WeakMap();
  let seen = new WeakSet();
  const inflight = new Set();
  let pagingRequest = null;
  let autoPagesEpoch = 0;
  let activityEpoch = 0;
  let contentEpoch = 0;
  let lastTriggerAt = -1e9;
  const activeHosts = new Map();
  const now = () => performance.now();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ============================================================
  // 定位元素（按层级定向查询，不遍历整棵树）
  //   bili-comments → shadow → bili-comment-thread-renderer → shadow → bili-comment-replies-renderer
  // ============================================================
  const getHosts = () => document.querySelectorAll('bili-comments');

  function* replyRenderers(host) {
    const sr = host.shadowRoot;
    if (!sr) return;
    for (const thread of sr.querySelectorAll('bili-comment-thread-renderer')) {
      const tsr = thread.shadowRoot;
      const r = tsr && tsr.querySelector('bili-comment-replies-renderer');
      if (r) yield r;
    }
  }

  // 「共N条回复，点击查看」的真实按钮；未渲染则返回 null（包括：无回复、已展开、已全部显示）
  function viewMoreButton(r) {
    const sr = r.shadowRoot;
    if (!sr) return null;
    const tb = sr.querySelector('#view-more > bili-text-button, #view-more bili-text-button');
    if (!tb) return null;
    return (tb.shadowRoot && tb.shadowRoot.querySelector('button')) || tb;
  }

  const composedParent = (el) => el.assignedSlot || el.parentElement || el.getRootNode().host;

  function clippingBounds(parent, cache) {
    if (!parent || parent === document.body || parent === document.documentElement) {
      return { top: 0, bottom: window.innerHeight };
    }
    if (cache.has(parent)) return cache.get(parent);
    let bounds = clippingBounds(composedParent(parent), cache);
    if (/^(auto|scroll|hidden|clip|overlay)$/.test(window.getComputedStyle(parent).overflowY)) {
      const rect = parent.getBoundingClientRect();
      bounds = { top: Math.max(bounds.top, rect.top), bottom: Math.min(bounds.bottom, rect.bottom) };
    }
    cache.set(parent, bounds);
    return bounds;
  }

  function positionOf(el, cache, allowEmpty = false) {
    const rect = el.getBoundingClientRect();
    if (!rect.width || (!allowEmpty && !rect.height)) return { zone: 'hidden', distance: Infinity, centerDistance: Infinity };
    const visibility = window.getComputedStyle(el).visibility;
    if (visibility === 'hidden' || visibility === 'collapse') return { zone: 'hidden', distance: Infinity, centerDistance: Infinity };
    const { top, bottom } = clippingBounds(composedParent(el), cache);
    if (bottom <= top) return { zone: 'hidden', distance: Infinity, centerDistance: Infinity };
    const distance = Math.max(top - rect.bottom, rect.top - bottom, 0);
    // 可见楼层也按到有效视口中心的距离排序，避免贴边楼层仅因 DOM 顺序抢先。
    const centerDistance = Math.abs((rect.top + rect.bottom - top - bottom) / 2);
    const margin = (bottom - top) * state.options.viewportMargin;
    const zone = rect.bottom > top && rect.top < bottom ? 'visible' : margin > 0 && distance <= margin ? 'near' : 'far';
    return { zone, distance, centerDistance };
  }

  const isNear = (zone) => zone === 'visible' || zone === 'near';
  const isActive = () => state.enabled && !state.paused && !document.hidden;
  const activeCount = () => inflight.size + Number(pagingRequest !== null);
  const budgetLeft = () => state.options.pageBudget - state.stats.dispatched;
  const rowKey = (r) => JSON.stringify([r.oid, r.type, r.root].map((value) => (
    ['string', 'number', 'bigint'].includes(typeof value) ? String(value) : null
  )));
  const replyList = (r) => Array.isArray(r.list) ? r.list : [];
  const replyId = (item) => {
    const id = item && (item.rpid_str ?? item.rpid);
    if (typeof id === 'string' && id) return id;
    if (typeof id === 'bigint' || Number.isSafeInteger(id)) return String(id);
    return null;
  };

  function newRowState(r) {
    const st = { key: rowKey(r), status: 'idle', attempts: 0, notBefore: 0, pages: null, revision: 0 };
    rstates.set(r, st);
    return st;
  }

  function rowState(r) {
    const st = rstates.get(r);
    if (st && st.key === rowKey(r)) return st;
    if (st) {
      rstates.delete(r);
      seen.delete(r);
      inflight.delete(r);
    }
    return null;
  }

  // ============================================================
  // 展开（首包）
  // ============================================================
  function dispatchWait(t, gap = state.options.triggerGap) {
    if (!isActive() || budgetLeft() <= 0) return Infinity;
    if (activeCount() >= state.options.maxInFlight) return CONFIG.settleCheck;
    return Math.max(0, lastTriggerAt + gap - t);
  }

  function recordDispatch(t) {
    lastTriggerAt = t;
    state.stats.dispatched++;
  }

  const loginOf = (r) => r.user ? 'available' : r.user === null || r.user === false ? 'unavailable' : 'unknown';

  function changedReplies(r, before) {
    if (!before) return false;
    return replyList(r).some((item, index) => {
      const id = replyId(item);
      return id !== null && id !== before[index];
    });
  }

  function loadedFirstPage(r, st) {
    if (!st.before || r.showSpinner || (Number(r.currentPage) && Number(r.currentPage) !== 1) || viewMoreButton(r)) return false;
    // 列表引用换新、按钮消失且加载已结束：即使回复 ID 与预览相同，也可确认首包结束。
    // 只有按钮消失而没有列表更新时，仍交给超时和「未知」路径，不单独据此判成功。
    if (st.beforeList !== r.list && replyList(r).length) return true;
    return changedReplies(r, st.before);
  }

  function fire(r, st, btn, t) {
    const s = st || newRowState(r);
    s.status = 'pending';
    s.since = t;
    s.activity = activityEpoch;
    s.before = replyList(r).map(replyId);
    s.beforeList = r.list;
    s.sawSpinner = false;
    s.error = false;
    const revision = ++s.revision;
    inflight.add(r);
    recordDispatch(t);
    if (s.attempts++) state.stats.retried++;
    else state.stats.triggered++;
    try {
      // 走原生控件；按钮已换成分页器时才重取首包。
      const result = btn ? btn.click() : r.getList();
      if (result && typeof result.then === 'function') {
        Promise.resolve(result).catch((e) => {
          if (rstates.get(r) !== s || s.revision !== revision || s.status !== 'pending') return;
          s.error = true;
          recordError('展开首包', e);
          scheduleScan(0);
        });
      }
    } catch (e) {
      s.error = true;
      recordError('展开首包', e);
    }
    s.sawSpinner = r.showSpinner === true;
    scheduleScan(CONFIG.settleCheck);
  }

  function completeFirstPage(st) {
    if (st.status === 'failed') state.stats.failed--;
    st.status = 'done';
    state.stats.expanded++;
  }

  function settle(r, st, t) {
    const elapsed = t - st.since;
    if (st.status === 'manual') {
      if (r.showSpinner) st.sawSpinner = true;
      if ((!r.showSpinner && st.sawSpinner) || elapsed >= CONFIG.settleTimeout) inflight.delete(r);
      return;
    }
    if (loadedFirstPage(r, st)) {
      inflight.delete(r);
      completeFirstPage(st);
      return;
    }
    if (r.showSpinner === true) st.sawSpinner = true;
    const ended = !r.showSpinner && (st.sawSpinner || st.error) && elapsed >= CONFIG.settleDelay;
    if (!ended && elapsed < CONFIG.settleTimeout) return;
    inflight.delete(r);
    if (st.activity !== activityEpoch) {
      st.status = 'idle';
      st.attempts--;
      st.notBefore = t;
      return;
    }
    if (st.attempts >= CONFIG.maxAttempts) {
      st.status = 'failed';
      state.stats.failed++;
      if (ended && isActive() && !viewMoreButton(r) && typeof r.handleRevert === 'function'
        && (!Number(r.currentPage) || Number(r.currentPage) === 1) && !changedReplies(r, st.before)) {
        try {
          r.handleRevert();
          st.before = null;
        } catch (e) {
          recordError('还原楼层', e);
        }
      }
      return;
    }
    st.status = 'idle';
    st.notBefore = t + CONFIG.retryBackoff[st.attempts - 1];
    scheduleScan(st.notBefore - t);
  }

  function scan() {
    syncLocation();
    const t = now();
    if (state.transition && t - state.transition.at > CONFIG.transitionTimeout) state.transition = null;
    const hosts = new Set(getHosts());
    for (const [host, key] of state.retiredHosts) {
      if (!host.isConnected || host.getAttribute('data-params') !== key) state.retiredHosts.delete(host);
    }
    if (state.transition) {
      const replaced = [...hosts].some((host) => !state.transition.oldHosts.has(host));
      if (replaced) {
        // 新宿主已经出现，仍挂载且身份未变的旧宿主直接退役，不再按超时恢复。
        for (const host of state.transition.oldHosts) {
          if (host.getAttribute('data-params') === state.transition.oldParams.get(host)) {
            state.retiredHosts.set(host, state.transition.oldParams.get(host));
          }
        }
      }
    }
    const rows = [];
    for (const host of hosts) {
      const hostKey = host.getAttribute('data-params');
      if (state.retiredHosts.has(host)) continue;
      // 站内切页后旧评论区可能还会短暂挂载；在它退场或身份变化前不派发新任务。
      if (state.transition?.oldHosts.has(host) && state.transition.oldParams.get(host) === hostKey) continue;
      observeHost(host);
      const contentChanged = activeHosts.has(host) && activeHosts.get(host) !== hostKey;
      activeHosts.set(host, hostKey);
      const identity = hostContent(host);
      for (const r of replyRenderers(host)) {
        const oid = digits(r.oid);
        const type = digits(r.type);
        if (identity && ((oid && oid !== '0' && oid !== identity.oid)
          || (type && type !== '0' && type !== identity.type))) continue;
        if (observer) observeRoot(r.shadowRoot);
        if (contentChanged) {
          rstates.delete(r);
          seen.delete(r);
          inflight.delete(r);
        }
        rows.push(r);
        rowState(r);
      }
    }
    for (const host of activeHosts.keys()) {
      if (!hosts.has(host)) activeHosts.delete(host);
    }
    const currentRows = new Set(rows);
    // 结算与发现顺序、限速、暂停均无关。
    for (const r of inflight) {
      if (!r.isConnected || !currentRows.has(r)) {
        inflight.delete(r);
        rstates.delete(r);
        continue;
      }
      settle(r, rstates.get(r), t);
    }
    if (inflight.size) scheduleScan(CONFIG.settleCheck);
    const active = isActive() && budgetLeft() > 0 && activeCount() < state.options.maxInFlight;
    const candidates = [];
    const layout = new WeakMap();
    let failed = 0;
    for (const r of rows) {
      const st = rstates.get(r);
      if (st && (st.status === 'idle' || st.status === 'failed') && loadedFirstPage(r, st)) {
        completeFirstPage(st);
        continue;
      }
      if (st?.status === 'failed') failed++;
      if (!active || (st && st.status !== 'idle')) continue;
      const btn = viewMoreButton(r);
      if (!btn && !(st && st.before && typeof r.getList === 'function' && (!Number(r.currentPage) || Number(r.currentPage) === 1))) continue;
      const position = positionOf(r, layout);
      if (state.options.catchUp && isNear(position.zone)) seen.add(r);
      if (r.showSpinner || loginOf(r) !== 'available') continue;
      const catchUp = !isNear(position.zone);
      if (catchUp && (!state.options.catchUp || !seen.has(r) || position.zone === 'hidden'
        || state.stats.catchUp >= CONFIG.catchUpBudget)) continue;
      if (st && t < st.notBefore) {
        scheduleScan(st.notBefore - t);
        continue;
      }
      const zoneRank = position.zone === 'visible' ? 0 : position.zone === 'near' ? 1 : 2;
      candidates.push({ r, st, btn, catchUp, zoneRank, centerDistance: position.centerDistance });
    }
    state.stats.failed = failed;
    candidates.sort((a, b) => Number(a.catchUp) - Number(b.catchUp)
      || a.zoneRank - b.zoneRank || a.centerDistance - b.centerDistance);
    const next = candidates[0];
    if (!next) return false;
    if (next.catchUp && activeCount()) return false;
    const dispatchedAt = now();
    const wait = dispatchWait(dispatchedAt, next.catchUp ? Math.max(CONFIG.catchUpGap, state.options.triggerGap) : undefined);
    if (wait > 0) {
      scheduleScan(wait);
      return !next.catchUp && Number.isFinite(wait);
    }
    fire(next.r, next.st, next.btn, dispatchedAt);
    if (next.catchUp) state.stats.catchUp++;
    return !next.catchUp;
  }

  /** 菜单用：重试本页所有失败的楼层 */
  function retryFailed() {
    syncLocation();
    let n = 0;
    for (const host of getHosts()) {
      for (const r of replyRenderers(host)) {
        const st = rowState(r);
        if (st && st.status === 'failed') {
          st.status = 'idle';
          st.attempts = 0;
          st.notBefore = 0;
          state.stats.failed--;
          n++;
        }
        if (st && st.pages?.status === 'failed') {
          st.pages.status = 'idle';
          st.pages.attempts = 0;
          st.pages.retryAt = 0;
          state.stats.pagesFailed--;
          n++;
        }
      }
    }
    const message = n ? `已重置 ${n} 个失败任务${isActive() ? '，符合条件时将重试' : '；当前已暂停'}` : '没有失败的任务';
    console.log(TAG, message);
    notify(message);
    scheduleScan(0);
    return n;
  }

  // ============================================================
  // 分页每次只派发一页，与首包共享请求名额。完整收集之前保留原生分页器。
  // ============================================================
  function absorbPage(progress, list, page) {
    if (!list.length || list.some((item) => replyId(item) === null)) return false;
    for (const item of list) {
      const id = replyId(item);
      if (!progress.items.has(id)) progress.items.set(id, item);
    }
    progress.lastPage = page;
    progress.lastList = list;
    progress.attempts = 0;
    return true;
  }

  function makePagesProgress(r, manual) {
    const total = Number(r.totalPage);
    const progress = { status: 'idle', manual, total, items: new Map(), lastPage: 0, attempts: 0, retryAt: 0 };
    if (!Number.isInteger(total) || total < 2 || Number(r.currentPage) !== 1
      || typeof r.handleChangePage !== 'function' || !absorbPage(progress, replyList(r), 1)) {
      progress.status = 'unsupported';
    } else if (total > state.options.maxPages || total - 1 > state.options.pageBudget - state.stats.dispatched) {
      progress.status = 'partial';
      state.stats.partial++;
    }
    return progress;
  }

  function pageJobIsCurrent(job) {
    const { r, host, st, progress } = job;
    return isActive() && job.activity === activityEpoch && job.content === contentEpoch
      && pageKey() === state.pageKey && r.isConnected && host.isConnected !== false && host.getAttribute('data-params') === job.hostKey
      && rowState(r) === st && st.pages === progress
      && progress.status === 'idle'
      && (progress.manual || (state.loadAllPages && job.automatic === autoPagesEpoch));
  }

  async function waitPage(job, previous, target, startedAt, rejected) {
    const { r } = job;
    let sawSpinner = !!r.showSpinner;
    while (r.isConnected && now() - startedAt < CONFIG.settleTimeout) {
      if (!pageJobIsCurrent(job)) return 'cancelled';
      if (r.showSpinner) sawSpinner = true;
      else {
        if (Number(r.currentPage) === target && r.list !== previous && replyList(r).length) return 'success';
        if (r.list !== previous || !r.showPagination) return 'changed';
        if ((sawSpinner || rejected()) && now() - startedAt >= CONFIG.settleDelay) return 'failed';
      }
      await sleep(CONFIG.settleCheck);
    }
    return pageJobIsCurrent(job) ? 'unknown' : 'cancelled';
  }

  function mergePages(r, progress) {
    const previous = r.list;
    const merged = [...progress.items.values()];
    try {
      r.list = merged;
      r.showPagination = false;
      if (typeof r.requestUpdate === 'function') r.requestUpdate();
      if (r.showPagination !== false || r.list !== merged) throw new Error('分页组件未接受合并结果');
    } catch (e) {
      recordError('合并分页', e);
      try {
        r.list = previous;
        r.showPagination = true;
      } catch (restoreError) {
        recordError('恢复分页', restoreError);
      }
      return false;
    }
    return true;
  }

  async function dispatchPage(job, t) {
    const { r, progress } = job;
    const target = progress.lastPage + 1;
    const previous = r.list;
    pagingRequest = job;
    job.startedAt = t;
    recordDispatch(t);
    progress.attempts++;
    let dispatchError = false;
    const onError = (e) => {
      dispatchError = true;
      recordError('加载分页', e);
    };
    try {
      try {
        const result = r.handleChangePage({ idx: target - 1, clickable: true });
        if (result && typeof result.then === 'function') Promise.resolve(result).catch(onError);
      } catch (e) {
        onError(e);
      }
      const result = await waitPage(job, previous, target, t, () => dispatchError);
      if (!pageJobIsCurrent(job) || result === 'cancelled') {
        progress.status = 'cancelled';
        progress.manual = false;
        return;
      }
      if (result === 'success' && Number(r.totalPage) === progress.total) {
        // 页码和新数组只能说明组件重绘；整页都是已收集的回复时，不能当作新页推进。
        const page = replyList(r);
        const fresh = page.map(replyId).filter((id) => id && !progress.items.has(id));
        if (!fresh.length) {
          progress.status = 'unknown';
          return;
        }
        if (absorbPage(progress, page, target)) {
          refreshCommentTools();
          if (target !== progress.total) return;
          const expectedReplies = Number(r.count);
          if (!Number.isSafeInteger(expectedReplies) || expectedReplies < 1 || progress.items.size !== expectedReplies) {
            progress.status = 'unknown';
            return;
          }
          if (mergePages(r, progress)) {
            progress.status = 'done';
            state.stats.pagesMerged++;
            return;
          }
        }
      } else if (result === 'failed' && (Number(r.currentPage) === target || Number(r.currentPage) === progress.lastPage)) {
        // 已确认站点请求结束，而且列表仍是上一页；只需要恢复对应页码。
        r.currentPage = progress.lastPage;
        if (progress.attempts < CONFIG.maxAttempts) {
          progress.retryAt = now() + CONFIG.retryBackoff[progress.attempts - 1];
          scheduleScan(progress.retryAt - now());
          return;
        }
      }
      progress.status = result === 'unknown' ? 'unknown' : 'failed';
      if (progress.status === 'failed') state.stats.pagesFailed++;
    } catch (e) {
      recordError('分页结算', e);
      if (pageJobIsCurrent(job)) {
        progress.status = 'failed';
        state.stats.pagesFailed++;
      }
    } finally {
      pagingRequest = null;
      scheduleScan(0);
    }
  }

  function maybeDispatchPage() {
    if (pagingRequest || !isActive()) return;
    const t = now();
    if (budgetLeft() <= 0) return;
    const layout = new WeakMap();
    for (const host of getHosts()) {
      for (const r of replyRenderers(host)) {
        const st = rowState(r);
        if (!st || !(st.pages?.manual || (state.loadAllPages && st.status === 'done'))) continue;
        if (r.showSpinner || !r.showPagination || loginOf(r) !== 'available' || !isNear(positionOf(r, layout).zone)) continue;
        const progress = st.pages ??= makePagesProgress(r, false);
        if (progress.status !== 'idle') continue;
        if (progress.retryAt > t) {
          scheduleScan(progress.retryAt - t);
          continue;
        }
        if (Number(r.currentPage) !== progress.lastPage || r.list !== progress.lastList || Number(r.totalPage) !== progress.total) {
          progress.status = 'changed';
          continue;
        }
        if (progress.total > state.options.maxPages || progress.total - progress.lastPage > state.options.pageBudget - state.stats.dispatched) {
          progress.status = 'partial';
          state.stats.partial++;
          continue;
        }
        const dispatchedAt = now();
        const wait = dispatchWait(dispatchedAt);
        if (wait) scheduleScan(wait);
        else dispatchPage({ r, host, st, progress, hostKey: host.getAttribute('data-params'),
          activity: activityEpoch, content: contentEpoch, automatic: autoPagesEpoch }, dispatchedAt);
        return;
      }
    }
  }

  // ============================================================
  // 到期调度和交互事件的防抖互不覆盖。
  // ============================================================
  let timer = 0;
  let scanDue = Infinity;
  let eventTimer = 0;
  let eventStarted = 0;

  function scheduleScan(delay = CONFIG.scanIdle) {
    if (!Number.isFinite(delay) || (!isActive() && !inflight.size && !pagingRequest)) return;
    const due = now() + Math.max(0, delay);
    if (due >= scanDue) return;
    clearTimeout(timer);
    scanDue = due;
    timer = setTimeout(runScan, Math.max(0, due - now()));
  }

  function scheduleEventScan(delay) {
    if (!isActive()) return;
    const t = now();
    if (!eventTimer) eventStarted = t;
    clearTimeout(eventTimer);
    eventTimer = setTimeout(() => {
      eventTimer = 0;
      scheduleScan(0);
    }, Math.max(0, Math.min(delay, eventStarted + CONFIG.scanMaxWait - t)));
  }

  function runScan() {
    timer = 0;
    scanDue = Infinity;
    try {
      if (!scan()) maybeDispatchPage();
    } catch (e) {
      recordError('扫描', e);
    }
  }

  // ============================================================
  // 触发源：light DOM 变更 + 评论区 shadow 变更 + 滚动 + 轮询
  // ============================================================
  let observer = null;
  const observedRoots = new WeakSet();

  function observeRoot(root) {
    if (!root || observedRoots.has(root)) return;
    try {
      observer.observe(root, { childList: true, subtree: true });
      observedRoots.add(root);
    } catch (e) {
      recordError('观察评论区', e);
    }
  }
  function observeHost(host) {
    if (observer && host.shadowRoot) observeRoot(host.shadowRoot);
  }

  function setupTriggers() {
    observer = new MutationObserver((records) => {
      // 自己的提示、快捷栏和评论工具面板不应触发扫描。
      if (records.every(({ target }) => commentToolsDialog?.contains(target)
        || shortcutBar?.contains(target) || notifyBox?.contains(target))) return;
      scheduleEventScan(CONFIG.scanIdle);
      scheduleCommentReading();
    });
    observeRoot(document.documentElement);

    window.addEventListener('scroll', () => scheduleEventScan(CONFIG.scrollDelay), { passive: true, capture: true });
    window.addEventListener('popstate', () => {
      refreshCommentTools();
      scheduleScan(0);
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) activityEpoch++;
      else {
        scheduleScan(0);
        refreshCommentTools();
      }
    });
    document.addEventListener('click', trackManualInteraction, true);
    const stopAutoScroll = (event) => {
      if (!event.isTrusted) return;
      scrollKey = pageKey();
      scrollDeadline = 0;
    };
    window.addEventListener('wheel', stopAutoScroll, { passive: true, capture: true });
    window.addEventListener('touchmove', stopAutoScroll, { passive: true, capture: true });
    window.addEventListener('keydown', (event) => {
      if (['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' '].includes(event.key)) stopAutoScroll(event);
    }, true);

    setInterval(() => {
      syncLocation();
      refreshCommentTools();
      scheduleScan(0);
      maybeScrollToComments();
    }, CONFIG.pollInterval);
  }

  function trackManualInteraction(event) {
    if (!event.isTrusted) return;
    const path = event.composedPath();
    const r = path.find((node) => node.localName === 'bili-comment-replies-renderer');
    if (!r) return;
    const st = rowState(r);
    const controls = path.some((node) => ['view-more', 'pagination', 'revert'].includes(node.id)
      || node.localName === 'bili-comment-pagination');
    if (!controls && !(st?.pages?.status === 'idle')) return;
    const current = st || newRowState(r);
    if (current.status === 'failed') state.stats.failed--;
    if (current.pages?.status === 'failed') state.stats.pagesFailed--;
    current.status = 'manual';
    current.revision++;
    current.pages = null;
    // 已派发的首包仍占名额，直到确认结束或超时。
    scheduleScan(0);
  }

  // ============================================================
  // 自动滚动到评论区（默认关闭）
  // 只在刚进入页面的短时间内、评论区尚未加载时尝试；站点自身改写 URL 不算切页
  // ============================================================
  const TRACKING_PARAMS = /^(vd_source|spm_id_from|from|from_source|share_.+|track_id|launch_id|session_id|bbid|unique_k|is_story_h5|t|ts)$/;

  function pageKey() {
    try {
      const u = new URL(location.href);
      for (const k of [...u.searchParams.keys()]) if (TRACKING_PARAMS.test(k)) u.searchParams.delete(k);
      u.searchParams.sort();
      return u.origin + u.pathname + u.search;
    } catch (e) {
      return location.href;
    }
  }

  function syncLocation() {
    if (location.href === state.rawUrl) return;
    state.rawUrl = location.href;
    const key = pageKey();
    if (key === state.pageKey) {
      state.rewrites++;
      return;
    }
    state.pageKey = key;
    if (window.BCE_EXTENSION) window.BCE_EXTENSION.preview = null;
    contentEpoch++;
    resetCommentReading();
    for (const key of Object.keys(state.stats)) state.previousStats[key] += state.stats[key];
    state.stats = newStats();
    state.paused = false;
    rstates = new WeakMap();
    seen = new WeakSet();
    inflight.clear();
    const oldHosts = new Set(activeHosts.keys());
    const oldParams = new Map(activeHosts);
    activeHosts.clear();
    state.retiredHosts.clear();
    state.transition = { oldHosts, oldParams, at: now() };
    registerMenus();
  }

  let scrollKey = '';
  let scrollTries = 0;
  let scrollDeadline = 0;

  function isHostLoaded(host) {
    const sr = host.shadowRoot;
    return !!sr && !!sr.querySelector('#contents, #feed, bili-comment-thread-renderer') && !sr.querySelector('#spinner-container');
  }

  function nearestHost() {
    const layout = new WeakMap();
    const hosts = [...getHosts()].map((host) => ({ host, position: positionOf(host, layout, true) }));
    return hosts.filter(({ position }) => position.zone !== 'hidden')
      .sort((a, b) => a.position.distance - b.position.distance)[0]?.host;
  }

  function maybeScrollToComments() {
    if (!state.autoScroll || !isActive()) return;
    const t = now();
    const key = pageKey();
    if (key !== scrollKey) {
      scrollKey = key;
      scrollTries = 0;
      scrollDeadline = t + CONFIG.scrollWindow;
    }
    if (scrollTries >= CONFIG.scrollMaxTries || t > scrollDeadline) return;
    const host = nearestHost();
    if (!host || isHostLoaded(host)) return;
    const rect = host.getBoundingClientRect();
    if (rect.top >= 0 && rect.top < window.innerHeight) return; // 已在视口内，等懒加载即可
    scrollTries++;
    try {
      host.scrollIntoView({ behavior: 'smooth', block: 'center' });
      log('已滚动至评论区');
    } catch (e) {
      /* 忽略 */
    }
  }

  // ============================================================
  // 油猴菜单
  // ============================================================
  const menuIds = new Map();
  const canRenew = typeof GM_unregisterMenuCommand === 'function' && typeof GM_registerMenuCommand === 'function';

  function setMenu(id, title, fn) {
    if (typeof GM_registerMenuCommand !== 'function') return;
    try {
      const old = menuIds.get(id);
      if (menuIds.has(id) && !canRenew) return;
      if (old !== undefined && canRenew) GM_unregisterMenuCommand(old);
      const newId = GM_registerMenuCommand(title, fn);
      menuIds.set(id, newId);
    } catch (e) {
      /* 忽略 */
    }
  }
  const mark = (on) => (canRenew ? (on ? '✅ ' : '❌ ') : '');

  // 设置变更的统一入口：菜单、页面内设置对话框和存储变更监听都经过这里
  function setEnabled(value, persist = true) {
    if (state.enabled === value) return;
    state.enabled = value;
    activityEpoch++;
    if (persist) save('BCE_ENABLED', value);
    console.log(TAG, value ? '已启用' : '已停用');
    notify(value ? '自动展开已启用' : '自动展开已停用');
    registerMenus();
    scheduleScan(0);
  }

  function setLoadAllPages(value, persist = true) {
    if (state.loadAllPages === value) return;
    state.loadAllPages = value;
    autoPagesEpoch++;
    if (value) resetPagePlans(['cancelled']);
    if (persist) save('BCE_ALL_PAGES', value);
    console.log(TAG, '加载全部页：', value);
    notify(value ? '实验分页已开启；会发出较多请求' : '实验分页已关闭');
    registerMenus();
    scheduleScan(0);
  }

  function setAutoScroll(value, persist = true) {
    if (state.autoScroll === value) return;
    state.autoScroll = value;
    if (persist) save('BCE_AUTOSCROLL', value);
    console.log(TAG, '自动滚动：', value);
    registerMenus();
    if (value) {
      scrollTries = 0;
      scrollDeadline = now() + CONFIG.scrollWindow;
      maybeScrollToComments();
    }
  }

  function setOptions(values, persist = true) {
    const options = validateOptions(values);
    if (JSON.stringify(options) === JSON.stringify(state.options)) return;
    if (!options.catchUp) seen = new WeakSet();
    state.options = options;
    if (pagingRequest && pagingRequest.progress.total > options.maxPages) activityEpoch++;
    if (persist) {
      save('BCE_OPTIONS', options);
      notify('展开设置已保存');
    }
    resetPagePlans(['partial', 'cancelled']);
    scheduleScan(0);
  }

  // 其他标签页、脚本管理器的存储编辑器或扩展选项页改了设置：即时应用到当前页
  function applyStoredSetting(key, value) {
    if (key === 'BCE_ENABLED') setEnabled(typeof value === 'boolean' ? value : true, false);
    else if (key === 'BCE_ALL_PAGES') setLoadAllPages(typeof value === 'boolean' ? value : false, false);
    else if (key === 'BCE_AUTOSCROLL') setAutoScroll(typeof value === 'boolean' ? value : false, false);
    else if (key === 'BCE_OPTIONS') setOptions(value, false);
  }

  function watchStoredSettings() {
    if (typeof GM_addValueChangeListener !== 'function') return;
    for (const key of ['BCE_ENABLED', 'BCE_ALL_PAGES', 'BCE_AUTOSCROLL', 'BCE_OPTIONS']) {
      try {
        GM_addValueChangeListener(key, (name, oldValue, newValue, remote) => {
          if (remote) applyStoredSetting(name, newValue);
        });
      } catch (e) {
        recordError('监听设置', e);
      }
    }
  }

  function registerMenus() {
    setMenu('enable', `${mark(state.enabled)}自动展开楼中楼`, () => setEnabled(!state.enabled));
    setMenu('allPages', `${mark(state.loadAllPages)}加载楼中楼全部页（实验，请求较多）`, () => setLoadAllPages(!state.loadAllPages));
    setMenu('scroll', `${mark(state.autoScroll)}进入页面时唤醒未加载评论区`, () => setAutoScroll(!state.autoScroll));
    setMenu('pause', canRenew && state.paused ? '继续本页自动处理' : '切换本页暂停状态', togglePaused);
    setMenu('settings', '⚙ 展开设置', showSettings);
    setMenu('commentTools', '💬 评论工具：搜索与本地记录', showCommentTools);
    setMenu('jump', '跳到当前评论区', () => {
      const host = nearestHost();
      if (host) host.scrollIntoView({ behavior: 'smooth', block: 'start' });
      else console.info(TAG, '未找到可跳转的评论区');
    });
    setMenu('oneThread', '加载视口中央附近一楼的后续页', queueVisibleThread);
    setMenu('scan', '🔄 本页立即检查一次', () => {
      syncLocation();
      scheduleScan(0);
      notify(isActive() ? '已安排本页立即检查，仍遵守限速与范围设置' : '当前已暂停；未安排新请求');
      console.info(TAG, isActive() ? '已安排本页立即检查，仍遵守限速与范围设置' : '当前已暂停；未安排新请求');
    });
    setMenu('retry', '🔁 重试本页失败的楼层', retryFailed);
    setMenu('diag', '🔎 诊断评论区结构', diagnose);
    setMenu('report', '📋 复制诊断报告', copyReport);
    setMenu('debug', `${state.debug ? '🐞 ' : ''}切换调试日志`, () => {
      state.debug = !state.debug;
      console.log(TAG, '调试日志：', state.debug);
      registerMenus();
    });
  }

  function resetPagePlans(statuses) {
    for (const host of getHosts()) {
      for (const r of replyRenderers(host)) {
        const st = rowState(r);
        if (st?.pages && statuses.includes(st.pages.status)) st.pages = null;
      }
    }
  }

  function queueVisibleThread() {
    syncLocation();
    if (!isActive()) {
      notify('当前已暂停；未安排分页');
      console.info(TAG, '当前已暂停；未安排分页');
      return;
    }
    const layout = new WeakMap();
    const rows = [...getHosts()].flatMap((host) => [...replyRenderers(host)])
      .map((row) => ({ row, position: positionOf(row, layout) }))
      .filter(({ row, position }) => row.showPagination && !row.showSpinner && loginOf(row) === 'available'
        && Number(row.currentPage) === 1 && position.zone === 'visible')
      .sort((a, b) => a.position.centerDistance - b.position.centerDistance);
    const r = rows[0]?.row;
    if (!r) {
      notify('请先在视口内展开一楼，并让原生分页停在第 1 页');
      console.info(TAG, '请先在视口内展开一楼，并让原生分页停在第 1 页');
      return;
    }
    queueThread(r);
  }

  /** 对用户明确指定的一楼安排后续分页；与菜单入口共用限速、预算和取消规则。 */
  function queueThread(r) {
    if (!r) return;
    if (!isActive()) {
      notify('当前已暂停；未安排分页');
      return;
    }
    if (!r.showPagination || r.showSpinner) {
      notify('请先展开本楼，让原生分页停在第 1 页');
      console.info(TAG, '请先展开本楼，让原生分页停在第 1 页');
      return;
    }
    const st = rowState(r) || newRowState(r);
    if (pagingRequest?.r === r) {
      notify('此楼正在加载分页');
      console.info(TAG, '此楼正在加载分页');
      return;
    }
    if (st.pages?.status === 'failed') state.stats.pagesFailed--;
    st.pages = makePagesProgress(r, true);
    if (st.pages.status !== 'idle') {
      const message = st.pages.status === 'partial' ? '超过页数或本页请求预算；已保留原生分页' : '无法确认分页结构；已保留原生分页';
      notify(message);
      console.info(TAG, message);
      return;
    }
    notify(`已安排此楼的后续 ${st.pages.total - 1} 页`);
    console.info(TAG, `已安排此楼的后续 ${st.pages.total - 1} 页`);
    scheduleScan(0);
  }

  function cancelThreadPages(row) {
    const plan = row && rowState(row)?.pages;
    if (plan?.status !== 'idle') return false;
    plan.status = 'cancelled';
    plan.manual = false;
    return true;
  }

  // ============================================================
  // 页内提示与评论区快捷栏
  // ============================================================
  let notifyTimer = 0;
  let notifyBox = null;
  function notify(text, kind = 'info') {
    if (!document.body || typeof document.createElement !== 'function') {
      console.info(TAG, text);
      return;
    }
    let box = notifyBox?.isConnected ? notifyBox : document.getElementById('bce-notice');
    if (!box) {
      box = document.createElement('div');
      box.id = 'bce-notice';
      box.setAttribute('role', 'status');
      box.setAttribute('aria-live', 'polite');
      box.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483001;'
        + 'max-width:min(90vw,32rem);padding:8px 14px;border-radius:999px;background:#18191c;color:#fff;'
        + 'font:13px/1.5 system-ui;box-shadow:0 6px 20px rgba(0,0,0,.25);opacity:0;transition:opacity .15s;pointer-events:none';
      document.body.append(box);
    }
    notifyBox = box;
    box.textContent = text;
    box.style.background = kind === 'error' ? '#b3261e' : kind === 'ok' ? '#1a7f4b' : '#18191c';
    box.style.opacity = '1';
    clearTimeout(notifyTimer);
    notifyTimer = setTimeout(() => { box.style.opacity = '0'; }, 2200);
  }

  function togglePaused() {
    syncLocation();
    state.paused = !state.paused;
    activityEpoch++;
    notify(state.paused ? '本页已暂停；已发出的站点请求可能继续完成' : '本页已恢复自动处理');
    registerMenus();
    scheduleScan(0);
    updateShortcutBar();
  }

  let shortcutBar = null;
  let shortcutHidden = false;
  function ensureShortcutBar() {
    if (!document.body || typeof document.createElement !== 'function' || shortcutHidden) return null;
    if (shortcutBar?.isConnected) return shortcutBar;
    const bar = document.createElement('div');
    bar.id = 'bce-shortcut';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'B站评论工具');
    bar.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483000;font:13px/1.4 system-ui;';
    const shadow = bar.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<style>
      .bar { display:flex; align-items:center; gap:6px; padding:6px; border-radius:10px;
        background:rgba(24,25,28,.92); color:#fff; box-shadow:0 6px 20px rgba(0,0,0,.25); }
      button { border:0; border-radius:6px; background:transparent; color:#fff; font:12px system-ui;
        padding:5px 7px; cursor:pointer; }
      button:hover { background:rgba(255,255,255,.16); }
      [data-status] { color:#b8c0c8; font-size:11px; padding:0 4px; white-space:nowrap; }
      [data-action="close"] { color:#b8c0c8; font-size:15px; padding:2px 6px; }
    </style><div class="bar">
      <button type="button" data-action="tools">评论工具</button>
      <button type="button" data-action="up">只看 UP 主</button>
      <button type="button" data-action="pause">暂停本页</button>
      <span data-status></span>
      <button type="button" data-action="close" aria-label="隐藏快捷栏">×</button>
    </div>`;
    shadow.addEventListener('click', (event) => {
      const action = event.target?.closest?.('button')?.dataset?.action;
      if (!action) return;
      if (action === 'tools') openCommentSearch('');
      else if (action === 'up') {
        showCommentTools();
        commentToolsApi?.up();
      } else if (action === 'pause') togglePaused();
      else if (action === 'close') {
        shortcutHidden = true;
        bar.remove();
        shortcutBar = null;
      }
    });
    document.body.append(bar);
    shortcutBar = bar;
    return bar;
  }

  function updateShortcutBar() {
    if (!document.body || typeof document.createElement !== 'function') return;
    const contexts = [...commentContexts.values()];
    if (!contexts.length) {
      if (shortcutBar) shortcutBar.hidden = true;
      return;
    }
    const bar = ensureShortcutBar();
    if (!bar) return;
    bar.hidden = false;
    const coverage = scopeCoverage(contexts[0]);
    const status = bar.shadowRoot?.querySelector('[data-status]');
    if (status) {
      status.textContent = `已读 ${coverage.roots} 顶 / ${coverage.replies} 回 · 剩余 ${Math.max(0, budgetLeft())}`;
    }
    const pause = bar.shadowRoot?.querySelector('[data-action="pause"]');
    if (pause) pause.textContent = state.paused ? '恢复本页' : '暂停本页';
  }

  function openDialog(title, markup) {
    const dialog = document.createElement('dialog');
    dialog.style.cssText = 'max-width:min(90vw,42rem);max-height:85vh;overflow:auto;padding:1.25rem;color:#18191c;background:white;border:1px solid #ddd;border-radius:8px;font:15px system-ui';
    dialog.innerHTML = `<h2>${title}</h2>${markup}`;
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    document.body.append(dialog);
    dialog.showModal();
    return dialog;
  }

  function showSettings() {
    if (extensionMode()) {
      notify('请从浏览器扩展图标打开「扩展设置」。');
      return;
    }
    const dialog = openDialog('B 站评论展开设置', `
      <form method="dialog">
        <p><label>速率预设 <select name="preset"><option value="balanced">平衡</option>
          <option value="economy">省请求</option><option value="custom">自定义</option></select></label></p>
        <p><label>预展开范围（上下各多少倍有效视口，0 为仅可见）
          <input name="viewportMargin" type="number" min="0" max="2" step="0.25" required></label></p>
        <p><label><input name="catchUp" type="checkbox"> 空闲时补展开经过的楼层</label></p>
        <details><summary>高级设置</summary>
          <p><label>最小触发间隔（毫秒） <input name="triggerGap" type="number" min="300" max="2000" required></label></p>
          <p><label>脚本在途任务上限 <input name="maxInFlight" type="number" min="1" max="2" required></label></p>
          <p><label>每楼页数上限（含首包） <input name="maxPages" type="number" min="1" max="10" required></label></p>
          <p><label>本页脚本触发预算（含重试和分页） <input name="pageBudget" type="number" min="1" max="300" required></label></p>
        </details>
        <p><button type="submit">保存</button> <button type="button" data-defaults>恢复默认值</button>
          <button type="button" data-cancel>取消</button></p>
      </form>`);
    const form = dialog.querySelector('form');
    const fields = form.elements;
    const initialOptions = { ...state.options };
    function showPreset() {
      const values = PRESETS[fields.preset.value];
      for (const key of ['triggerGap', 'maxInFlight']) {
        fields[key].readOnly = !!values;
        if (values) fields[key].value = values[key];
      }
    }
    function fill(options) {
      fields.preset.value = options.preset;
      fields.catchUp.checked = options.catchUp;
      for (const key of Object.keys(OPTION_RANGES)) fields[key].value = options[key];
      showPreset();
    }
    fill(state.options);
    fields.preset.addEventListener('change', showPreset);
    dialog.querySelector('[data-defaults]').addEventListener('click', () => fill(DEFAULT_OPTIONS));
    dialog.querySelector('[data-cancel]').addEventListener('click', () => dialog.close());
    form.addEventListener('submit', () => {
      const values = { version: DEFAULT_OPTIONS.version, preset: fields.preset.value, catchUp: fields.catchUp.checked };
      for (const key of Object.keys(OPTION_RANGES)) values[key] = fields[key].valueAsNumber;
      const changes = Object.fromEntries(Object.entries(values)
        .filter(([key, value]) => value !== initialOptions[key]));
      setOptions({ ...state.options, ...changes });
    });
  }

  function diagnose() {
    const report = buildReport();
    console.log(TAG, '当前评论区诊断：', report);
  }

  // 结构化诊断报告（反馈问题时请一并提供）
  function pageType() {
    const { hostname, pathname } = new URL(location.href);
    if (hostname === 'space.bilibili.com') return 'space';
    if (hostname === 't.bilibili.com') return 'dynamic';
    return pathname.match(/(?:^|\/)(video|bangumi\/play|medialist\/play|opus)\//)?.[1] ?? 'other';
  }

  function blockerFor(r, st, position, button, t) {
    if (st?.status === 'manual') return 'manual';
    if (st?.status === 'failed') return 'failed';
    if (inflight.has(r)) return 'inFlight';
    if (st?.status === 'done') return st.pages?.status ?? 'expanded';
    if (!button && !(st?.before && typeof r.getList === 'function')) return r.shadowRoot ? 'noButton' : 'shadowUnavailable';
    if (!isActive()) return state.enabled ? (state.paused ? 'paused' : 'background') : 'disabled';
    if (r.showSpinner) return 'siteLoading';
    const login = loginOf(r);
    if (login !== 'available') return login === 'unknown' ? 'loginUnknown' : 'loginUnavailable';
    if (!isNear(position.zone) && !(position.zone === 'far' && state.options.catchUp && seen.has(r)
      && state.stats.catchUp < CONFIG.catchUpBudget)) return 'outOfRange';
    if (st && st.notBefore > t) return 'backoff';
    if (state.stats.dispatched >= state.options.pageBudget) return 'budget';
    return dispatchWait(t) ? 'throttled' : 'ready';
  }

  function buildReport() {
    syncLocation();
    const t = now();
    const hosts = [];
    const layout = new WeakMap();
    let oldest = pagingRequest ? t - pagingRequest.startedAt : 0;
    for (const r of inflight) oldest = Math.max(oldest, t - (rstates.get(r)?.since ?? t));
    for (const host of getHosts()) {
      const sr = host.shadowRoot;
      const h = {
        shadow: !!sr,
        loaded: isHostLoaded(host),
        threads: sr ? sr.querySelectorAll('bili-comment-thread-renderer').length : 0,
        renderers: 0,
        viewMore: 0,
        pager: 0,
        login: { available: 0, unavailable: 0, unknown: 0 },
        api: { getList: 0, handleChangePage: 0 },
        reasons: {},
        pagination: {},
        samples: [],
      };
      const samples = [];
      for (const r of replyRenderers(host)) {
        const st = rstates.get(r);
        const button = !!viewMoreButton(r);
        const position = positionOf(r, layout);
        const reason = blockerFor(r, st, position, button, t);
        h.renderers++;
        h.login[loginOf(r)]++;
        if (typeof r.getList === 'function') h.api.getList++;
        if (typeof r.handleChangePage === 'function') h.api.handleChangePage++;
        if (button) h.viewMore++;
        if (r.showPagination) h.pager++;
        h.reasons[reason] = (h.reasons[reason] ?? 0) + 1;
        if (st?.pages) h.pagination[st.pages.status] = (h.pagination[st.pages.status] ?? 0) + 1;
        if (button || st?.status === 'pending' || st?.status === 'failed' || st?.pages?.status === 'unknown') {
          samples.push({ reason, zone: position.zone, button, attempts: st?.attempts ?? 0,
            list: replyList(r).length, spinner: r.showSpinner === true, ageMs: st?.status === 'pending' ? Math.round(t - st.since) : null });
        }
      }
      h.samples = samples.sort((a, b) => (b.ageMs ?? -1) - (a.ageMs ?? -1)).slice(0, 5);
      hosts.push(h);
    }
    return {
      version: VERSION,
      time: new Date().toISOString(),
      pageType: pageType(),
      rewrites: state.rewrites,
      uptimeSec: Math.round((Date.now() - state.startedAt) / 1000),
      settings: { enabled: state.enabled, paused: state.paused, loadAllPages: state.loadAllPages, autoScroll: state.autoScroll, ...state.options },
      stats: { ...state.stats },
      sessionStats: Object.fromEntries(Object.entries(state.stats).map(([key, value]) => [key, state.previousStats[key] + value])),
      queue: { hostStatus: hosts.length ? 'found' : 'missing', inFlight: activeCount(), oldestMs: Math.round(oldest),
        nextScanInMs: Number.isFinite(scanDue) ? Math.max(0, Math.round(scanDue - t)) : null,
        budgetRemaining: Math.max(0, state.options.pageBudget - state.stats.dispatched) },
      errors: [...state.errors],
      gm: {
        registerMenu: typeof GM_registerMenuCommand,
        unregisterMenu: typeof GM_unregisterMenuCommand,
        getValue: typeof GM_getValue,
        setValue: typeof GM_setValue,
        setClipboard: typeof GM_setClipboard,
      },
      viewport: { w: window.innerWidth, h: window.innerHeight },
      hosts,
    };
  }

  function copyReport() {
    const dialog = openDialog('诊断报告预览', `
      <textarea aria-label="脱敏诊断报告" rows="14" cols="70" style="max-width:100%;box-sizing:border-box" readonly></textarea>
      <p aria-live="polite"></p>
      <button type="button" data-copy>复制</button>
      <form method="dialog" style="display:inline"><button>关闭</button></form>`);
    const text = JSON.stringify(buildReport(), null, 2);
    const preview = dialog.querySelector('textarea');
    const status = dialog.querySelector('[aria-live]');
    preview.value = text;
    dialog.querySelector('[data-copy]').addEventListener('click', async () => {
      if (typeof GM_setClipboard === 'function') {
        try {
          await GM_setClipboard(text, 'text');
          status.textContent = '已复制';
          return;
        } catch (e) {
          recordError('管理器剪贴板', e);
        }
      }
      try {
        await navigator.clipboard.writeText(text);
        status.textContent = '已复制';
      } catch (e) {
        preview.select();
        status.textContent = '自动复制失败，已选中文本，请手动复制。';
      }
    });
  }

  // ============================================================
  // 评论工具：只读采集、搜索和快照
  // ============================================================
  const COMMENT_LIMIT = 5000;
  const COMMENT_BYTES = 8 * 1024 * 1024;
  const RECORD_LIMIT = 200;
  const RECORD_BYTES = 5 * 1024 * 1024;
  const RECORD_PREFIX = 'BCE_RECORD_';
  const RECORD_META_PREFIX = 'BCE_RECORD_TITLE_';
  const encoder = new TextEncoder();
  const commentContexts = new Map();
  const retiredHosts = new WeakMap();
  const anonymousKeys = new WeakMap();
  let anonymousSequence = 0;
  let commentReadTimer = 0;
  let commentToolsDialog = null;
  let updateCommentTools = null;
  let commentToolsApi = null; // 当前打开的面板，供楼层工具调用
  const byteSize = (value) => encoder.encode(JSON.stringify(value)).length;
  const plainText = (value) => typeof value === 'string' ? value : '';
  const normalizeSearch = (value) => value.normalize('NFKC').toLowerCase();

  function digits(value) {
    if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
    if (!['number', 'bigint', 'string'].includes(typeof value)) return null;
    const text = String(value);
    return /^\d+$/.test(text) ? text.replace(/^0+(?=\d)/, '') : null;
  }

  function parseUid(value) {
    const text = value.trim();
    const direct = digits(text);
    if (direct) return direct === '0' ? null : direct;
    try {
      const url = new URL(text);
      if (url.origin !== 'https://space.bilibili.com' || url.username || url.password) return null;
      const uid = digits(url.pathname.split('/')[1]);
      return uid === '0' ? null : uid;
    } catch {
      return null;
    }
  }

  function sourcePage() {
    const url = new URL(location.href);
    const part = url.searchParams.get('p');
    url.search = '';
    url.hash = '';
    if (pageType() === 'video' && part && /^\d+$/.test(part)) url.searchParams.set('p', part);
    return url.href;
  }

  /** 来源链接是否能回到具体内容；空间弹层和列表播放可能只能回到宿主页。 */
  function sourceExact(type, url) {
    try {
      const parsed = new URL(url);
      if (type === 'video') return /\/video\/(?:BV|av)[\da-z]+/i.test(parsed.pathname);
      if (type === 'bangumi/play') return /\/(?:ep|ss)\d+/i.test(parsed.pathname);
      if (type === 'opus' || type === 'dynamic') return true;
      return false;
    } catch {
      return false;
    }
  }

  function videoPath(url) {
    try {
      const link = new URL(url, location.origin);
      return link.hostname === 'www.bilibili.com' ? link.pathname.match(/\/video\/((?:BV|av)[\da-z]+)\/?$/i)?.[1] : null;
    } catch {
      return null;
    }
  }

  function verifiedUploader() {
    if (pageType() !== 'video') return null;
    const video = videoPath(location.href);
    if (!video) return null;
    const candidates = new Set();
    for (const node of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const data = JSON.parse(node.textContent);
        if (data?.['@type'] !== 'VideoObject' || videoPath(data.url ?? data['@id']) !== video) continue;
        const uid = parseUid(plainText(data.author?.url ?? data.author?.['@id']));
        if (uid) candidates.add(uid);
      } catch {
        // 与当前视频无关或不是可解析的结构化数据。
      }
    }
    return candidates.size === 1 ? [...candidates][0] : null;
  }

  const sameHostContent = (left, right) => left && right && left.type === right.type && left.oid === right.oid;

  function hostContent(host) {
    const raw = host.getAttribute('data-params') || '';
    let parsed;
    const csv = raw.match(/^(\d+),(\d+)$/);
    if (csv) parsed = { type: csv[1], oid: csv[2] };
    else {
      try { parsed = JSON.parse(raw); } catch { parsed = Object.fromEntries(new URLSearchParams(raw)); }
    }
    const oid = digits(parsed?.oid ?? host.oid);
    const type = digits(parsed?.type ?? host.type);
    return oid && oid !== '0' && type && type !== '0' ? { oid, type } : null;
  }

  function commentContext(host) {
    const source = sourcePage();
    const identity = hostContent(host);
    const rawHost = host.getAttribute('data-params') || '';
    const retired = retiredHosts.get(host);
    if (retired) {
      const sourceChanged = retired.source !== source
        && !(videoPath(retired.source) && videoPath(retired.source) === videoPath(source));
      const unchanged = retired.identity && identity ? sameHostContent(retired.identity, identity) : retired.rawHost === rawHost;
      if (sourceChanged && unchanged && retired.thread === host.shadowRoot?.querySelector('bili-comment-thread-renderer')) return null;
      retiredHosts.delete(host);
    }
    let context = commentContexts.get(host);
    if (context && (context.source !== source || (identity || context.identity ? !sameHostContent(context.identity, identity) : context.rawHost !== rawHost))) {
      commentContexts.delete(host);
      context = null;
    }
    if (!context) {
      context = { source, identity, rawHost, type: pageType(), items: new Map(), caps: new Map(),
        skippedKeys: new Set(), bytes: 0, evicted: false, uploader: null, thread: null, version: 0, hasShadow: false };
      commentContexts.set(host, context);
    }
    return context;
  }

  function resetCommentReading() {
    for (const [host, context] of commentContexts) {
      retiredHosts.set(host, { source: context.source, identity: context.identity, rawHost: context.rawHost, thread: context.thread });
    }
    commentContexts.clear();
  }

  function itemPayload(renderer) {
    for (const value of [renderer?.comment, renderer?.data, renderer?.reply, renderer?.item, renderer?.commentData]) {
      if (value && typeof value === 'object' && (value.content || value.member || value.rpid_str || value.rpid)) return value;
    }
    return null;
  }

  function directCommentId(data) {
    const id = digits(data?.rpid_str ?? data?.rpid);
    return id === '0' ? null : id;
  }

  function projectComment(data, element, isRoot, rootId, sourceRank = 2) {
    const shadow = element?.shadowRoot;
    const body = shadow?.querySelector('#message, #content #message, bili-rich-text');
    const message = plainText(data?.content?.message) || plainText(body?.innerText ?? body?.textContent);
    if (!message.trim()) return null;
    const id = directCommentId(data) || directCommentId({ rpid_str: element?.getAttribute('data-rpid') });
    if (!id && !element && (!data || typeof data !== 'object')) return null;
    const token = element || data;
    if (!id && !anonymousKeys.has(token)) anonymousKeys.set(token, `local:${++anonymousSequence}`);
    const directParent = digits(data?.parent_str ?? data?.parent);
    const parentId = !isRoot && directParent && directParent !== '0' && directParent !== id ? directParent : null;
    const authorAnchor = shadow?.querySelector('#user-name a, #user a[href*="space.bilibili.com"], a#user-name');
    const uid = digits(data?.mid_str ?? data?.member?.mid_str ?? data?.member?.mid ?? data?.mid)
      || parseUid(plainText(authorAnchor?.href));
    const nickname = plainText(data?.member?.uname) || plainText(authorAnchor?.textContent?.trim());
    const seconds = Number(data?.ctime);
    return {
      key: id || anonymousKeys.get(token), id, rootId: isRoot ? id || rootId || anonymousKeys.get(token) : rootId,
      parentId, level: isRoot ? 'root' : 'reply', text: message,
      author: { uid: uid && uid !== '0' ? uid : null, nickname },
      publishedAt: Number.isFinite(seconds) && seconds > 0 && seconds < 8.64e12 ? new Date(seconds * 1000).toISOString() : null,
      sourceRank, // 2＝当前页/渲染条目，1＝楼层预览；不写入记录快照
    };
  }

  function putComment(context, item) {
    const old = context.items.get(item.key);
    if (!old && (context.items.size >= COMMENT_LIMIT || context.bytes >= COMMENT_BYTES)) {
      // 缓存满时，当前仍挂载但尚未建立索引的条目保持跳过；避免每轮插入后又被淘汰。
      if (!context.skippedKeys.has(item.key)) {
        context.skippedKeys.add(item.key);
        context.version++;
      }
      return;
    }
    let relationConflict = false;
    if (old) {
      const original = old.comment;
      if (original.level !== item.level || original.rootId !== item.rootId) return;
      // 预览不是新版本的证据：它只能补缺，不能覆盖已确认的当前页正文。
      const keepOriginal = (original.sourceRank || 0) > (item.sourceRank || 0);
      relationConflict = original.sourceRank === item.sourceRank
        && (old.relationConflict || !!(original.parentId && item.parentId && original.parentId !== item.parentId));
      if (keepOriginal) relationConflict = old.relationConflict;
      item.parentId = relationConflict ? null : keepOriginal ? original.parentId : item.parentId || original.parentId;
      if (keepOriginal) {
        item.text = original.text;
        item.author = { ...original.author };
        item.publishedAt = original.publishedAt;
      } else if (original.author.uid && item.author.uid && original.author.uid !== item.author.uid) {
        item.author = original.author;
      } else {
        item.author.uid ||= original.author.uid;
        item.author.nickname ||= original.author.nickname;
      }
      item.publishedAt ||= original.publishedAt;
      item.sourceRank = Math.max(original.sourceRank || 0, item.sourceRank || 0);
      item.observedAt = original.observedAt;
      if (JSON.stringify(item) === JSON.stringify(original) && relationConflict === old.relationConflict) return;
    }
    item.observedAt = new Date().toISOString();
    const bytes = byteSize(item) + item.text.length * 2;
    const nextBytes = context.bytes - (old?.bytes ?? 0) + bytes;
    if (nextBytes > COMMENT_BYTES) {
      if (old) {
        context.items.delete(item.key);
        context.bytes -= old.bytes;
        context.evicted = true;
      }
      if (old || !context.skippedKeys.has(item.key)) context.version++;
      context.skippedKeys.add(item.key);
      return;
    }
    context.items.set(item.key, { comment: item, normalized: normalizeSearch(item.text), bytes, relationConflict });
    context.skippedKeys.delete(item.key);
    context.bytes = nextBytes;
    context.version++;
  }

  function readCommentHost(host, context) {
    const shadow = host.shadowRoot;
    if (context.hasShadow !== !!shadow) context.version++;
    context.hasShadow = !!shadow;
    if (!shadow) return;
    observeHost(host);
    const threads = shadow.querySelectorAll('bili-comment-thread-renderer');
    context.thread = threads[0] ?? null;
    const live = new Set();
    const observations = new Map();
    function observe(item) {
      const previous = observations.get(item.key);
      if (!previous || item.sourceRank >= previous.sourceRank) observations.set(item.key, item);
    }
    const caps = context.caps;
    for (const thread of threads) {
      const root = thread.shadowRoot;
      if (!root) continue;
      const renderer = root.querySelector('bili-comment-renderer#comment, bili-comment-renderer');
      const replies = root.querySelector('bili-comment-replies-renderer');
      if (observer) {
        observeRoot(root);
        observeRoot(renderer?.shadowRoot);
        observeRoot(replies?.shadowRoot);
      }
      const data = itemPayload(renderer) || itemPayload(thread);
      const rowOid = digits(data?.oid_str ?? data?.oid ?? thread.oid);
      const rowType = digits(data?.type ?? thread.type);
      if (context.identity && ((rowOid && rowOid !== '0' && rowOid !== context.identity.oid)
        || (rowType && rowType !== '0' && rowType !== context.identity.type))) continue;
      const stableRoot = directCommentId(data) || directCommentId({ rpid_str: replies?.root });
      const top = projectComment(data, renderer, true, stableRoot);
      if (top) {
        live.add(top.key);
        observe(top);
      }
      const floor = top?.rootId || stableRoot;
      if (!floor) continue;
      const rawCount = data?.rcount ?? data?.count ?? replies?.count;
      const expected = Number(rawCount);
      if (rawCount != null && Number.isSafeInteger(expected) && expected >= 0 && caps.get(floor) !== expected) {
        caps.set(floor, expected);
        context.version++;
      }
      const replyElements = replies?.shadowRoot?.querySelectorAll('bili-comment-reply-renderer, bili-comment-renderer') || [];
      for (const element of replyElements) {
        const payload = itemPayload(element);
        const rootId = digits(payload?.root_str ?? payload?.root);
        if (rootId && rootId !== '0' && floor !== rootId) continue;
        const item = projectComment(payload, element, false, floor, 2);
        if (item) {
          live.add(item.key);
          observe(item);
        }
      }
      // 同一轮里，当前页/渲染条目优先于楼层预览；预览只用于补缺。
      const previewPackages = Array.isArray(data?.replies) ? data.replies : [];
      const currentPackages = replyList(replies || {});
      const packages = [
        ...previewPackages.map((item) => ({ item, rank: 1 })),
        ...currentPackages.map((item) => ({ item, rank: 2 })),
      ];
      for (const { item: itemData, rank } of packages) {
        const rootId = digits(itemData?.root_str ?? itemData?.root);
        if (rootId && rootId !== '0' && floor !== rootId) continue;
        const item = projectComment(itemData, null, false, floor, rank);
        if (item) {
          live.add(item.key);
          observe(item);
        }
      }
    }
    // 先为这一轮的新条目腾出空间，避免每轮插入后又淘汰。
    for (const key of context.skippedKeys) {
      if (!live.has(key)) {
        context.skippedKeys.delete(key);
        context.version++;
      }
    }
    const incoming = [...observations.keys()].filter((key) => !context.items.has(key)).length;
    if (context.items.size + incoming > COMMENT_LIMIT || context.bytes > COMMENT_BYTES * 0.9) {
      for (const key of [...context.items.keys()]) {
        if (live.has(key)) continue;
        const entry = context.items.get(key);
        context.bytes -= entry.bytes;
        context.items.delete(key);
        context.skippedKeys.delete(key);
        context.evicted = true;
        context.version++;
        if (context.items.size + incoming <= COMMENT_LIMIT && context.bytes <= COMMENT_BYTES * 0.9) break;
      }
    }
    for (const item of observations.values()) putComment(context, item);
    // 当前仍挂载的条目超过上限时保留，只淘汰已卸载的旧内容。
    if (context.items.size > COMMENT_LIMIT || context.bytes > COMMENT_BYTES) {
      for (const key of [...context.items.keys()]) {
        if (live.has(key)) continue;
        const entry = context.items.get(key);
        context.bytes -= entry.bytes;
        context.items.delete(key);
        context.skippedKeys.delete(key);
        context.evicted = true;
        context.version++;
        if (context.items.size <= COMMENT_LIMIT && context.bytes <= COMMENT_BYTES) break;
      }
    }
    if (caps.size > COMMENT_LIMIT) {
      for (const key of caps.keys()) {
        if (!live.has(key)) caps.delete(key);
        if (caps.size <= COMMENT_LIMIT) break;
      }
      while (caps.size > COMMENT_LIMIT) caps.delete(caps.keys().next().value);
    }
  }

  function refreshCommentTools() {
    if (document.hidden) return;
    try {
      syncLocation();
      const hosts = new Set(getHosts());
      for (const host of commentContexts.keys()) {
        if (!hosts.has(host)) commentContexts.delete(host);
      }
      const metadataUploader = verifiedUploader();
      for (const host of hosts) {
        const context = commentContext(host);
        if (!context) continue;
        const hostUploader = context.identity && digits(host.oid) === context.identity.oid
          && digits(host.type) === context.identity.type ? digits(host.upMid) : null;
        const uploader = metadataUploader && hostUploader && hostUploader !== '0' && metadataUploader !== hostUploader
          ? null : metadataUploader || (hostUploader !== '0' ? hostUploader : null);
        if (context.uploader !== uploader) {
          context.uploader = uploader;
          context.version++;
        }
        readCommentHost(host, context);
      }
      updateShortcutBar();
      updateCommentTools?.();
    } catch (e) {
      recordError('读取评论工具数据', e);
    }
  }

  function scheduleCommentReading() {
    if (commentReadTimer || document.hidden) return;
    commentReadTimer = setTimeout(() => {
      commentReadTimer = 0;
      refreshCommentTools();
    }, 250);
  }

  function searchTerms(query) {
    const parts = [];
    const tokens = query.match(/"[^"]*"|[^"\s]+|"/gu) || [];
    for (const token of tokens) {
      if (token === '"') return null;
      const text = token.startsWith('"') ? token.slice(1, -1) : token;
      if (text.trim()) parts.push(normalizeSearch(text));
    }
    return parts;
  }

  function findComments(context, terms, level, author) {
    const matches = [];
    for (const { comment, normalized } of context.items.values()) {
      if (level !== 'all' && comment.level !== level) continue;
      if (author?.uid && comment.author.uid !== author.uid) continue;
      if (author?.nickname && (comment.author.uid || normalizeSearch(comment.author.nickname) !== author.nickname)) continue;
      if (terms.every((term) => normalized.includes(term))) matches.push(comment);
    }
    return matches;
  }

  function floorItems(context, rootId) {
    if (!rootId) return [];
    const items = [];
    for (const { comment } of context.items.values()) {
      if (comment.rootId === rootId) items.push(comment);
    }
    return items;
  }

  function recordScope(context, selected, scope, descendants) {
    if (scope === 'single') return { comments: [selected], gap: false };
    const items = floorItems(context, selected.rootId);
    if (scope === 'floor') {
      return { comments: items.length ? [...items.filter((c) => c.level === 'root'), ...items.filter((c) => c.level === 'reply')] : [selected],
        gap: !items.some((c) => c.level === 'root') };
    }
    const byId = new Map(items.filter((c) => c.id).map((c) => [c.id, c]));
    const cyclic = new Set();
    const visited = new Set();
    for (const item of byId.values()) {
      const path = new Set();
      let current = item;
      while (current && !visited.has(current.id)) {
        if (path.has(current.id)) {
          let member = current;
          do {
            cyclic.add(member.id);
            member = byId.get(member.parentId);
          } while (member !== current);
          break;
        }
        path.add(current.id);
        current = byId.get(current.parentId);
      }
      for (const id of path) visited.add(id);
    }
    const children = new Map();
    for (const item of items) {
      if (cyclic.has(item.id) || !byId.has(item.parentId)) continue;
      if (!children.has(item.parentId)) children.set(item.parentId, []);
      children.get(item.parentId).push(item);
    }
    const chain = [selected];
    const seenIds = new Set([selected.key]);
    let ancestor = selected;
    let gap = false;
    while (ancestor.level !== 'root') {
      const parent = cyclic.has(ancestor.id) ? null : byId.get(ancestor.parentId);
      if (!parent || seenIds.has(parent.key)) {
        gap = true;
        break;
      }
      chain.unshift(parent);
      seenIds.add(parent.key);
      ancestor = parent;
    }
    if (descendants && selected.id) {
      const queue = [...(children.get(selected.id) || [])];
      for (let i = 0; i < queue.length; i++) {
        const item = queue[i];
        if (seenIds.has(item.key)) {
          gap = true;
          continue;
        }
        chain.push(item);
        seenIds.add(item.key);
        if (item.id) queue.push(...(children.get(item.id) || []));
      }
    }
    return { comments: chain, gap };
  }

  function scopeCoverage(context, rootId = null) {
    let roots = 0;
    let replies = 0;
    const byRoot = new Map();
    for (const { comment } of context.items.values()) {
      if (rootId && rootId !== comment.rootId) continue;
      if (comment.level === 'root') roots++;
      else {
        replies++;
        if (comment.id) byRoot.set(comment.rootId, (byRoot.get(comment.rootId) ?? 0) + 1);
      }
    }
    let incomplete = 0;
    let unknown = 0;
    for (const [id, total] of context.caps) {
      if (rootId && id !== rootId) continue;
      if ((byRoot.get(id) ?? 0) < total) incomplete++;
    }
    if (rootId && !context.caps.has(rootId)) unknown++;
    return { roots, replies, incomplete, unknown, evicted: context.evicted,
      skipped: context.skippedKeys?.size ?? 0,
      expected: rootId ? context.caps.get(rootId) ?? null : null };
  }

  function commentAuthors(context) {
    const authors = new Map();
    for (const { comment: { author } } of context.items.values()) {
      if (!author.uid && !author.nickname) continue;
      const key = author.uid ? `uid:${author.uid}` : `name:${normalizeSearch(author.nickname)}`;
      if (!authors.has(key)) authors.set(key, { ...author, names: new Set() });
      if (author.nickname) authors.get(key).names.add(author.nickname);
    }
    return authors;
  }

  function locateComment(context, item) {
    refreshCommentTools();
    const host = [...commentContexts].find(([, candidate]) => candidate === context)?.[0];
    if (!host || !item.id) return false;
    for (const thread of host.shadowRoot?.querySelectorAll('bili-comment-thread-renderer') || []) {
      const root = thread.shadowRoot;
      const top = root?.querySelector('bili-comment-renderer#comment, bili-comment-renderer');
      const replies = root?.querySelector('bili-comment-replies-renderer');
      const pool = item.level === 'root' ? [top] : replies?.shadowRoot?.querySelectorAll('bili-comment-reply-renderer, bili-comment-renderer') || [];
      for (const el of pool) {
        if (!el?.isConnected || !el.getClientRects().length) continue;
        const id = directCommentId(itemPayload(el)) || (el === top && directCommentId(itemPayload(thread))) || digits(el.getAttribute('data-rpid'));
        if (id !== item.id) continue;
        commentToolsDialog?.close();
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.animate([{ outline: '2px solid #00aeec' }, { outline: '2px solid transparent' }], { duration: 1800 });
        return true;
      }
    }
    return false;
  }

  const scopeTitle = { single: '单条评论', floor: '整楼', chain: '回复链' };
  // 浏览器扩展把记录保存在扩展自己的存储里；页面世界只负责生成预览。
  const extensionMode = () => !!(window.BCE_EXTENSION && window.BCE_EXTENSION.version);
  const storedMethod = () => !extensionMode() && typeof GM_setValue === 'function' && typeof GM_getValue === 'function'
    && typeof GM_listValues === 'function' && typeof GM_deleteValue === 'function';
  let recordWrite = Promise.resolve();

  function validRecord(value, id) {
    return value && value.schemaVersion === 1 && value.id === id && typeof value.title === 'string'
      && Object.hasOwn(scopeTitle, value.scope) && typeof value.savedAt === 'string' && Number.isFinite(Date.parse(value.savedAt))
      && Array.isArray(value.comments) && value.comments.length > 0
      && value.comments.every((item) => item && typeof item.text === 'string' && item.author && typeof item.author.nickname === 'string');
  }

  async function listCommentRecords() {
    if (!storedMethod()) throw new Error('当前脚本管理器未提供完整的记录存储接口');
    const keys = (await GM_listValues()).filter((key) => /^BCE_RECORD_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(key));
    const entries = await Promise.all(keys.map(async (key) => {
      const id = key.slice(RECORD_PREFIX.length);
      let value = null;
      let title = null;
      let valueFailed = false;
      let titleFailed = false;
      try { value = await GM_getValue(key, null); } catch { valueFailed = true; }
      try { title = await GM_getValue(RECORD_META_PREFIX + id, null); } catch { titleFailed = true; }
      return { id, value, title: typeof title === 'string' ? title : null, valueFailed, titleFailed };
    }));
    let bytes = 0;
    let invalid = 0;
    let unreadable = 0;
    let titleErrors = 0;
    const records = [];
    for (const { value, id, title, valueFailed, titleFailed } of entries) {
      bytes += byteSize(value ?? null) + byteSize(title);
      if (valueFailed) {
        unreadable++;
        continue;
      }
      if (validRecord(value, id)) {
        // 标题读取失败时仍展示正文，标题回落到记录保存时的值。
        if (titleFailed) titleErrors++;
        records.push({ ...value, title: titleFailed ? value.title : title ?? value.title });
      } else {
        invalid++;
      }
    }
    records.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
    return { records, bytes, invalid, unreadable, titleErrors, count: keys.length };
  }

  /** 删除格式不支持或已损坏的记录；读取失败的条目保留，避免误删。 */
  async function deleteInvalidRecords() {
    if (!storedMethod()) throw new Error('当前脚本管理器未提供完整的记录存储接口');
    const keys = (await GM_listValues()).filter((key) => /^BCE_RECORD_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(key));
    let removed = 0;
    for (const key of keys) {
      const id = key.slice(RECORD_PREFIX.length);
      let value;
      try { value = await GM_getValue(key, null); } catch { continue; }
      if (validRecord(value, id) || (Number.isInteger(value?.schemaVersion) && value.schemaVersion !== 1)) continue;
      try {
        await GM_deleteValue(key);
        await GM_deleteValue(RECORD_META_PREFIX + id);
        removed++;
      } catch {
        // 删除失败时保留原条目，下一次再试。
      }
    }
    return removed;
  }

  function saveCommentRecord(snapshot) {
    const operation = recordWrite.then(async () => {
      const library = await listCommentRecords();
      if (library.count >= RECORD_LIMIT || library.bytes + byteSize(snapshot) > RECORD_BYTES) {
        throw new Error('达到记录库容量限制，请先导出或删除不需要的旧记录');
      }
      await GM_setValue(RECORD_PREFIX + snapshot.id, snapshot);
    });
    recordWrite = operation.catch(() => {});
    return operation;
  }

  function makeCommentRecord(context, selected, scope, descendants, title) {
    const { comments, gap } = recordScope(context, selected, scope, descendants);
    const coverage = scopeCoverage(context, selected.rootId);
    return {
      schemaVersion: 1, id: crypto.randomUUID(), title, scope, includeDescendants: scope === 'chain' && descendants,
      savedAt: new Date().toISOString(),
      source: { type: context.type, url: context.source, exact: sourceExact(context.type, context.source) },
      coverage: { ...coverage, gap, unknownRelations: scope === 'chain' && floorItems(context, selected.rootId)
        .some((item) => item.level === 'reply' && !item.parentId) },
      comments: comments.map(({ key, id, rootId, parentId, level, text, author, publishedAt, observedAt }) => ({
        key, id, rootId, parentId, level, text, author: { ...author }, publishedAt, observedAt,
      })),
    };
  }

  function recordExport(records, redact) {
    return {
      schemaVersion: 1,
      records: records.map((record) => redact ? {
        ...record, comments: record.comments.map(({ author, ...item }) => ({ ...item, author: { uid: null, nickname: '' } })),
      } : record),
    };
  }

  function downloadCommentRecords(records, redact) {
    const content = JSON.stringify(recordExport(records, redact), null, 2);
    const url = URL.createObjectURL(new Blob([content], { type: 'application/json;charset=utf-8' }));
    const anchor = node('a');
    anchor.href = url;
    anchor.download = 'bilibili-comment-records.json';
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ============================================================
  // 评论工具界面：站点与用户提供的内容始终通过文本节点渲染
  // ============================================================
  function node(tag, text, parent) {
    const element = document.createElement(tag);
    if (text != null) element.textContent = text;
    if (parent) parent.append(element);
    return element;
  }

  function toolButton(parent, text, action) {
    const button = node('button', text, parent);
    button.type = 'button';
    button.addEventListener('click', action);
    return button;
  }

  function toolDialog(title, markup) {
    return openDialog(title, `<form method="dialog" style="text-align:right"><button type="submit">关闭</button></form>${markup}`);
  }

  function coverageText(coverage, forRecord = false) {
    const { roots, replies, incomplete, unknown, expected, evicted, skipped, gap, unknownRelations } = coverage;
    const counts = `已读 ${roots} 条顶层评论、${replies} 条回复。`;
    const unresolved = forRecord && expected !== null ? `原站此楼显示 ${expected} 条回复。`
      : forRecord && unknown ? '原站此楼回复总数未知。' : '';
    return counts + unresolved + (incomplete ? `已知 ${incomplete} 个楼仍有未读回复。` : '')
      + (forRecord ? '' : '全部评论数未知。') + (gap ? '回复链或顶层有缺失，无法确认完整性。' : '')
      + (unknownRelations ? '同楼存在直接回复关系未知的评论。' : '')
      + (skipped ? `另有 ${skipped} 条当前内容超过索引上限，未加入搜索。` : '')
      + (evicted ? '缓存已满，部分此前读取的评论已移出。' : '');
  }

  function commentCaption(item) {
    const name = item.author.nickname || (item.author.uid ? `UID ${item.author.uid}` : '未知作者');
    return [name, item.level === 'root' ? '顶层' : '回复', item.publishedAt && new Date(item.publishedAt).toLocaleString()].filter(Boolean).join(' · ');
  }

  function appendSnippet(parent, text, terms) {
    const normalized = normalizeSearch(text);
    const offsets = terms.map((term) => normalized.indexOf(term)).filter((offset) => offset >= 0);
    const start = text.length === normalized.length && offsets.length ? Math.max(0, Math.min(...offsets) - 25) : 0;
    const end = Math.min(text.length, start + 260);
    if (start) parent.append('…');
    if (normalized.length === text.length && terms.length) {
      // 仅当原文切片能无歧义对应时高亮。
      const spans = [];
      for (const term of terms) {
        let index = normalized.indexOf(term, start);
        while (index >= 0 && index + term.length <= end) {
          if (normalizeSearch(text.slice(index, index + term.length)) === term) spans.push([index, index + term.length]);
          index = normalized.indexOf(term, index + Math.max(1, term.length));
        }
      }
      let cursor = start;
      for (const [begin, stop] of spans.sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
        if (begin < cursor) continue;
        parent.append(text.slice(cursor, begin));
        node('mark', text.slice(begin, stop), parent);
        cursor = stop;
      }
      parent.append(text.slice(cursor, end));
    } else {
      parent.append(text.slice(start, end));
    }
    if (end < text.length) parent.append('…');
  }

  function showRecordPreview(context, item) {
    const dialog = toolDialog('记录评论', `
      <p><label>标题 <input name="recordTitle" maxlength="100"></label></p>
      <p><label>范围 <select name="scope"><option value="single">单条评论</option><option value="floor">整楼（已读）</option>
        <option value="chain">回复链（已确认）</option></select></label>
        <label><input type="checkbox" name="descendants" checked> 包含已读后续回复</label></p>
      <p data-summary></p><ol data-preview></ol>
      <p><label><input type="checkbox" name="redact"> 导出时省略作者昵称和 UID</label></p>
      <p>正文中的姓名、联系方式和 @ 提及仍保留，请在分享前检查。</p>
      <p data-status role="status"></p><div data-actions></div>`);
    const title = dialog.querySelector('[name="recordTitle"]');
    const scope = dialog.querySelector('[name="scope"]');
    const descendants = dialog.querySelector('[name="descendants"]');
    const preview = dialog.querySelector('[data-preview]');
    const status = dialog.querySelector('[data-status]');
    const actions = dialog.querySelector('[data-actions]');
    const redact = dialog.querySelector('[name="redact"]');
    let truncated = true;
    title.value = item.text.trim().replace(/\s+/g, ' ').slice(0, 60);
    let snapshot;
    const titledSnapshot = () => ({ ...snapshot, title: title.value.trim() || scopeTitle[snapshot.scope] });
    function render() {
      snapshot = makeCommentRecord(context, item, scope.value, descendants.checked, scopeTitle[scope.value]);
      const { comments, coverage } = snapshot;
      descendants.disabled = scope.value !== 'chain';
      dialog.querySelector('[data-summary]').textContent = `将记录 ${comments.length} 条。` + (scope.value === 'single' ? '' : coverageText(coverage, true));
      preview.replaceChildren();
      for (const comment of comments.slice(0, truncated ? 20 : comments.length)) {
        const li = node('li', null, preview);
        node('strong', commentCaption(comment), li);
        node('p', comment.text, li).style.whiteSpace = 'pre-wrap';
      }
      if (truncated && comments.length > 20) {
        const more = node('li', null, preview);
        toolButton(more, `预览其余 ${comments.length - 20} 条`, () => { truncated = false; render(); });
      }
    }
    scope.addEventListener('change', () => { truncated = true; render(); });
    descendants.addEventListener('change', render);
    for (const field of [title, scope, descendants]) {
      field.addEventListener('input', () => {
        if (!window.BCE_EXTENSION?.preview) return;
        window.BCE_EXTENSION.preview = null;
        saveButton.disabled = false;
        status.textContent = '预览已更改，请重新交给扩展工作台确认。';
      });
    }
    const saveButton = toolButton(actions, extensionMode() ? '准备在扩展中保存' : '保存到本地记录', async () => {
      saveButton.disabled = true;
      try {
        if (extensionMode()) {
          // 页面只把当前预览交给扩展；真正的持久化在扩展工作台里由用户确认。
          const snapshot = titledSnapshot();
          window.BCE_EXTENSION.preview = snapshot;
          status.textContent = '请保持此预览打开，从浏览器扩展图标选择「保存当前预览」。';
          return;
        }
        await saveCommentRecord(titledSnapshot());
        status.textContent = '已保存。';
      } catch (e) {
        status.textContent = `保存失败：${e.message || '管理器无法写入'}。仍可导出预览。`;
        saveButton.disabled = false;
      }
    });
    if (!extensionMode()) toolButton(actions, '导出 JSON', () => downloadCommentRecords([titledSnapshot()], redact.checked));
    dialog.addEventListener('close', () => {
      if (window.BCE_EXTENSION) window.BCE_EXTENSION.preview = null;
    }, { once: true });
    render();
  }

  function viewSavedCommentRecord(record, changed) {
    const dialog = toolDialog('查看本地记录', `
      <p><label>标题 <input maxlength="100"></label> <span data-rename></span></p>
      <p data-summary></p><p data-source></p><ol data-comments></ol><div data-more></div><p role="status"></p>`);
    const title = dialog.querySelector('input');
    title.value = record.title;
    const status = dialog.querySelector('[role="status"]');
    toolButton(dialog.querySelector('[data-rename]'), '改标题', async () => {
      try {
        if (!await GM_getValue(RECORD_PREFIX + record.id, null)) throw new Error('记录已移除');
        await GM_setValue(RECORD_META_PREFIX + record.id, title.value.trim() || scopeTitle[record.scope]);
        status.textContent = '标题已修改。';
        changed();
      } catch {
        status.textContent = '标题保存失败，请刷新后重试。';
      }
    });
    dialog.querySelector('[data-summary]').textContent = `${scopeTitle[record.scope]} · ${record.comments.length} 条 · ${new Date(record.savedAt).toLocaleString()}。`
      + (record.scope !== 'single' && record.coverage ? coverageText(record.coverage, true) : '');
    const source = dialog.querySelector('[data-source]');
    try {
      const url = new URL(record.source?.url);
      if (url.protocol === 'https:' && ['www.bilibili.com', 't.bilibili.com', 'space.bilibili.com'].includes(url.hostname)) {
        const label = record.source?.type === 'space' ? '打开来源空间'
          : record.source?.exact === false ? '打开来源页面（仅到宿主页）' : '打开来源页面';
        const link = node('a', label, source);
        link.href = url.href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
      }
    } catch {
      source.textContent = '来源页面不可用。';
    }
    const list = dialog.querySelector('[data-comments]');
    const moreContainer = dialog.querySelector('[data-more]');
    let offset = 0;
    function appendPage() {
      for (const item of record.comments.slice(offset, offset + 30)) {
        const li = node('li', null, list);
        node('strong', commentCaption(item), li);
        node('p', item.text, li).style.whiteSpace = 'pre-wrap';
      }
      offset += 30;
      moreContainer.replaceChildren();
      if (offset < record.comments.length) toolButton(moreContainer, '显示更多', appendPage);
    }
    appendPage();
  }

  function renderCommentLibrary(panel) {
    if (extensionMode()) {
      // 扩展版把记录保存在扩展自己的界面里；页面只提供「记录…」预览。
      panel.innerHTML = `<h3>本地记录</h3>
        <p>从浏览器扩展图标选择「本地记录」，即可查看、改名、删除或导出。也可以从搜索结果的「记录…」交接当前预览。</p>`;
      return () => {};
    }
    panel.innerHTML = `<h3>本地记录</h3><p data-library-status role="status"></p>
      <p><label><input data-library-redact type="checkbox"> 导出时省略作者昵称和 UID</label></p>
      <p>正文中的个人信息不会自动移除。</p><div data-library-actions></div><div data-library-repair></div><ul data-library-list></ul>`;
    const status = panel.querySelector('[data-library-status]');
    const list = panel.querySelector('[data-library-list]');
    const repair = panel.querySelector('[data-library-repair]');
    const redact = panel.querySelector('[data-library-redact]');
    let library = [];
    const selections = new Set();
    let refreshVersion = 0;
    async function refresh() {
      const version = ++refreshVersion;
      const result = await listCommentRecords().catch((error) => ({ error }));
      if (version !== refreshVersion || !status.isConnected) return;
      repair.replaceChildren();
      if (result.error) {
        list.replaceChildren();
        library = [];
        status.textContent = `无法读取记录库：${result.error.message || '管理器读取出错'}。可在保存预览中直接导出。`;
        const retry = node('button', '重试', status);
        retry.type = 'button';
        retry.addEventListener('click', () => void refresh());
        return;
      }
      const { records, count, invalid, unreadable, titleErrors, bytes } = result;
      library = records;
      status.textContent = `可读记录 ${records.length} 项；占用 ${count}/${RECORD_LIMIT} 项，约 ${Math.ceil(bytes / 1024)}/${RECORD_BYTES / 1024} KiB。`
        + (invalid ? ` ${invalid} 项格式不支持或已损坏，未展示。` : '')
        + (unreadable ? ` ${unreadable} 项读取失败，未展示。` : '')
        + (titleErrors ? ` ${titleErrors} 项标题读取失败，已使用原标题。` : '');
      if (invalid) {
        toolButton(repair, `清理 ${invalid} 项不可读记录…`, async () => {
          if (!window.confirm(`删除 ${invalid} 项格式不支持或已损坏的记录？读取失败的条目会保留。`)) return;
          try {
            const removed = await deleteInvalidRecords();
            await refresh();
            status.textContent = `已清理 ${removed} 项不可读记录。`;
          } catch (e) {
            status.textContent = `清理失败：${e.message || '管理器无法写入'}。`;
          }
        });
      }
      list.replaceChildren();
      for (const record of records) {
        const li = node('li', null, list);
        const check = node('input', null, li);
        check.type = 'checkbox';
        check.setAttribute('aria-label', `选择 ${record.title}`);
        check.checked = selections.has(record.id);
        check.addEventListener('change', () => check.checked ? selections.add(record.id) : selections.delete(record.id));
        li.append(` ${record.title} · ${scopeTitle[record.scope]} · ${record.comments.length} 条 · ${new Date(record.savedAt).toLocaleString()} `);
        toolButton(li, '查看', () => viewSavedCommentRecord(record, refresh));
        toolButton(li, '导出', () => downloadCommentRecords([record], redact.checked));
        toolButton(li, '删除', async () => {
          if (!window.confirm(`删除本地记录「${record.title}」？`)) return;
          try {
            await GM_deleteValue(RECORD_PREFIX + record.id);
            await GM_deleteValue(RECORD_META_PREFIX + record.id);
            selections.delete(record.id);
            refresh();
          } catch {
            status.textContent = '删除失败，请刷新记录库。';
          }
        });
      }
    }
    const actions = panel.querySelector('[data-library-actions]');
    toolButton(actions, '刷新记录库', refresh);
    toolButton(actions, '导出所选记录', () => {
      const chosen = library.filter((record) => selections.has(record.id));
      if (chosen.length) downloadCommentRecords(chosen, redact.checked);
      else status.textContent = '请先勾选要导出的记录。';
    });
    refresh();
    return refresh;
  }

  function showCommentTools() {
    if (commentToolsDialog?.open) return;
    refreshCommentTools();
    const dialog = toolDialog('评论工具', `
      <nav aria-label="评论工具"><button type="button" data-search-tab>搜索</button> <button type="button" data-library-tab>本地记录</button></nav>
      <section data-search>
        <p><label>评论区 <select name="host"></select></label></p>
        <p data-coverage role="status"></p>
        <p><label>关键词 <input type="search" name="query" maxlength="300" placeholder='例如：画质 "很清楚"'></label></p>
        <p><label>范围 <select name="level"><option value="all">全部</option><option value="root">顶层</option><option value="reply">回复</option></select></label>
          <label>排序 <select name="order"><option value="read">读取顺序</option><option value="published">发布时间（最新优先）</option></select></label>
          <label><input type="checkbox" name="group"> 按楼分组</label>
          <label>作者 <select name="author"><option value="any">所有作者</option><option value="up">本页 UP 主</option>
          <option value="uid">指定 UID</option><option value="nickname">按昵称选择</option></select></label></p>
        <p data-uid hidden><label>UID 或个人空间链接 <input name="uid" maxlength="200"></label></p>
        <p data-nickname hidden><label>查找昵称 <input name="nickname" maxlength="100"></label>
          <label>候选 <select name="candidate"></select></label></p>
        <p data-result-status role="status"></p><div data-results></div><div data-pages></div>
      </section>
      <section data-library hidden></section>`);
    commentToolsDialog = dialog;
    const search = dialog.querySelector('[data-search]');
    const libraryPanel = dialog.querySelector('[data-library]');
    const hostSelect = search.querySelector('[name="host"]');
    const query = search.querySelector('[name="query"]');
    const level = search.querySelector('[name="level"]');
    const order = search.querySelector('[name="order"]');
    const group = search.querySelector('[name="group"]');
    const author = search.querySelector('[name="author"]');
    const uid = search.querySelector('[name="uid"]');
    const nickname = search.querySelector('[name="nickname"]');
    const candidate = search.querySelector('[name="candidate"]');
    const coverage = search.querySelector('[data-coverage]');
    const status = search.querySelector('[data-result-status]');
    const resultList = search.querySelector('[data-results]');
    const pages = search.querySelector('[data-pages]');
    let selected = null;
    let contexts = [];
    let lastVersion = -1;
    let page = 0;
    let browse = false;
    let debounce = 0;
    let refreshLibrary;
    const progressUpdates = [];
    const progressTimer = setInterval(() => {
      if (!search.hidden && !document.hidden) progressUpdates.forEach((update) => update());
    }, 500);
    const pageSize = 20;

    function changeTab(isLibrary) {
      search.hidden = isLibrary;
      libraryPanel.hidden = !isLibrary;
      dialog.querySelector('[data-search-tab]').setAttribute('aria-pressed', String(!isLibrary));
      dialog.querySelector('[data-library-tab]').setAttribute('aria-pressed', String(isLibrary));
      if (isLibrary) {
        if (refreshLibrary) refreshLibrary();
        else refreshLibrary = renderCommentLibrary(libraryPanel);
      } else {
        render(true);
        query.focus();
      }
    }

    function render(force = false) {
      if (search.hidden) return;
      const next = [...commentContexts.values()];
      const previous = selected;
      if (contexts.length !== next.length || contexts.some((ctx, index) => ctx !== next[index])) {
        contexts = next;
        selected = contexts.includes(selected) ? selected : contexts[0] ?? null;
        hostSelect.replaceChildren();
        for (const [index, ctx] of contexts.entries()) {
          const option = node('option', `评论区 ${index + 1}`, hostSelect);
          option.value = String(index);
          option.selected = ctx === selected;
        }
        hostSelect.disabled = contexts.length < 2;
        force = true;
      }
      if (previous !== selected) {
        nickname.value = '';
        candidate.value = '';
        page = 0;
        browse = false;
      }
      if (!force && lastVersion === (selected?.version ?? -1)) return;
      lastVersion = selected?.version ?? -1;
      resultList.replaceChildren();
      progressUpdates.length = 0;
      pages.replaceChildren();
      coverage.textContent = selected ? coverageText(scopeCoverage(selected))
        : '暂未找到已确认的评论区。可滚到评论区或打开动态弹层。';
      search.querySelector('[data-uid]').hidden = author.value !== 'uid';
      search.querySelector('[data-nickname]').hidden = author.value !== 'nickname';
      if (!selected || !selected.hasShadow) {
        status.textContent = selected ? '评论区结构暂不可读取。' : '';
        return;
      }
      const terms = searchTerms(query.value);
      let filter = null;
      if (terms === null) {
        status.textContent = '短语缺少闭合的英文双引号。';
        return;
      }
      if (author.value === 'up') {
        if (!selected.uploader) {
          status.textContent = '无法识别当前内容的 UP 主 UID，可改用指定 UID 或昵称。';
          return;
        }
        filter = { uid: selected.uploader };
      } else if (author.value === 'uid') {
        const value = parseUid(uid.value);
        if (!value) {
          status.textContent = '请输入纯数字 UID 或 B 站个人空间链接。';
          return;
        }
        filter = { uid: value };
      } else if (author.value === 'nickname') {
        const value = candidate.value;
        const authors = commentAuthors(selected);
        candidate.replaceChildren(node('option', '选择一位已读作者'));
        candidate.options[0].value = '';
        const term = normalizeSearch(nickname.value.trim());
        for (const [key, info] of authors) {
          if (!term || ![...info.names].some((name) => normalizeSearch(name).includes(term))) continue;
          const label = [...info.names].join(' / ') + (info.uid ? `（UID ${info.uid}）` : '（身份未确认，按昵称匹配）');
          node('option', label, candidate).value = key;
        }
        candidate.value = value;
        if (candidate.selectedIndex === -1) candidate.selectedIndex = 0;
        const chosen = authors.get(candidate.value);
        if (!chosen) {
          status.textContent = term && candidate.options.length === 1 ? '已读范围内无匹配作者。' : '输入昵称，并从候选中选择一位作者。';
          return;
        }
        filter = chosen.uid ? { uid: chosen.uid } : { nickname: normalizeSearch(chosen.nickname) };
      }
      if (author.value === 'any' && !terms.length && level.value === 'all' && !browse) {
        status.textContent = '输入关键词，或选择作者、评论层级以浏览和保存已读内容。';
        toolButton(pages, '浏览所有已读评论', () => {
          browse = true;
          render(true);
        });
        return;
      }
      let results = findComments(selected, terms, level.value, filter);
      if (order.value === 'published') {
        results.sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || ''));
      }
      if (group.checked) {
        const floors = new Map();
        for (const item of results) {
          const key = item.rootId || item.key;
          if (!floors.has(key)) floors.set(key, []);
          floors.get(key).push(item);
        }
        results = [...floors.values()].flat();
      }
      renderResults(results, terms, filter);
    }

    function renderResults(results, terms, filter) {
      resultList.replaceChildren();
      progressUpdates.length = 0;
      pages.replaceChildren();
      const endpoint = Math.max(0, Math.ceil(results.length / pageSize) - 1);
      page = Math.min(page, endpoint);
      const start = page * pageSize;
      const unknown = filter?.uid ? [...selected.items.values()].filter(({ comment }) => !comment.author.uid).length : 0;
      status.textContent = (results.length ? `已读范围内 ${results.length} 条，显示 ${start + 1}–${Math.min(start + pageSize, results.length)}。`
        : '已读取范围内无结果。') + (unknown ? ` ${unknown} 条评论的作者 UID 不可用。` : '');
      const ctx = selected;
      let previousFloor = null;
      for (const item of results.slice(start, start + pageSize)) {
        const floorId = item.rootId || item.key;
        if (group.checked && floorId !== previousFloor) {
          const root = ctx.items.get(floorId)?.comment;
          node('h3', root ? `楼层：${root.text.slice(0, 60)}` : '楼层（顶层未读取）', resultList);
          previousFloor = floorId;
        }
        const card = node('article', null, resultList);
        card.style.cssText = 'border-top:1px solid #ddd;padding:.75em 0;overflow-wrap:anywhere';
        node('strong', commentCaption(item), card);
        appendSnippet(node('p', null, card), item.text, terms);
        if (item.level === 'reply') {
          const root = ctx.items.get(item.rootId)?.comment;
          node('small', root ? `所在楼：${root.text.slice(0, 90)}` : '顶层评论未读取', card);
        }
        const source = node('a', ctx.type === 'space' ? '来源空间'
          : sourceExact(ctx.type, ctx.source) ? '来源页面' : '来源页面（仅到宿主页）', card);
        source.href = ctx.source;
        source.target = '_blank';
        source.rel = 'noopener noreferrer';
        source.style.cssText = 'display:inline-block;margin-top:4px;font-size:12px;color:#00aeec';
        const details = node('details', null, card);
        node('summary', '查看全文与上下文', details);
          node('p', item.text, details).style.whiteSpace = 'pre-wrap';
        if (item.level === 'reply') details.addEventListener('toggle', () => {
          if (!details.open || details.dataset.contextRead) return;
          details.dataset.contextRead = 'yes';
          const { comments, gap } = recordScope(ctx, item, 'chain', false);
          for (const ancestor of comments.filter((parent) => parent !== item)) node('p', `${commentCaption(ancestor)}：${ancestor.text}`, details);
          if (gap) node('p', '部分直接回复关系或上级评论未知。', details);
        });
        toolButton(card, '记录…', () => {
          refreshCommentTools();
          if ([...commentContexts.values()].includes(ctx)) showRecordPreview(ctx, item);
          else status.textContent = '评论区已切换，无法记录旧查询。';
        });
        toolButton(card, '定位原文', () => {
          if (!locateComment(ctx, item)) status.textContent = '当前无可定位元素，可能已翻页或移出页面。';
        });
        if (item.rootId) {
          const findRow = () => {
            const host = [...commentContexts].find(([, context]) => context === ctx)?.[0];
            return host && [...replyRenderers(host)].find((r) => digits(r.root) === item.rootId);
          };
          const paging = node('p', null, card);
          paging.setAttribute('role', 'status');
          function showProgress() {
            const row = findRow();
            const plan = row && rowState(row)?.pages;
            const labels = { idle: '等待派发', done: '已完成', unknown: '无法确认，保留原生分页',
              cancelled: '已取消', failed: '加载失败', partial: '超出预算或页数限制',
              changed: '原生分页已变化', unsupported: '无法确认分页结构' };
            const text = plan
              ? `后续页：已确认 ${plan.lastPage}/${plan.total} 页 · ${pagingRequest?.r === row && plan.status === 'idle' ? '加载中' : labels[plan.status] || ''}`
              : `剩余派发预算：${Math.max(0, budgetLeft())}`;
            if (paging.textContent !== text) paging.textContent = text;
          }
          progressUpdates.push(showProgress);
          showProgress();
          toolButton(card, '看本楼已读', () => {
            const floor = toolDialog('本楼已读评论', '<p data-coverage></p><ol></ol>');
            floor.querySelector('[data-coverage]').textContent = coverageText(scopeCoverage(ctx, item.rootId), true);
            const list = floor.querySelector('ol');
            for (const comment of floorItems(ctx, item.rootId)) {
              const row = node('li', null, list);
              node('strong', commentCaption(comment), row);
              node('p', comment.text, row).style.whiteSpace = 'pre-wrap';
            }
          });
          toolButton(card, '加载本楼后续页', () => {
            refreshCommentTools();
            const row = findRow();
            if (row) queueThread(row);
            else status.textContent = '此楼已不在当前评论区。';
            showProgress();
          });
          toolButton(card, '取消本楼后续页', () => {
            if (!cancelThreadPages(findRow())) {
              status.textContent = '本楼没有可取消的分页任务。';
              return;
            }
            status.textContent = '本楼分页已取消；已发出的站点请求可能继续完成。';
            showProgress();
          });
        }
        toolButton(card, '复制正文', async () => {
          try {
            await navigator.clipboard.writeText(item.text);
            notify('已复制评论正文');
          } catch {
            notify('复制失败，请手动选择正文', 'error');
          }
        });
      }
      if (page > 0) toolButton(pages, '上一页', () => { page--; renderResults(results, terms, filter); });
      if (page < endpoint) toolButton(pages, '下一页', () => { page++; renderResults(results, terms, filter); });
    }

    hostSelect.addEventListener('change', () => {
      selected = contexts[Number(hostSelect.value)] ?? null;
      candidate.value = '';
      page = 0;
      browse = false;
      render(true);
    });
    for (const input of [query, uid, nickname]) input.addEventListener('input', () => {
      page = 0;
      browse = false;
      clearTimeout(debounce);
      debounce = setTimeout(() => render(true), 120);
    });
    for (const select of [level, order, group, author, candidate]) select.addEventListener('change', () => { page = 0; render(true); });
    dialog.querySelector('[data-search-tab]').addEventListener('click', () => changeTab(false));
    dialog.querySelector('[data-library-tab]').addEventListener('click', () => changeTab(true));
    const onFocus = () => { if (!libraryPanel.hidden) refreshLibrary?.(); };
    window.addEventListener('focus', onFocus);
    dialog.addEventListener('close', () => {
      clearTimeout(debounce);
      clearInterval(progressTimer);
      commentToolsDialog = null;
      commentToolsApi = null;
      updateCommentTools = null;
      window.removeEventListener('focus', onFocus);
    }, { once: true });
    updateCommentTools = render;
    commentToolsApi = {
      search(text) {
        changeTab(false);
        query.value = String(text || '').slice(0, 300);
        page = 0;
        browse = false;
        render(true);
      },
      up() {
        changeTab(false);
        author.value = 'up';
        render(true);
      },
    };
    changeTab(false);
  }

  function openCommentSearch(text) {
    showCommentTools();
    commentToolsApi?.search(text);
  }

  // ============================================================
  // 初始化
  // ============================================================
  function init() {
    watchStoredSettings();
    console.log(`${TAG} 脚本已启动 v${VERSION}（自动展开：${state.enabled ? '开' : '关'}；全部页：${state.loadAllPages ? '开' : '关'}；自动滚动：${state.autoScroll ? '开' : '关'}）`);
    registerMenus();
    setupTriggers();
    for (const host of getHosts()) observeHost(host);
    scrollKey = state.pageKey = pageKey();
    scrollDeadline = now() + CONFIG.scrollWindow;
    scheduleScan(0);
    refreshCommentTools();
    maybeScrollToComments();
  }

  function launch() {
    reloadSettings(); // 存储就绪后立刻采用其中的设置，不等 DOM
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
      init();
    }
  }

  // 浏览器扩展版（见 extension/）的存储异步就绪：等它加载完再读取设置并启动。
  // 脚本管理器里存储同步可用，不存在这个钩子，按原时序直接启动。
  if (typeof globalThis.BCE_storageReady?.then === 'function') globalThis.BCE_storageReady.then(launch, launch);
  else launch();
})();

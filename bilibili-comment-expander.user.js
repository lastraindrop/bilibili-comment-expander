// ==UserScript==
// @name         B站评论一键展开 (Bilibili Comment Expander)
// @namespace    http://tampermonkey.net/
// @version      2.0.0
// @description  自动展开B站视频/番剧/动态页面的楼中楼回复（随滚动就近展开、限速防风控、失败自动重试）；支持油猴菜单开关
// @author       Sisyphus
// @license      MIT
// 注意：B 站会把页面重定向到带语言前缀的路径（如 /zh-Hans/video/...），两种形态都要匹配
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
// @grant        GM_setClipboard
// @noframes
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const TAG = '[B站评论展开]';
  const VERSION = '2.0.0';

  // ============================================================
  // 配置
  // ============================================================
  const CONFIG = {
    scanIdle: 150, // DOM 停止变更后多久扫描
    scanMaxWait: 1000, // DOM 持续变更时，最多拖延多久必须扫一次
    scrollDelay: 150, // 滚动停止后多久扫描
    pollInterval: 1500, // 空闲轮询（单次扫描 <1ms）
    settleCheck: 150, // 有请求在途时的高频复查间隔

    triggerGap: 300, // 两次「点击查看」的最小间隔（限速，降低风控概率）
    maxInFlight: 2, // 同时在途的楼中楼请求上限
    viewportMargin: 2000, // 视口上下多少像素内的楼层就近展开（约两屏，随滚动逐步展开）
    catchUpGap: 600, // 「已滚过但被限速队列落下」的楼层的补展开间隔
    settleDelay: 200, // 触发后至少等多久再判定结果
    settleTimeout: 8000, // 请求在途多久后不再主动等待（释放并发名额；之后仍可被识别为已加载）
    maxAttempts: 3, // 单个楼层最多尝试次数
    retryBackoff: [2000, 6000], // 失败后的退避间隔（第 1、2 次重试前）

    allPages: { maxPagesPerThread: 10, pageGap: 300, maxAttempts: 3 }, // 实验功能：全部页
    scrollMaxTries: 3, // 自动滚动：每个页面最多尝试次数
    scrollWindow: 10000, // 自动滚动：仅在进入页面后的这段时间内尝试
  };

  const state = {
    enabled: load('BCE_ENABLED', true),
    loadAllPages: load('BCE_ALL_PAGES', false),
    autoScroll: load('BCE_AUTOSCROLL', false), // 默认关闭：不干扰看视频
    debug: false,
    startedAt: Date.now(),
    rawUrl: location.href, // 用于区分「真正的切页」与「站点自己改写 URL」
    pageKey: '', // 在 init 里初始化
    rewrites: 0, // 页面内 URL 被站点改写的次数（如追加 ?vd_source=）
    stats: { triggered: 0, retried: 0, expanded: 0, failed: 0, catchUp: 0, pagesMerged: 0, pagesFailed: 0, noLogin: false },
    errors: [], // 最近若干条脚本内部错误（用于诊断报告）
  };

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
      if (typeof GM_setValue === 'function') GM_setValue(key, value);
    } catch (e) {
      /* 忽略 */
    }
  }
  function log(...args) {
    if (state.debug) console.log(TAG, ...args);
  }
  function recordError(scope, err) {
    try {
      state.errors.push({ t: new Date().toISOString(), scope, message: String(err && err.message ? err.message : err).slice(0, 200) });
      if (state.errors.length > 20) state.errors.shift();
    } catch (e) {
      /* 忽略 */
    }
    log(`${scope} 出错（已忽略）`, err);
  }

  // ============================================================
  // 楼层状态
  // 以「楼层元素」为 key：切页/切排序时元素重建，状态随之失效，无需手动重置
  // ============================================================
  const rstates = new WeakMap(); // replies-renderer → { status, attempts, notBefore, since, before, pages }
  const inflight = new Set();
  let lastTriggerAt = -1e9;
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

  // 楼层相对「预展开范围」的位置：
  //   in = 视口及其上下 viewportMargin 内（就近展开）；above = 已被滚过（在范围上方）；
  //   below = 尚未到达；hidden = 不可见（如未打开的弹层）
  function zoneOf(el) {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return 'hidden';
    const m = CONFIG.viewportMargin;
    if (rect.bottom < -m) return 'above';
    if (rect.top > window.innerHeight + m) return 'below';
    return 'in';
  }

  // 曾进入过预展开范围的楼层 = 用户确实滚到过它附近（用拖动滚动条直接跳过的不算）
  const seen = new WeakSet();

  // ============================================================
  // 展开（首包）
  // ============================================================
  function triggerViewMore(r) {
    if (typeof r.handleViewMore === 'function') {
      try {
        r.handleViewMore.call(r, { stopPropagation() {} });
        return true;
      } catch (e) {
        recordError('展开', e);
        log('handleViewMore 异常，回退点击', e);
      }
    }
    const btn = viewMoreButton(r);
    if (btn) {
      btn.click();
      return true;
    }
    return false;
  }

  // 该楼层此刻能否触发、用什么方式：
  //   'button' = 点「点击查看」；'refetch' = 上次失败后按钮已被换成分页器，直接重取；
  //   'loaded' = 其实已经加载（慢请求迟到了）；null = 不需要或无法处理
  function eligibility(r, st) {
    if (viewMoreButton(r)) return 'button';
    const retry = !!st && st.attempts > 0;
    if (!retry) return null; // 首次：只认「点击查看」按钮
    if ((r.list || []).length > st.before) return 'loaded';
    return typeof r.getList === 'function' ? 'refetch' : null;
  }

  function fire(r, st, useButton, t) {
    const s = st || { status: 'idle', attempts: 0, notBefore: 0, pages: null };
    s.status = 'pending';
    s.since = t;
    s.before = (r.list || []).length;
    rstates.set(r, s);
    inflight.add(r);
    lastTriggerAt = t;
    if (s.attempts > 0) state.stats.retried++;
    else state.stats.triggered++;
    if (useButton) triggerViewMore(r);
    else r.getList(); // 上次请求失败后按钮已被换成分页器：直接重取当前页
    log(s.attempts > 0 ? `重试楼层（第 ${s.attempts + 1} 次）` : '展开楼中楼', r.root);
  }

  function markNoLogin() {
    if (!state.stats.noLogin) {
      state.stats.noLogin = true;
      console.info(TAG, '未登录：B 站限制未登录用户展开楼中楼，脚本已跳过');
    }
  }

  function scan() {
    if (!state.enabled) return;
    const t = now();
    const hosts = [...getHosts()];
    // 第一遍：只做「进入过预展开范围」的标记。与触发逻辑解耦，避免被限速提前 return 影响
    for (const host of hosts) {
      observeHost(host);
      for (const r of replyRenderers(host)) {
        if (zoneOf(r) === 'in') seen.add(r);
      }
    }
    // 第二遍：处理触发/结算
    for (const host of hosts) {
      for (const r of replyRenderers(host)) {
        const st = rstates.get(r);
        if (st && st.status === 'pending') {
          settle(r, st, t);
          continue;
        }
        if (st && (st.status === 'done' || st.status === 'failed')) continue;
        if (st && t < st.notBefore) {
          scheduleScan(st.notBefore - t);
          continue;
        }
        if (zoneOf(r) !== 'in') continue;
        if (r.showSpinner === true) continue;

        const how = eligibility(r, st);
        if (!how) continue;
        if (how === 'loaded') {
          st.status = 'done';
          state.stats.expanded++;
          continue;
        }
        // 未登录：B 站自身的 handleViewMore 不会发请求，跳过且不计失败
        if (!r.user) {
          markNoLogin();
          continue;
        }

        if (t - lastTriggerAt < CONFIG.triggerGap || inflight.size >= CONFIG.maxInFlight) {
          scheduleScan(Math.max(CONFIG.triggerGap - (t - lastTriggerAt), CONFIG.settleCheck));
          return; // 限速：范围内的楼层优先，其余留给下一次扫描
        }
        fire(r, st, how === 'button', t);
      }
    }
    if (inflight.size) {
      scheduleScan(CONFIG.settleCheck);
      return;
    }
    catchUp(t); // 范围内都已处理且无在途请求：补展开「滚过但被限速队列落下」的楼层
  }

  // 快速滚动时限速队列（约 3 个/秒）可能跟不上，楼层会在展开前被滚出范围。
  // 这些楼层用户确实滚到过（任方向），空闲时以较慢节奏补上；
  // 用拖动滚动条/End 键直接跳过的楼层不在其列（等滚到附近再展开）。
  function catchUp(t) {
    if (t - lastTriggerAt < CONFIG.catchUpGap) {
      scheduleScan(CONFIG.catchUpGap - (t - lastTriggerAt));
      return;
    }
    for (const host of getHosts()) {
      for (const r of replyRenderers(host)) {
        const zone = zoneOf(r);
        if (!seen.has(r) || zone === 'in' || zone === 'hidden') continue;
        const st = rstates.get(r);
        if (st && st.status !== 'idle') continue; // 未触发过的楼层没有状态对象；pending/done/failed 不在此处理
        if (st && t < st.notBefore) {
          scheduleScan(st.notBefore - t);
          continue;
        }
        if (r.showSpinner === true) continue;
        const how = eligibility(r, st);
        if (!how || !r.user) continue;
        fire(r, st, how === 'button', t);
        state.stats.catchUp++;
        log('补展开（已滚过的楼层）', r.root);
        scheduleScan(CONFIG.catchUpGap);
        return;
      }
    }
  }

  // 判定一次触发的结果：列表变长 = 成功；请求结束但没变长 = 失败，退避重试
  function settle(r, st, t) {
    if (!r.isConnected) {
      inflight.delete(r); // 元素已随切页/切排序被移除
      return;
    }
    if ((r.list || []).length > st.before) {
      inflight.delete(r);
      st.status = 'done';
      state.stats.expanded++;
      log('楼中楼已展开', r.root);
      return;
    }
    if (t - st.since < CONFIG.settleDelay) return;
    if (r.showSpinner === true && t - st.since < CONFIG.settleTimeout) return; // 仍在加载

    inflight.delete(r); // 请求已结束（失败），或等待超时（若之后才返回，重试前会识别出已加载）
    st.attempts++;
    if (st.attempts >= CONFIG.maxAttempts) {
      st.status = 'failed';
      state.stats.failed++;
      // 还原成干净的「点击查看」状态（否则会停在「分页器+预览」或「没有按钮」的半残状态）
      if (typeof r.handleRevert === 'function' && (r.showPagination === true || r.showViewMore === false)) {
        try {
          r.handleRevert();
        } catch (e) {
          recordError('还原楼层', e);
        }
      }
      log('多次失败，放弃该楼层', r.root);
      return;
    }
    const wait = CONFIG.retryBackoff[Math.min(st.attempts - 1, CONFIG.retryBackoff.length - 1)];
    st.status = 'idle';
    st.notBefore = t + wait;
    scheduleScan(wait);
  }

  /** 菜单用：重试本页所有失败的楼层 */
  function retryFailed() {
    let n = 0;
    for (const host of getHosts()) {
      for (const r of replyRenderers(host)) {
        const st = rstates.get(r);
        if (st && st.status === 'failed') {
          st.status = 'idle';
          st.attempts = 0;
          st.notBefore = 0;
          n++;
        }
        if (st && st.pages === 'failed') {
          st.pages = null; // 全部页：从头再试
          n++;
        }
      }
    }
    console.log(TAG, n ? `已重置 ${n} 个失败楼层，将自动重试` : '没有失败的楼层');
    scheduleScan(0);
    return n;
  }

  // ============================================================
  // 实验功能：加载楼中楼全部页并合并
  // - 逐页串行，每页以「组件 list 被重新赋值」作为响应到达的依据（内容相同也能识别）
  // - 任一页失败即停止：把组件恢复到上一个成功页的一致状态、保留原生分页器，稍后从断点续传
  // - 最多合并前 allPages.maxPagesPerThread 页（限制请求量）
  // ============================================================
  // 等待某一页的响应：list 被重新赋值 = 到达；请求已结束但 list 没变 = 失败（快速失败，不必等满超时）
  function waitPage(r, prevList) {
    const deadline = now() + CONFIG.settleTimeout;
    const minWait = now() + 300; // 至少观察一小会儿，避免请求尚未置位 spinner 就被误判
    return new Promise((resolve) => {
      let started = r.showSpinner === true;
      (function check() {
        if (!r.isConnected || !state.enabled || !state.loadAllPages) return resolve(false);
        if (r.showSpinner === true) started = true;
        if (r.list !== prevList && r.showSpinner !== true) return resolve(true);
        if (started && r.showSpinner !== true) return resolve(false);
        if (now() > deadline) return resolve(false);
        setTimeout(check, now() < minWait ? 100 : 150);
      })();
    });
  }

  async function loadAllPages(r, st) {
    const maxPage = Math.min(r.totalPage | 0, CONFIG.allPages.maxPagesPerThread);
    if (!(maxPage > 1)) {
      st.pages = 'unsupported';
      return;
    }
    let prog = st.pages && typeof st.pages === 'object' ? st.pages : null;
    if (!prog) prog = st.pages = { merged: [], seen: new Set(), lastOk: 0, lastOkList: null, attempts: 0, retryAt: 0 };
    const absorb = () => {
      for (const item of r.list || []) {
        const key = item && (item.rpid_str ?? item.rpid);
        if (key == null || prog.seen.has(key)) continue;
        prog.seen.add(key);
        prog.merged.push(item);
      }
      prog.lastOkList = r.list.slice();
    };

    let complete = true;
    if (prog.lastOk < 1 && (r.currentPage | 0) === 1) {
      absorb(); // 首包已在组件里，直接收集
      prog.lastOk = 1;
    }
    while (complete && prog.lastOk < maxPage) {
      const page = prog.lastOk + 1;
      await sleep(CONFIG.allPages.pageGap);
      if (!r.isConnected || !state.enabled || !state.loadAllPages) {
        complete = false;
        break;
      }
      const prevList = r.list;
      if ((r.currentPage | 0) === page && typeof r.getList === 'function') r.getList();
      else if (typeof r.handleChangePage === 'function') r.handleChangePage({ idx: page - 1, clickable: true });
      else {
        st.pages = 'unsupported';
        return;
      }
      if (!(await waitPage(r, prevList))) {
        complete = false;
        break;
      }
      absorb();
      prog.lastOk = page;
    }

    if (complete) {
      try {
        r.list = prog.merged.slice();
        r.showPagination = false;
        if (typeof r.requestUpdate === 'function') r.requestUpdate();
      } catch (e) {
        log('合并写入失败（忽略）', e);
      }
      st.pages = 'done';
      state.stats.pagesMerged++;
      log(`已合并 ${prog.merged.length} 条楼中楼回复`, r.root);
      return;
    }

    // 失败：恢复到上一个成功页（页码与内容对应），分页器保留，稍后续传
    if (prog.lastOk >= 1 && prog.lastOkList) {
      try {
        r.list = prog.lastOkList.slice();
        r.currentPage = prog.lastOk;
        if (typeof r.requestUpdate === 'function') r.requestUpdate();
      } catch (e) {
        recordError('全部页恢复', e);
      }
    }
    prog.attempts++;
    if (prog.attempts >= CONFIG.allPages.maxAttempts) st.pages = 'failed';
    else prog.retryAt = now() + CONFIG.retryBackoff[Math.min(prog.attempts - 1, CONFIG.retryBackoff.length - 1)];
    if (st.pages === 'failed') state.stats.pagesFailed++;
    log('加载全部页未完成，已保留分页器，稍后重试', r.root, `已合并 ${prog.merged.length} 条`);
  }

  function nextPagesJob() {
    const t = now();
    for (const host of getHosts()) {
      for (const r of replyRenderers(host)) {
        const st = rstates.get(r);
        if (!st || st.status !== 'done') continue;
        const p = st.pages;
        if (p === 'done' || p === 'failed' || p === 'unsupported') continue;
        if (p && t < p.retryAt) continue; // 退避中
        if (r.showSpinner === true || r.showPagination !== true || zoneOf(r) !== 'in') continue;
        if (typeof r.handleChangePage !== 'function') {
          st.pages = 'unsupported';
          continue;
        }
        return { r, st };
      }
    }
    return null;
  }

  let pagesBusy = false;
  async function pagesLoop() {
    if (pagesBusy || !state.enabled || !state.loadAllPages) return;
    pagesBusy = true;
    try {
      for (let job; (job = nextPagesJob()); ) {
        await loadAllPages(job.r, job.st);
        if (!state.enabled || !state.loadAllPages) break;
      }
    } catch (e) {
      recordError('加载全部页', e);
    } finally {
      pagesBusy = false;
    }
  }

  // ============================================================
  // 调度：尾部防抖 + 最长等待 + 不丢唤醒
  // ============================================================
  let timer = 0;
  let waitStart = 0;
  let scanning = false;
  let dirty = false;

  function scheduleScan(delay = CONFIG.scanIdle) {
    if (!state.enabled) return;
    const t = now();
    if (!timer) waitStart = t;
    if (t - waitStart >= CONFIG.scanMaxWait) delay = 0;
    clearTimeout(timer);
    timer = setTimeout(runScan, delay);
  }

  function runScan() {
    timer = 0;
    if (scanning) {
      dirty = true; // 扫描期间来的触发不丢弃，结束后补扫一次
      return;
    }
    scanning = true;
    try {
      scan();
      if (state.loadAllPages) pagesLoop();
    } catch (e) {
      recordError('扫描', e);
    } finally {
      scanning = false;
      if (dirty) {
        dirty = false;
        scheduleScan(0);
      }
    }
  }

  // ============================================================
  // 触发源：light DOM 变更 + 评论区 shadow 变更 + 滚动 + 轮询
  // ============================================================
  let observer = null;
  const observedRoots = new WeakSet();

  function observeRoot(root) {
    if (!root || observedRoots.has(root)) return;
    observedRoots.add(root);
    try {
      observer.observe(root, { childList: true, subtree: true });
    } catch (e) {
      /* 忽略 */
    }
  }
  function observeHost(host) {
    if (observer && host.shadowRoot) observeRoot(host.shadowRoot);
  }

  function setupTriggers() {
    observer = new MutationObserver(() => scheduleScan());
    observeRoot(document.documentElement);

    window.addEventListener('scroll', () => scheduleScan(CONFIG.scrollDelay), { passive: true });
    window.addEventListener('popstate', () => scheduleScan(0));

    // 站点在页面内自己改写 URL（如加载后追加 ?vd_source=）：不是切页，只记账并补扫一次
    setInterval(() => {
      if (location.href !== state.rawUrl) {
        const key = pageKey();
        const rewrite = key === state.pageKey; // 仅追踪参数变化：站点自己改写，不是切页
        if (rewrite) state.rewrites++;
        else state.pageKey = key;
        state.rawUrl = location.href;
        log(rewrite ? '站点改写了 URL（不视为切页）' : '页面内切换', location.href.slice(0, 80));
        scheduleScan(0);
      }
      if (!state.enabled || document.hidden) return;
      for (const host of getHosts()) observeHost(host);
      scheduleScan(0);
      maybeScrollToComments();
    }, CONFIG.pollInterval);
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
      return u.origin + u.pathname + u.search;
    } catch (e) {
      return location.href;
    }
  }

  let scrollKey = '';
  let scrollTries = 0;
  let scrollDeadline = 0;

  function isHostLoaded(host) {
    const sr = host.shadowRoot;
    return !!sr && sr.children.length > 0 && !sr.querySelector('#spinner-container');
  }

  function maybeScrollToComments() {
    if (!state.autoScroll || !state.enabled) return;
    const t = now();
    const key = pageKey();
    if (key !== scrollKey) {
      scrollKey = key;
      scrollTries = 0;
      scrollDeadline = t + CONFIG.scrollWindow;
    }
    if (scrollTries >= CONFIG.scrollMaxTries || t > scrollDeadline) return;
    const host = getHosts()[0];
    if (!host || isHostLoaded(host)) return;
    const rect = host.getBoundingClientRect();
    if (rect.width > 0 && rect.top < window.innerHeight && rect.bottom > 0) return; // 已在视口内，等懒加载即可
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
      if (old !== undefined && canRenew) GM_unregisterMenuCommand(old);
      const newId = GM_registerMenuCommand(title, fn);
      menuIds.set(id, newId);
    } catch (e) {
      /* 忽略 */
    }
  }
  const mark = (on) => (canRenew ? (on ? '✅ ' : '❌ ') : '');

  function registerMenus() {
    setMenu('enable', `${mark(state.enabled)}自动展开楼中楼`, () => {
      state.enabled = !state.enabled;
      save('BCE_ENABLED', state.enabled);
      console.log(TAG, state.enabled ? '已启用' : '已停用');
      registerMenus();
      if (state.enabled) {
        if (observer) observeRoot(document.documentElement);
        scheduleScan(0);
      }
    });
    setMenu('allPages', `${mark(state.loadAllPages)}加载楼中楼全部页（实验，请求较多）`, () => {
      state.loadAllPages = !state.loadAllPages;
      save('BCE_ALL_PAGES', state.loadAllPages);
      console.log(TAG, '加载全部页：', state.loadAllPages);
      registerMenus();
      scheduleScan(0);
    });
    setMenu('scroll', `${mark(state.autoScroll)}打开页面时滚动到评论区`, () => {
      state.autoScroll = !state.autoScroll;
      save('BCE_AUTOSCROLL', state.autoScroll);
      console.log(TAG, '自动滚动：', state.autoScroll);
      registerMenus();
      if (state.autoScroll) {
        scrollTries = 0;
        scrollDeadline = now() + CONFIG.scrollWindow;
        maybeScrollToComments();
      }
    });
    setMenu('scan', '🔄 本页立即检查一次', () => {
      scan();
      console.log(TAG, `已检查：累计展开 ${state.stats.expanded} 个楼层，失败 ${state.stats.failed} 个`);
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

  function diagnose() {
    const hosts = getHosts();
    console.log(TAG, `v${VERSION} 评论区宿主: ${hosts.length} 个`, hosts[0] || '未找到 bili-comments');
    if (!hosts.length) {
      console.warn(TAG, '页面可能未挂载评论区（未滚入视口/页面类型不支持/已改版）');
      return;
    }
    hosts.forEach((host, i) => {
      const sr = host.shadowRoot;
      const loaded = isHostLoaded(host);
      const threads = sr ? sr.querySelectorAll('bili-comment-thread-renderer').length : 0;
      let pending = 0,
        done = 0,
        failed = 0,
        busy = 0,
        login = null;
      const samples = [];
      for (const r of replyRenderers(host)) {
        if (login === null) login = !!r.user;
        const st = rstates.get(r);
        if (st && st.status === 'pending') busy++;
        if (st && st.status === 'done') done++;
        if (st && st.status === 'failed') failed++;
        if (viewMoreButton(r)) pending++;
        if (samples.length < 3) {
          samples.push({
            root: r.root,
            回复数: r.count,
            已加载: (r.list || []).length,
            加载中: r.showSpinner === true,
            已登录: !!r.user,
            状态: st ? st.status : '未处理',
          });
        }
      }
      console.log(TAG, `宿主#${i} ${host.getAttribute('data-params') || ''} lazy=${host.hasAttribute('lazy-load')} 已加载=${loaded}`);
      console.log(TAG, `顶层评论 ${threads}；待展开 ${pending}；已完成 ${done}；失败 ${failed}；加载中 ${busy}；登录态=${login}`);
      if (samples.length) console.log(TAG, '样本:', samples);
      if (loaded && threads > 0 && samples.length === 0) console.warn(TAG, '有评论线程但找不到楼中楼容器，B 站可能已改版');
      if (!login && pending > 0) console.warn(TAG, '未登录：B 站限制未登录用户展开楼中楼');
    });
  }

  // 结构化诊断报告（反馈问题时请一并提供）
  function buildReport() {
    const hosts = [];
    for (const host of getHosts()) {
      const sr = host.shadowRoot;
      const h = {
        params: host.getAttribute('data-params') || '',
        loaded: isHostLoaded(host),
        threads: 0,
        viewMore: 0, // 仍显示「点击查看」的楼层数
        done: 0,
        failed: 0,
        pending: 0,
        pager: 0,
        expandSpans: 0, // 专栏/动态类评论的「展开」数量（脚本不应触碰）
        login: null,
        api: null,
        byCount: {},
        samples: [],
      };
      const threads = sr ? sr.querySelectorAll('bili-comment-thread-renderer') : [];
      for (const thread of threads) {
        const tsr = thread.shadowRoot;
        const cr = tsr && tsr.querySelector('bili-comment-renderer');
        if (cr && cr.shadowRoot && cr.shadowRoot.querySelector('#expand')) h.expandSpans++;
      }
      for (const r of replyRenderers(host)) {
        h.threads++;
        if (h.login === null) h.login = !!r.user;
        if (h.api === null) h.api = { handleViewMore: typeof r.handleViewMore, getList: typeof r.getList, handleChangePage: typeof r.handleChangePage };
        const st = rstates.get(r);
        if (st && st.status === 'done') h.done++;
        if (st && st.status === 'failed') h.failed++;
        if (st && st.status === 'pending') h.pending++;
        if (viewMoreButton(r)) h.viewMore++;
        if (r.showPagination === true) h.pager++;
        const c = Number(r.count) || 0;
        const bucket = c === 0 ? '0' : c <= 10 ? '1-10' : c <= 50 ? '11-50' : '50+';
        const b = (h.byCount[bucket] = h.byCount[bucket] || { total: 0, done: 0, failed: 0 });
        b.total++;
        if (st && st.status === 'done') b.done++;
        if (st && st.status === 'failed') b.failed++;
        if (st && st.status !== 'done' && h.samples.length < 5) {
          h.samples.push({ root: r.root, count: c, list: (r.list || []).length, status: st ? st.status : 'untouched', attempts: st ? st.attempts : 0, spinner: r.showSpinner === true, button: !!viewMoreButton(r) });
        }
      }
      hosts.push(h);
    }
    return {
      version: VERSION,
      time: new Date().toISOString(),
      url: location.href,
      pageKey: state.pageKey,
      rewrites: state.rewrites,
      uptimeSec: Math.round((Date.now() - state.startedAt) / 1000),
      settings: { enabled: state.enabled, loadAllPages: state.loadAllPages, autoScroll: state.autoScroll },
      stats: state.stats,
      errors: state.errors,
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
    const text = JSON.stringify(buildReport());
    let copied = false;
    try {
      if (typeof GM_setClipboard === 'function') {
        GM_setClipboard(text, 'text');
        copied = true;
      }
    } catch (e) {
      /* 忽略 */
    }
    if (!copied && navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        () => console.log(TAG, '诊断报告已复制到剪贴板'),
        () => console.log(TAG, '诊断报告复制失败，请从下方手动复制')
      );
    } else {
      console.log(TAG, copied ? '诊断报告已复制到剪贴板' : '诊断报告');
    }
    console.log(TAG, '诊断报告内容:', text);
    return text;
  }

  // ============================================================
  // 初始化
  // ============================================================
  function init() {
    console.log(`${TAG} 脚本已启动 v${VERSION}（自动展开：${state.enabled ? '开' : '关'}；全部页：${state.loadAllPages ? '开' : '关'}；自动滚动：${state.autoScroll ? '开' : '关'}）`);
    registerMenus();
    setupTriggers();
    for (const host of getHosts()) observeHost(host);
    scrollKey = state.pageKey = pageKey();
    scrollDeadline = now() + CONFIG.scrollWindow;
    scheduleScan(0);
    maybeScrollToComments();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();

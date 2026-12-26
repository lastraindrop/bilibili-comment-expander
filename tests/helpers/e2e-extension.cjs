// 浏览器扩展的端到端验证。需要桌面版 Chromium 内核浏览器，不属于 `node --test`。
//
// 用法：node tests/helpers/e2e-extension.cjs [--live] [--browser=<浏览器可执行文件>] [--out=<输出目录>]
//   --live     追加在真实的 B 站番剧页上做只读检查（需要网络；评论区不一定在无头会话里渲染）
//   --browser  不指定时依次查找 Edge 和 Chrome 的默认安装位置
//   --out      测试扩展副本和截图的存放位置，默认是系统临时目录下的 bce-e2e
//
// 做法：把仓库复制成一份测试扩展（匹配规则追加本地地址），用本地服务器提供一个带嵌套
// Shadow DOM 的模拟评论页，在无头浏览器里检查页面世界与隔离世界的桥接、弹窗、选项页和存储。
// Chrome 137 及以上的品牌构建会忽略 --load-extension，请在 Edge 或 Chrome for Testing 中运行。
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const arg = (name) => process.argv.slice(2).find((value) => value.startsWith(`${name}=`))?.slice(name.length + 1);
const repo = path.join(__dirname, '..', '..');
const base = arg('--out') || path.join(os.tmpdir(), 'bce-e2e');
const BROWSER = arg('--browser') || [
  path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  path.join(process.env.ProgramFiles || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  '/opt/microsoft/msedge/msedge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((candidate) => candidate && fs.existsSync(candidate));
if (!BROWSER) {
  console.error('未找到浏览器，请用 --browser=<路径> 指定 Edge、Chrome 或 Chromium 的可执行文件');
  process.exit(2);
}
fs.mkdirSync(base, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    if (entry.isDirectory()) copyDir(source, path.join(to, entry.name));
    else fs.copyFileSync(source, path.join(to, entry.name));
  }
}

// 模拟评论页：与 bilibili-comment-expander.user.js 期望的结构一致（bili-comments → thread → replies）
const FIXTURE = `<!doctype html><meta charset="utf-8">
<style>bili-comments{display:block;width:600px}bili-comment-replies-renderer{display:block;height:120px}</style>
<output id="result">waiting</output><script>
const add=(p,t)=>p.appendChild(document.createElement(t));const shadow=e=>e.attachShadow({mode:'open'});
const h=add(document.body,'bili-comments');h.setAttribute('data-params','1,100');Object.assign(h,{oid:'100',type:1,upMid:'9007199254740993'});
const thread=add(shadow(h),'bili-comment-thread-renderer');const tr=shadow(thread);
const root=add(tr,'bili-comment-renderer');root.id='comment';
const reply=add(tr,'bili-comment-replies-renderer');const replyShadow=shadow(reply);
const data=(id,text,uid,parent,name)=>({rpid_str:id,oid_str:'100',type:1,mid_str:uid,member:{uname:name},content:{message:text},root_str:parent?'1':'0',parent_str:parent||'0'});
root.data={...data('1','<img id=unexpected> UP 画质很好','9007199254740993',null,'UP'),rcount:2};
const view=add(replyShadow,'div');view.id='view-more';const tb=add(view,'bili-text-button');const btn=add(shadow(tb),'button');btn.textContent='查看回复';
let first=0,page2=0;
Object.assign(reply,{user:{},currentPage:1,totalPage:2,list:[],showPagination:false,showSpinner:false});
btn.addEventListener('click',()=>{first++;view.remove();reply.showSpinner=true;setTimeout(()=>{
  const a=add(replyShadow,'bili-comment-reply-renderer');a.data=data('2','branch','7','1','Same');
  const b=add(replyShadow,'bili-comment-reply-renderer');b.data={...data('3','画质失真 child','7','2','Same'),ctime:1700000000};
  reply.list=[a.data,b.data];reply.showPagination=true;reply.showSpinner=false;},80);});
reply.handleChangePage=({idx})=>{page2++;reply.currentPage=idx+1;reply.showSpinner=true;setTimeout(()=>{reply.list=[{rpid_str:'9'}];reply.showSpinner=false;},80);};
window.state=()=>({first,page2});
</script>`;

class Cdp {
  constructor(url) {
    this.seq = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.socket = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => { this.socket.onopen = resolve; this.socket.onerror = reject; });
    this.socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.id) {
        const entry = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}`));
        else entry.resolve(message.result);
      } else {
        for (const handler of this.handlers.get(message.method) || []) handler(message.params, message.sessionId);
      }
    };
  }
  send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject, method });
      this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  on(event, handler) {
    if (!this.handlers.has(event)) this.handlers.set(event, []);
    this.handlers.get(event).push(handler);
  }
}

async function evaluate(cdp, sessionId, expression, awaitPromise = false) {
  const reply = await cdp.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true }, sessionId);
  if (reply.exceptionDetails) {
    throw new Error(`evaluate failed: ${reply.exceptionDetails.exception?.description || reply.exceptionDetails.text}\n${expression.slice(0, 160)}`);
  }
  return reply.result.value;
}

async function waitFor(fn, timeout, label) {
  const end = Date.now() + timeout;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch { /* 页面尚未就绪 */ }
    if (Date.now() > end) throw new Error(`timeout: ${label}`);
    await sleep(150);
  }
}

class Browser {
  constructor(label, extensionPath) {
    this.label = label;
    this.extensionPath = extensionPath;
    this.profile = fs.mkdtempSync(path.join(base, `${label}-profile-`));
    this.errors = new Map(); // sessionId → 页面异常
  }
  async start() {
    this.process = spawn(BROWSER, ['--headless=new', '--no-first-run', '--disable-gpu', '--remote-debugging-port=0',
      `--user-data-dir=${this.profile}`, `--load-extension=${this.extensionPath}`, 'about:blank'], { stdio: 'ignore' });
    const portFile = path.join(this.profile, 'DevToolsActivePort');
    await waitFor(async () => fs.existsSync(portFile) && this, 10000, 'devtools port');
    const port = fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0];
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    this.cdp = new Cdp(webSocketDebuggerUrl);
    await this.cdp.ready;
    this.cdp.on('Runtime.exceptionThrown', ({ exceptionDetails }, sessionId) => {
      const text = exceptionDetails.exception?.description || exceptionDetails.text;
      if (!this.errors.has(sessionId)) this.errors.set(sessionId, []);
      this.errors.get(sessionId).push(text);
    });
  }
  async open(url) {
    const { targetId } = await this.cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await this.cdp.send('Runtime.enable', {}, sessionId);
    await this.cdp.send('Page.enable', {}, sessionId);
    await this.cdp.send('Page.navigate', { url }, sessionId);
    return sessionId;
  }
  // 附加到由扩展自己打开的标签页（例如「在扩展中确认保存」打开的记录工作台）
  async attachByUrl(prefix) {
    const { targetInfos } = await this.cdp.send('Target.getTargets');
    const target = targetInfos.find((item) => item.url.startsWith(prefix));
    if (!target) return null;
    const { sessionId } = await this.cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    await this.cdp.send('Runtime.enable', {}, sessionId);
    return sessionId;
  }
  evaluate(sessionId, expression, awaitPromise = false) {
    return evaluate(this.cdp, sessionId, expression, awaitPromise);
  }
  async extensionId(name) {
    const session = await this.open('chrome://extensions/');
    const info = await waitFor(() => this.evaluate(session, `new Promise((resolve) => chrome.developerPrivate.getExtensionsInfo(
      { includeDisabled: true, includeTerminated: true }, (list) => resolve(list.map((item) => ({
        id: item.id, name: item.name, state: item.state, errors: item.manifestErrors.map((e) => e.message),
        runtimeErrors: (item.runtimeErrors || []).map((e) => e.message || String(e)),
        warnings: (item.installWarnings || []).map((e) => e.message) })))))`, true)
      .then((list) => list.find((item) => item.name.startsWith(name))), 8000, 'extension list');
    return info;
  }
  async screenshot(sessionId, file, width, height, dark) {
    await this.cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false }, sessionId);
    await this.cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] }, sessionId);
    await sleep(250);
    const { data } = await this.cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    fs.writeFileSync(path.join(base, 'shots', file), Buffer.from(data, 'base64'));
  }
  async stop() {
    try { await this.cdp.send('Browser.close'); } catch { /* 已退出 */ }
    this.process.kill();
    await sleep(800);
    // 临时浏览器配置可能有几十 MB，退出后尽力清理；仍被占用时保留并提示
    try {
      fs.rmSync(this.profile, { recursive: true, force: true });
    } catch {
      console.log(`浏览器配置目录未能删除：${this.profile}`);
    }
  }
}

(async () => {
  fs.rmSync(path.join(base, 'shots'), { recursive: true, force: true });
  fs.mkdirSync(path.join(base, 'shots'), { recursive: true });

  // ---------- 本地模拟页 + 扩展副本（匹配规则追加本地地址，其余与仓库一致） ----------
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(FIXTURE);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const fixtureUrl = `http://127.0.0.1:${server.address().port}/video/BVfixture`;

  const fixtureExt = path.join(base, 'fixture-ext');
  fs.rmSync(fixtureExt, { recursive: true, force: true });
  copyDir(path.join(repo, 'extension'), path.join(fixtureExt, 'extension'));
  fs.copyFileSync(path.join(repo, 'bilibili-comment-expander.user.js'), path.join(fixtureExt, 'bilibili-comment-expander.user.js'));
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'manifest.json'), 'utf8'));
  for (const entry of manifest.content_scripts) entry.matches.push('http://127.0.0.1/*');
  manifest.host_permissions.push('http://127.0.0.1/*');
  fs.writeFileSync(path.join(fixtureExt, 'manifest.json'), JSON.stringify(manifest, null, 2));

  const browser = new Browser('fixture', fixtureExt);
  try {
    await browser.start();
    const info = await browser.extensionId('B站评论一键展开');
    check('扩展被浏览器接受且无清单错误', info && info.state === 'ENABLED' && info.errors.length === 0, JSON.stringify(info));

    const page = await browser.open(fixtureUrl);
    // 调试协议新开的标签页在后台；脚本在后台标签页会暂停派发，这是设计行为
    await browser.cdp.send('Page.bringToFront', {}, page);
    let expanded = 0;
    try {
      expanded = await waitFor(() => browser.evaluate(page, 'window.state ? window.state().first : 0'), 8000, 'auto expansion');
    } catch (error) {
      const facts = await browser.evaluate(page, `(async () => ({ gm: typeof window.GM_getValue, flag: !!window.__BCE_MAIN_BRIDGE__,
        hidden: document.hidden, visibility: document.visibilityState, state: window.state ? window.state() : null,
        ready: await Promise.race([window.BCE_storageReady, new Promise((r) => setTimeout(() => r('pending'), 500))]) }))()`, true).catch((e) => e.message);
      console.log('DIAG', JSON.stringify(facts));
      throw error;
    }
    check('脚本在页面世界里自动展开了楼中楼', expanded === 1, `first=${expanded}`);
    const ready = await browser.evaluate(page, 'window.BCE_storageReady.then((value) => value)', true);
    check('页面世界读到了扩展存储', ready === true);

    const popup = await browser.open(`chrome-extension://${info.id}/extension/popup.html`);
    await waitFor(() => browser.evaluate(popup, "typeof connect === 'function' ? true : null"), 8000, 'popup scripts');
    const tabs = await waitFor(() => browser.evaluate(popup, "chrome.tabs.query({ url: 'http://127.0.0.1/*' }).then((list) => list.length ? list.map((t) => ({ id: t.id, url: t.url })) : null)", true), 8000, 'fixture tab');
    const tab = tabs[0];
    const menus = async () => browser.evaluate(popup, `chrome.tabs.sendMessage(${tab.id}, { type: 'BCE_MENUS' })`, true);

    // 正常入口：弹窗自己从活动标签页识别路由，而不是由测试直接调用 connect()
    await browser.cdp.send('Page.bringToFront', {}, page);
    await browser.cdp.send('Page.reload', {}, popup);
    const autoStatus = await waitFor(() => browser.evaluate(popup, "document.querySelector('#status-text').textContent.startsWith('已连接') ? document.querySelector('#status-text').textContent : null"), 6000, 'popup auto connect').catch(() => '');
    check('弹窗按真实路由连接到详情页', autoStatus.startsWith('已连接'), autoStatus);

    const list = await menus();
    check('弹窗经隔离世界拿到了页面的菜单命令', list.ok && list.payload.menus.length === 13, `menus=${list.payload.menus?.length}`);

    await browser.evaluate(popup, `connect(${JSON.stringify(tab)})`, true);
    await sleep(200);
    const view = await browser.evaluate(popup, `({
      status: document.querySelector('#status-text').textContent,
      switches: [...document.querySelectorAll('#switches .switch')].map((row) => [row.querySelector('.switch-label').textContent, row.querySelector('.toggle').getAttribute('aria-checked')]),
      primary: document.querySelector('#tools .primary')?.textContent.trim(),
      chips: [...document.querySelectorAll('.chip')].map((chip) => chip.textContent.trim()) })`);
    check('弹窗显示已连接和四项开关', view.status.startsWith('已连接') && view.switches.length === 4, JSON.stringify(view.status));
    check('弹窗显示主要入口和八个操作', !!view.primary && view.chips.length === 8, JSON.stringify(view.chips));
    await browser.screenshot(popup, 'popup-light.png', 344, 620, false);
    await browser.screenshot(popup, 'popup-dark.png', 344, 620, true);

    // 持久化开关：弹窗写存储 → 页面里的脚本即时应用
    await browser.evaluate(popup, "document.querySelector('#switches .switch').click()");
    const afterOff = await waitFor(async () => {
      const title = (await menus()).payload.menus.find((menu) => menu.title.includes('自动展开楼中楼'))?.title;
      return title?.startsWith('❌') ? title : null;
    }, 4000, 'menu after toggle');
    check('弹窗关闭开关后页面即时停用自动展开', afterOff.startsWith('❌'), afterOff);
    const storedOff = await browser.evaluate(popup, "chrome.storage.local.get('BCE_ENABLED').then((d) => d.BCE_ENABLED)", true);
    check('开关写入了扩展存储', storedOff === false);
    await browser.evaluate(popup, "document.querySelector('#switches .switch').click()");
    const afterOn = await waitFor(async () => {
      const title = (await menus()).payload.menus.find((menu) => menu.title.includes('自动展开楼中楼'))?.title;
      return title?.startsWith('✅') ? title : null;
    }, 4000, 'menu after toggle');
    check('重新打开后页面恢复', afterOn.startsWith('✅'), afterOn);

    // 页面内操作：预览交给扩展工作台，由扩展页面确认保存。
    const toolsMenu = (await menus()).payload.menus.find((menu) => menu.title.includes('评论工具'));
    await browser.evaluate(popup, `chrome.tabs.sendMessage(${tab.id}, { type: 'BCE_RUN', menuId: ${JSON.stringify(toolsMenu.menuId)} })`, true);
    await sleep(300);
    const preview = await browser.evaluate(page, `(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const pick = (root, text) => [...root.querySelectorAll('button')].find((b) => b.textContent === text);
      const tools = document.querySelector('dialog[open]');
      if (!tools) return 'no tools dialog';
      const query = tools.querySelector('[name=query]');
      query.value = '画质'; query.dispatchEvent(new Event('input')); await wait(400);
      const hits = tools.querySelectorAll('article').length;
      pick(tools.querySelector('article'), '记录…').click();
      const dialog = [...document.querySelectorAll('dialog[open]')].at(-1);
      pick(dialog, '准备在扩展中保存').click();
      return { hits, marked: !!tools.querySelector('mark'), status: dialog.querySelector('[data-status]').textContent };
    })()`, true);
    check('页面预览交给扩展工作台', typeof preview === 'object' && preview.hits >= 1 && preview.marked
      && preview.status.includes('保存当前预览'), JSON.stringify(preview));
    const literal = await browser.evaluate(page, `(() => {
      const card = document.querySelector('dialog article');
      return !!card && card.textContent.includes('<img id=unexpected>') && !card.querySelector('#unexpected');
    })()`);
    check('评论正文按纯文本处理', literal);
    await browser.evaluate(popup, `chrome.runtime.sendMessage({ type: 'BCE_CAPTURE_ACTIVE_DRAFT', tabId: ${tab.id} })
      .then(({ payload }) => chrome.tabs.create({ url: payload.url }))`, true);
    const toolsTab = await waitFor(() => browser.attachByUrl(`chrome-extension://${info.id}/extension/tools.html`), 6000, 'tools tab');
    await waitFor(() => browser.evaluate(toolsTab, "document.querySelector('#draft-panel')?.hidden === false"), 6000, 'draft panel');
    const draftBeforeSave = await browser.evaluate(toolsTab, 'pendingDraft');
    const saved = await browser.evaluate(toolsTab, `(async () => {
      document.querySelector('#save-draft').click();
      await new Promise((resolve) => setTimeout(resolve, 700));
      return { status: document.querySelector('#footer-status').textContent, count: document.querySelector('#status').textContent };
    })()`, true);
    const records = await browser.evaluate(popup, "chrome.storage.local.get(null).then((d) => Object.keys(d).filter((k) => /^BCE_RECORD_[0-9a-f-]{36}$/.test(k)).length)", true);
    check('扩展工作台保存了记录', records === 1 && saved.status.includes('已保存'), JSON.stringify(saved) + ` records=${records}`);
    await browser.cdp.send('Page.bringToFront', {}, page);
    await browser.evaluate(page, `[...document.querySelectorAll('dialog[open]')]
      .find((dialog) => dialog.querySelector('[name=scope]')).close()`);
    await waitFor(() => browser.evaluate(page, 'window.BCE_EXTENSION.preview === null'), 5000, 'preview closed');
    const presentation = await browser.evaluate(page, `(() => {
      const dialog = document.querySelector('dialog[open]');
      const change = (field) => field.dispatchEvent(new Event('change'));
      const group = dialog.querySelector('[name=group]');
      const order = dialog.querySelector('[name=order]');
      group.checked = true; change(group);
      order.value = 'published'; change(order);
      const cards = [...dialog.querySelectorAll('article')];
      return { headings: dialog.querySelectorAll('[data-results] h3').length, cards: cards.length,
        newestFirst: cards[0]?.textContent.includes('画质失真') };
    })()`);
    check('搜索按楼分组，发布时间已知的结果排在前面',
      presentation.headings === 1 && presentation.cards === 2 && presentation.newestFirst, JSON.stringify(presentation));
    const rejected = await browser.evaluate(toolsTab, `chrome.runtime.sendMessage({
      type: 'BCE_RECORD_SAVE', tabId: draftTab, record: ${JSON.stringify(draftBeforeSave)}
    })`, true);
    check('来源关闭后拒绝保存原预览', rejected?.ok === false && rejected.error.includes('重新生成'));

    // 记录库标签与 Markdown；快捷栏由页面的已读索引驱动。
    const recordId = await browser.evaluate(toolsTab, "chrome.storage.local.get(null).then((d) => Object.keys(d).find((k) => /^BCE_RECORD_[0-9a-f-]{36}$/.test(k))?.slice(11))", true);
    await browser.evaluate(toolsTab, `chrome.runtime.sendMessage({ type: 'BCE_RECORD_TAGS', id: ${JSON.stringify(recordId)}, tags: ['画质', '测试'] })`, true);
    await waitFor(() => browser.evaluate(toolsTab, "document.querySelector('.record-tags')?.textContent.includes('画质')"), 4000, 'record tags');
    const markdown = await browser.evaluate(toolsTab, 'RECORDS.toMarkdown(library.records, {})');
    check('记录工作台显示标签并可生成 Markdown', markdown.includes('画质') && markdown.includes('测试'), markdown.slice(0, 120));
    const importResult = await browser.evaluate(toolsTab, `(async () => {
      const bundle = RECORDS.exportRecords(library.records);
      const copy = { ...bundle.records[0], id: crypto.randomUUID() };
      bundle.records.push(copy);
      const preview = await send('BCE_RECORDS_IMPORT', { bundle, previewOnly: true });
      const before = await send('BCE_RECORD_GET', { id: copy.id });
      const result = await send('BCE_RECORDS_IMPORT', { bundle });
      const after = await send('BCE_RECORD_GET', { id: copy.id });
      return { preview, before: before.record, result, tags: after.record?.tags };
    })()`, true);
    check('JSON 导入预览不写入、确认后跳过重复并保留标签',
      importResult.preview.added === 1 && importResult.preview.skipped === 1 && importResult.before === null
      && importResult.result.added === 1 && importResult.tags?.includes('画质'), JSON.stringify(importResult));
    const bar = await waitFor(() => browser.evaluate(page, `(() => {
      const bar = document.querySelector('#bce-shortcut');
      const status = bar?.shadowRoot?.querySelector('[data-status]')?.textContent;
      return status?.includes('已读') ? { status, pause: bar.shadowRoot.querySelector('[data-action=pause]').textContent } : null;
    })()`), 5000, 'shortcut bar');
    check('页面出现评论快捷栏', !!bar && bar.status.includes('已读') && bar.pause === '暂停本页', JSON.stringify(bar));

    // 选项页
    const options = await browser.open(`chrome-extension://${info.id}/extension/options.html`);
    await waitFor(() => browser.evaluate(options, "document.querySelector('[name=preset]:checked')?.value"), 5000, 'options form');
    await browser.screenshot(options, 'options-light.png', 820, 760, false);
    await browser.screenshot(options, 'options-dark.png', 820, 760, true);
    const savedOptions = await browser.evaluate(options, `(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const economy = document.querySelector('[name=preset][value=economy]');
      economy.checked = true; economy.dispatchEvent(new Event('input', { bubbles: true })); await wait(100);
      const locked = document.querySelector('[name=triggerGap]').disabled;
      document.querySelector('[type=submit][form=form]').click(); await wait(700);
      return { locked, preset: document.querySelector('[name=preset]:checked').value, gap: document.querySelector('[name=triggerGap]').value,
        status: document.querySelector('#status').textContent };
    })()`, true);
    const storedOptions = await browser.evaluate(popup, "chrome.storage.local.get('BCE_OPTIONS').then((d) => d.BCE_OPTIONS)", true);
    check('选项页保存了预设并写入扩展存储', savedOptions.preset === 'economy' && storedOptions?.preset === 'economy' && storedOptions.triggerGap === 1000, JSON.stringify(savedOptions));

    // 另一个界面刚关闭自动展开，设置页只改页数；保存不能把开关改回开。
    await browser.evaluate(popup, "chrome.runtime.sendMessage({ type: 'BCE_PATCH_SETTINGS', patch: { BCE_ENABLED: false } })", true);
    await browser.cdp.send('Page.bringToFront', {}, options);
    await sleep(200);
    const perField = await browser.evaluate(options, `(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const pages = document.querySelector('#maxPages');
      pages.value = '6'; pages.dispatchEvent(new Event('input', { bubbles: true })); await wait(100);
      document.querySelector('[type=submit][form=form]').click(); await wait(700);
      return { status: document.querySelector('#status').textContent };
    })()`, true);
    const after = await browser.evaluate(popup, "chrome.storage.local.get(['BCE_ENABLED','BCE_OPTIONS']).then((d) => ({ enabled: d.BCE_ENABLED, pages: d.BCE_OPTIONS.maxPages }))", true);
    check('设置页只提交修改字段，不覆盖较新的全局关闭', after.enabled === false && after.pages === 6, JSON.stringify({ perField, after }));

    const pageErrors = browser.errors.get(page) || [];
    check('模拟页没有未捕获的脚本异常', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | ').slice(0, 300));
  } finally {
    server.close();
    await browser.stop();
  }

  // ---------- 仓库根目录的真实扩展 + 线上 B 站页面（只读） ----------
  if (process.argv.includes('--live')) {
    const live = new Browser('live', repo);
    try {
      await live.start();
      const info = await live.extensionId('B站评论一键展开');
      check('仓库根目录可作为未打包扩展加载', info && info.state === 'ENABLED' && info.errors.length === 0, JSON.stringify(info));
      const page = await live.open('https://www.bilibili.com/bangumi/play/ep826732');
      await live.cdp.send('Page.bringToFront', {}, page);
      // 注入、握手和弹窗连接不依赖评论区是否渲染
      const injected = await waitFor(() => live.evaluate(page,
        "typeof window.GM_getValue === 'function' && window.__BCE_MAIN_BRIDGE__ ? location.pathname : null"), 20000, 'live injection');
      check('线上页面：脚本注入了页面世界', !!injected, injected);
      const ready = await live.evaluate(page, 'window.BCE_storageReady.then((value) => value)', true);
      check('线上页面：隔离世界完成握手', ready === true);
      const popup = await live.open(`chrome-extension://${info.id}/extension/popup.html`);
      await waitFor(() => live.evaluate(popup, "typeof connect === 'function' ? true : null"), 8000, 'popup scripts');
      const tabs = await waitFor(() => live.evaluate(popup, "chrome.tabs.query({ url: 'https://www.bilibili.com/*' }).then((l) => l.length ? l.map((t) => ({ id: t.id, url: t.url })) : null)", true), 8000, 'live tab');
      await live.cdp.send('Page.bringToFront', {}, page);
      await live.evaluate(popup, `connect(${JSON.stringify(tabs.at(-1))})`, true);
      await sleep(200);
      const view = await live.evaluate(popup, "({ status: document.querySelector('#status-text').textContent, menus: document.querySelectorAll('.chip').length, primary: !!document.querySelector('#tools .primary') })");
      check('线上页面：弹窗连接成功并列出操作', view.status.startsWith('已连接') && view.primary && view.menus === 8, JSON.stringify(view));
      await live.screenshot(popup, 'popup-live.png', 344, 620, false);
      const ours = (live.errors.get(page) || []).filter((text) => /评论展开|main-bridge|BCE_/.test(text));
      check('线上页面：没有来自本脚本的未捕获异常', ours.length === 0, ours.slice(0, 2).join(' | ').slice(0, 300));
      // 评论组件属性读取：B 站在无头会话里不一定渲染评论区，挂载了才验证
      let facts = null;
      try {
        facts = await waitFor(() => live.evaluate(page, `(() => {
          document.querySelector('bili-comments')?.scrollIntoView();
          const host = document.querySelector('bili-comments');
          const thread = host?.shadowRoot?.querySelector('bili-comment-thread-renderer');
          const replies = thread?.shadowRoot?.querySelector('bili-comment-replies-renderer');
          return replies ? { hasList: Array.isArray(replies.list), hasUser: !!replies.user,
            hasGetList: typeof replies.getList, params: host.getAttribute('data-params') } : null; })()`), 30000, 'live comment component');
      } catch {
        console.log('SKIP 线上页面：本次无头会话未渲染评论区，组件实例属性的读取未能在本轮复核');
      }
      if (facts) {
        check('线上页面：读到了评论组件的实例属性', facts.hasList && facts.hasGetList === 'function', JSON.stringify(facts));
      }
    } finally {
      await live.stop();
    }
  }

  console.log(failures ? `E2E_FAILED ${failures}` : 'E2E_PASSED');
  process.exit(failures ? 1 : 0);
})().catch((error) => {
  console.error('E2E_ERROR', error.stack || error);
  process.exit(2);
});

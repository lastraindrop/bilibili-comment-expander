// 工具栏弹窗：当前页面的开关与操作入口。脚本逻辑在页面里，这里只做展示和转发。
'use strict';

const { node, icon, switchRow, normalizeTitle } = BCE_UI;
const { stored: STORED, pauseTitles: PAUSE_TITLES, page: PAGE, actions: ACTIONS } = BCE_COMMANDS;
const manifest = chrome.runtime.getManifest();
const MATCHES = [...new Set(manifest.content_scripts.flatMap((entry) => entry.matches))];
const $ = (id) => document.getElementById(id);

let tab = null; // 受支持的当前标签页；null 表示当前页面不适用
let menus = null; // 页面登记的菜单命令；null 表示页面尚未连接
let menuError = ''; // 连接失败的具体原因（未注入、未握手等）
let connecting = false;
let stored = {};
let toastTimer = 0;

const escapeRegExp = (value) => value.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

// 清单里的规则是完整路径模式；弹窗必须按同样规则判断，不能只看主机。
function patternToRegExp(pattern) {
  const match = /^(\*|https?):\/\/([^/]+)(\/.*)$/.exec(pattern);
  if (!match) return null;
  const [, scheme, host, path] = match;
  const hostPattern = host.split('*').map(escapeRegExp).join('[^/]*');
  const pathPattern = path.split('*').map(escapeRegExp).join('.*');
  // 与 Chrome 匹配规则一致：未写端口时匹配任意端口
  return new RegExp(`^${scheme === '*' ? 'https?' : scheme}://${hostPattern}(?::\\d+)?${pathPattern}$`);
}

const MATCHERS = MATCHES.map(patternToRegExp).filter(Boolean);
function matchesAny(url) {
  try {
    const href = new URL(url).href;
    return MATCHERS.some((pattern) => pattern.test(href));
  } catch {
    return false;
  }
}

const pageTypes = { video: '视频页', 'bangumi/play': '番剧页', 'medialist/play': '列表播放页', opus: '动态页' };
function pageLabel(url) {
  try {
    const { hostname, pathname } = new URL(url);
    if (hostname === 't.bilibili.com') return '动态详情页';
    if (hostname === 'space.bilibili.com') return '空间页';
    return pageTypes[pathname.match(/\/(video|bangumi\/play|medialist\/play|opus)\//)?.[1]] || 'B 站页面';
  } catch {
    return 'B 站页面';
  }
}

function toast(message) {
  const element = $('toast');
  element.textContent = message;
  element.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.remove('show'), 1600);
}

const storedFlag = (item) => (typeof stored[item.key] === 'boolean' ? stored[item.key] : item.fallback);

async function setStored(key, value) {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'BCE_PATCH_SETTINGS', patch: { [key]: value } });
    if (!response?.ok) throw new Error(response?.error || '保存失败');
    stored[key] = value;
  } catch (e) {
    toast(`保存失败：${e.message || '请重试'}`);
  }
  render();
  if (Array.isArray(menus)) await connect(tab);
}

// 在页面里执行一条菜单命令
async function runCommand(menuId, closes) {
  if (!tab) return;
  let response = null;
  try {
    response = await chrome.tabs.sendMessage(tab.id, { type: 'BCE_RUN', menuId });
  } catch {
    // 页面没有内容脚本
  }
  if (!response?.ok) {
    toast('页面没有响应，请刷新后重试');
    await connect(tab);
    return;
  }
  if (closes) {
    window.close(); // 命令会在页面里打开面板，把视线交还给页面
    return;
  }
  toast('已执行');
  await connect(tab);
}

function chip(menu, spec) {
  const title = normalizeTitle(menu.title);
  const button = node('button', 'chip');
  button.type = 'button';
  button.append(icon(spec.icon), node('span', null, spec.label));
  if (spec.active) button.setAttribute('aria-pressed', String(!!spec.active(menu.title)));
  button.addEventListener('click', () => {
    if (spec.opensOptions) void chrome.runtime.openOptionsPage();
    else void runCommand(menu.menuId, !!spec.closes);
  });
  return button;
}

function primary(menu, spec) {
  const button = node('button', 'primary');
  button.type = 'button';
  const text = node('span', 'primary-text');
  text.append(node('span', 'primary-label', spec.label), node('small', 'primary-hint', spec.hint));
  button.append(icon(spec.icon), text);
  button.addEventListener('click', () => void runCommand(menu.menuId, true));
  return button;
}

function render() {
  const supported = !!tab;
  const connected = Array.isArray(menus);
  $('status-dot').className = `dot ${connected ? 'on' : supported ? 'off' : ''}`;
  $('status-text').textContent = !supported ? '当前页面不受支持'
    : connected ? `已连接 · ${pageLabel(tab.url)}`
    : connecting ? '正在连接…'
    : menuError === 'not injected' ? '页面尚未注入脚本，请刷新后重试'
    : '页面暂未连接，请刷新后重试';

  const byTitle = new Map((menus || []).map((menu) => [normalizeTitle(menu.title), menu]));

  const switches = $('switches');
  switches.replaceChildren(...STORED.map((item) => switchRow({
    label: item.label, hint: item.hint, checked: storedFlag(item), compact: true,
    onToggle: () => void setStored(item.key, !storedFlag(item)),
  })));
  const pauseMenu = PAUSE_TITLES.map((title) => byTitle.get(title)).find(Boolean);
  if (pauseMenu) {
    switches.append(switchRow({
      label: PAGE.label, hint: PAGE.hint,
      checked: normalizeTitle(pauseMenu.title) === PAUSE_TITLES[1],
      onToggle: () => void runCommand(pauseMenu.menuId, false),
    }));
  }

  const tools = $('tools');
  const actions = $('actions');
  tools.replaceChildren();
  actions.replaceChildren();
  for (const [title, spec] of Object.entries(ACTIONS)) {
    const menu = byTitle.get(title);
    if (!menu) continue;
    if (spec.group === 'tools') tools.append(primary(menu, spec));
    else actions.append(chip(menu, spec));
  }
  for (const [title, menu] of byTitle) {
    const known = title in ACTIONS || PAUSE_TITLES.includes(title) || STORED.some((item) => item.menuTitle === title);
    if (!known) actions.append(chip(menu, { label: title, icon: 'pulse' })); // 脚本新增、弹窗尚未登记的命令
  }

  const notice = $('notice');
  notice.replaceChildren();
  notice.hidden = supported && connected;
  if (!supported) {
    notice.textContent = '打开 B 站的视频、番剧或动态页面后，这里会显示该页面的开关和操作。上面的开关对之后打开的页面生效。';
  } else if (connecting) {
    notice.textContent = '正在读取页面里的展开命令…';
  } else if (menuError === 'not injected') {
    notice.textContent = '这个页面还没有内容脚本。页面刚打开或扩展刚更新过时，刷新即可连接。';
    const reload = node('button', 'link', '刷新页面');
    reload.type = 'button';
    reload.addEventListener('click', () => void chrome.tabs.reload(tab.id));
    notice.append(' ', reload);
  } else {
    notice.append(document.createTextNode('脚本没有响应这个页面。请刷新重试；仍不连接时，先检查扩展是否已启用。'));
    const reload = node('button', 'link', '刷新页面');
    reload.type = 'button';
    reload.addEventListener('click', () => void chrome.tabs.reload(tab.id));
    notice.append(' ', reload);
  }
}

async function connect(target) {
  tab = target;
  menus = null;
  menuError = '';
  connecting = !!target;
  render();
  if (tab) {
    try {
      const response = await chrome.tabs.sendMessage(tab.id, { type: 'BCE_MENUS' });
      // 隔离世界统一回复 { ok, payload } 或 { ok: false, error }
      if (response?.ok && Array.isArray(response.payload?.menus)) menus = response.payload.menus;
      else menuError = response?.error || 'not connected';
    } catch {
      menuError = 'not injected'; // 内容脚本尚未注入
    }
  }
  connecting = false;
  render();
  await loadDraftHint();
}

async function loadDraftHint() {
  const panel = $('draft');
  panel.hidden = true;
  if (!tab) return;
  try {
    const response = await chrome.runtime.sendMessage({ type: 'BCE_CAPTURE_ACTIVE_DRAFT', tabId: tab.id, summaryOnly: true });
    if (!response?.ok || !response.payload?.summary) return;
    panel.hidden = false;
    const { title, count } = response.payload.summary;
    $('draft-title').textContent = `当前预览：${title || '未命名记录'}（${count} 条）`;
  } catch {
    // 没有预览或页面不支持时保持隐藏
  }
}

async function openTools() {
  await chrome.tabs.create({ url: chrome.runtime.getURL('extension/tools.html') });
  window.close();
}

async function saveDraft() {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'BCE_CAPTURE_ACTIVE_DRAFT', tabId: tab?.id });
    if (!response?.ok) throw new Error(response?.error || '没有可保存的预览');
    await chrome.tabs.create({ url: response.payload.url });
    window.close();
  } catch (e) {
    toast(e.message || '保存失败');
  }
}

async function init() {
  $('version').textContent = `v${manifest.version}`;
  $('open-options').addEventListener('click', () => void chrome.runtime.openOptionsPage());
  $('open-tools').addEventListener('click', () => void openTools());
  $('save-draft').addEventListener('click', () => void saveDraft());
  const settings = await chrome.runtime.sendMessage({ type: 'BCE_GET_SETTINGS' }).catch(() => null);
  stored = settings?.ok ? settings.payload : {};
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const [key, { newValue }] of Object.entries(changes)) stored[key] = newValue;
    render();
  });
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  await connect(active && matchesAny(active.url) ? active : null);
}

init().catch((e) => {
  $('status-dot').className = 'dot off';
  $('status-text').textContent = `初始化失败：${e.message}`;
});

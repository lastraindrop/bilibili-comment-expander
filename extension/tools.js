// 扩展记录工作台：查看、筛选、改名、删除和导出评论快照。
// 所有写入都经由 service worker，避免与弹窗、设置页并发覆盖。
'use strict';

const RECORDS = globalThis.BCE_RECORDS;
const $ = (id) => document.getElementById(id);
const manifest = chrome.runtime.getManifest();
const params = new URLSearchParams(location.search);
const draftTab = Number(params.get('tab'));
const draftId = params.get('draft');

let library = { records: [], broken: [], orphanTitles: [], count: 0, bytes: 0 };
let selected = new Set();
let pendingDraft = null;
let filter = '';

// 创建并挂到父级的小工具；与 ui.js 的 node(tag, className, text) 区分开。
function el(tag, className, text, parent) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text != null) element.textContent = text;
  if (parent) parent.append(element);
  return element;
}

async function send(type, payload = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...payload });
  if (!response?.ok) throw new Error(response?.error || '操作失败');
  return response.payload;
}

function scopeLabel(scope) {
  return { single: '单条', floor: '整楼', chain: '回复链' }[scope] || scope;
}

function sourceLabel(record) {
  if (record.source?.type === 'space') return '来源空间';
  if (record.source?.exact === false) return '来源页面（仅到宿主页）';
  return '来源页面';
}

function sourceUrl(record) {
  try {
    const url = new URL(record.source?.url);
    if (url.protocol === 'https:' && !url.username && !url.password
      && ['www.bilibili.com', 'space.bilibili.com', 't.bilibili.com'].includes(url.hostname)) return url.href;
  } catch {
    // Old or imported records may not contain a valid source.
  }
  return null;
}
function setStatus(text, kind = '') {
  $('status').textContent = text;
  $('status').className = `status ${kind}`;
}

function setFooter(text, kind = '') {
  $('footer-status').textContent = text;
  $('footer-status').className = `save-status ${kind}`;
}

function match(record) {
  if (!filter) return true;
  const needle = filter.normalize('NFKC').toLowerCase();
  const hay = [record.title, record.source?.url || '', ...(record.tags || []), ...record.comments.map((item) => item.text)]
    .join('\n').normalize('NFKC').toLowerCase();
  return hay.includes(needle);
}

function sorted() {
  const records = library.records.filter(match);
  if ($('sort').value === 'title') records.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));
  else records.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  return records;
}

async function exportRecords(records) {
  if (!records.length) {
    setFooter('请先选择要导出的记录。', 'error');
    return;
  }
  const options = { redactAuthors: $('redact').checked, hideSource: $('hide-source').checked };
  const markdown = $('format').value === 'markdown';
  const content = markdown
    ? RECORDS.toMarkdown(records, options)
    : JSON.stringify(RECORDS.exportRecords(records, options), null, 2);
  download(content, markdown ? 'md' : 'json');
  setFooter(`已导出 ${records.length} 条（${markdown ? 'Markdown' : 'JSON'}）。`, 'ok');
}

function download(content, extension, name = 'bilibili-comment-records') {
  const type = extension === 'md' ? 'text/markdown;charset=utf-8' : 'application/json;charset=utf-8';
  const url = URL.createObjectURL(new Blob([content], { type }));
  const anchor = el('a');
  anchor.href = url;
  anchor.download = `${name}.${extension}`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function row(record) {
  const li = el('li', 'record-row');
  const check = el('input');
  check.type = 'checkbox';
  check.checked = selected.has(record.id);
  check.setAttribute('aria-label', `选择 ${record.title}`);
  check.addEventListener('change', () => {
    if (check.checked) selected.add(record.id);
    else selected.delete(record.id);
    updateCount();
  });
  const text = el('div', 'record-text');
  el('strong', null, record.title, text);
  el('span', 'record-meta', `${scopeLabel(record.scope)} · ${record.comments.length} 条 · ${new Date(record.savedAt).toLocaleString()}`, text);
  if (record.tags?.length) el('span', 'record-tags', `标签：${record.tags.join('、')}`, text);
  const url = sourceUrl(record);
  if (url) {
    const source = el('a', 'record-source', sourceLabel(record), text);
    source.href = url;
    source.target = '_blank';
    source.rel = 'noopener noreferrer';
  }
  const actions = el('div', 'record-actions');
  const buttons = [
    ['查看', () => void showDetail(record)],
    ['改名', () => void rename(record)],
    ['标签', () => void editTags(record)],
    ['导出', () => void exportRecords([record])],
    ['删除', () => void remove(record)],
  ];
  for (const [label, action] of buttons) {
    const button = el('button', label === '删除' ? 'btn btn-danger' : 'btn', label, actions);
    button.type = 'button';
    button.addEventListener('click', action);
  }
  li.append(check, text, actions);
  return li;
}

function updateCount() {
  const list = sorted();
  const hiddenSelected = selected.size - list.filter((record) => selected.has(record.id)).length;
  const selection = selected.size ? ` 已选 ${selected.size} 项（${hiddenSelected} 项不在当前筛选中）。` : '';
  $('status').textContent = library.count
    ? `共 ${library.count} 项，约 ${Math.ceil(library.bytes / 1024)} KiB；当前显示 ${list.length} 项。${selection}`
    : '还没有保存的记录。准备好 B 站评论预览后，从扩展图标选择「保存当前预览」。';
  $('status').className = 'status';
}

function render() {
  const list = sorted();
  $('list').replaceChildren(...list.map(row));
  $('broken').hidden = !(library.broken.length || library.orphanTitles.length);
  if (!(library.broken.length || library.orphanTitles.length)) return;
  const parts = [];
  if (library.broken.length) parts.push(`${library.broken.length} 项正文损坏或版本不支持`);
  if (library.orphanTitles.length) parts.push(`${library.orphanTitles.length} 项只有孤立元数据`);
  $('broken-text').textContent = `记录库里有 ${parts.join('、')}，未展示在列表中。版本不支持的记录会保留。`;
  updateCount();
}

async function refresh(quiet = false) {
  try {
    library = await send('BCE_RECORDS_LIST');
    for (const id of [...selected]) if (!library.records.some((record) => record.id === id)) selected.delete(id);
    if (!quiet) setStatus('');
    render();
    updateCount();
  } catch (e) {
    setStatus(`无法读取记录库：${e.message}`, 'error');
  }
}

async function showDetail(summary) {
  try {
    const { record } = await send('BCE_RECORD_GET', { id: summary.id });
    if (!record) throw new Error('记录已移除');
    $('dialog-title').textContent = record.title;
    $('dialog-meta').textContent = `${scopeLabel(record.scope)} · ${record.comments.length} 条 · ${new Date(record.savedAt).toLocaleString()}`
      + (record.tags?.length ? ` · 标签 ${record.tags.join('、')}` : '');
    const source = $('dialog-source');
    source.replaceChildren();
    const url = sourceUrl(record);
    if (url) {
      const link = el('a', null, `打开${sourceLabel(record)}`, source);
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
    const list = $('dialog-comments');
    list.replaceChildren();
    for (const item of record.comments) {
      const li = el('li', null, null, list);
      const name = item.author?.nickname || (item.author?.uid ? `UID ${item.author.uid}` : '未知作者');
      el('strong', null, `${name} · ${item.level === 'root' ? '顶层' : '回复'}`, li);
      const body = el('p', null, item.text, li);
      body.style.whiteSpace = 'pre-wrap';
    }
    $('detail-dialog').showModal();
  } catch (e) {
    setFooter(`无法打开记录：${e.message}`, 'error');
  }
}

async function rename(record) {
  const title = window.prompt('记录标题', record.title);
  if (title == null) return;
  try {
    await send('BCE_RECORD_RENAME', { id: record.id, title });
    await refresh();
    setFooter('标题已修改。', 'ok');
  } catch (e) {
    setFooter(`改名失败：${e.message}`, 'error');
  }
}

async function editTags(record) {
  const current = (record.tags || []).join(', ');
  const input = window.prompt('标签（用逗号分隔，最多 10 个，每个最多 30 字）', current);
  if (input == null) return;
  const tags = input.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean);
  try {
    await send('BCE_RECORD_TAGS', { id: record.id, tags });
    await refresh();
    setFooter('标签已保存。', 'ok');
  } catch (e) {
    setFooter(`标签保存失败：${e.message}`, 'error');
  }
}

async function remove(record) {
  if (!window.confirm(`删除本地记录「${record.title}」？`)) return;
  try {
    await send('BCE_RECORD_DELETE', { id: record.id });
    selected.delete(record.id);
    await refresh();
    setFooter('已删除。', 'ok');
  } catch (e) {
    setFooter(`删除失败：${e.message}`, 'error');
  }
}

async function cleanBroken() {
  if (!window.confirm('清理记录库中无法读取的条目？正常记录不会受影响。')) return;
  try {
    const { removed } = await send('BCE_RECORDS_DELETE_BROKEN');
    await refresh();
    setFooter(`已清理 ${removed} 个不可读条目。`, 'ok');
  } catch (e) {
    setFooter(`清理失败：${e.message}`, 'error');
  }
}

async function showDraft() {
  if (!draftId || !Number.isInteger(draftTab)) return;
  try {
    const { record } = await send('BCE_DRAFT_READ', { tabId: draftTab, id: draftId });
    pendingDraft = record;
    $('draft-panel').hidden = false;
    $('draft-summary').textContent = `${record.title} · ${scopeLabel(record.scope)} · ${record.comments.length} 条`
      + (record.source?.url ? ` · ${sourceLabel(record)}：${record.source.url}` : '');
    const list = $('draft-comments');
    list.replaceChildren();
    for (const item of record.comments.slice(0, 10)) {
      const li = el('li', null, null, list);
      el('strong', null, item.author?.nickname || '未知作者', li);
      const body = el('p', null, item.text, li);
      body.style.whiteSpace = 'pre-wrap';
    }
    if (record.comments.length > 10) {
      const more = el('li', null, null, list);
      const button = el('button', 'btn', `查看其余 ${record.comments.length - 10} 条`, more);
      button.type = 'button';
      button.addEventListener('click', () => {
        for (const item of record.comments.slice(10)) {
          const li = el('li', null, null, list);
          el('strong', null, item.author?.nickname || '未知作者', li);
          el('p', null, item.text, li).style.whiteSpace = 'pre-wrap';
        }
        more.remove();
      }, { once: true });
    }
  } catch (e) {
    $('draft-panel').hidden = false;
    $('draft-summary').textContent = `无法读取当前预览：${e.message}`;
  }
}

async function saveDraft() {
  if (!pendingDraft) return;
  $('save-draft').disabled = true;
  try {
    await send('BCE_RECORD_SAVE', { tabId: draftTab, record: pendingDraft });
    pendingDraft = null;
    $('draft-panel').hidden = true;
    setFooter('已保存到本地记录。', 'ok');
    await refresh(true);
  } catch (e) {
    setFooter(`保存失败：${e.message}`, 'error');
    $('save-draft').disabled = false;
  }
}

function discardDraft() {
  pendingDraft = null;
  $('draft-panel').hidden = true;
  setFooter('已放弃这份预览。');
}

$('filter').addEventListener('input', () => {
  filter = $('filter').value.trim();
  render();
  updateCount();
});
$('sort').addEventListener('change', render);
$('refresh').addEventListener('click', () => void refresh());
$('backup').addEventListener('click', async () => {
  try {
    const latest = await send('BCE_RECORDS_LIST');
    download(JSON.stringify(RECORDS.exportRecords(latest.records), null, 2), 'json');
    setFooter(`已备份 ${latest.records.length} 条可读记录。`, 'ok');
  } catch (e) {
    setFooter(`备份失败：${e.message}`, 'error');
  }
});
$('raw-backup').addEventListener('click', async () => {
  try {
    const values = await send('BCE_RECORDS_RAW_BACKUP');
    download(JSON.stringify(values, null, 2), 'json', 'bilibili-comment-records-raw');
    setFooter('已备份包括未知版本在内的原始记录数据。', 'ok');
  } catch (e) {
    setFooter(`备份失败：${e.message}`, 'error');
  }
});
$('import').addEventListener('change', async (event) => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  try {
    if (file.size > RECORDS.RECORD_BYTES * 4) throw new Error('备份文件过大');
    const bundle = JSON.parse(await file.text());
    const preview = await send('BCE_RECORDS_IMPORT', { bundle, previewOnly: true });
    if (!window.confirm(`导入 ${preview.added} 项，跳过 ${preview.skipped} 项同 ID 记录？`)) return;
    const result = await send('BCE_RECORDS_IMPORT', { bundle });
    await refresh(true);
    setFooter(`已导入 ${result.added} 项，跳过 ${result.skipped} 项。`, 'ok');
  } catch (e) {
    setFooter(`导入失败：${e.message}`, 'error');
  }
});
$('select-all').addEventListener('click', () => {
  const ids = sorted().map((record) => record.id);
  if (ids.every((id) => selected.has(id))) for (const id of ids) selected.delete(id);
  else for (const id of ids) selected.add(id);
  render();
  updateCount();
});
$('export-selected').addEventListener('click', () => {
  const chosen = library.records.filter((record) => selected.has(record.id));
  void exportRecords(chosen);
});
$('clean-broken').addEventListener('click', () => void cleanBroken());
$('save-draft').addEventListener('click', () => void saveDraft());
$('discard-draft').addEventListener('click', () => void discardDraft());

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !Object.keys(changes).some((key) => key.startsWith('BCE_RECORD_'))) return;
  void refresh(true);
});

$('version').textContent = `v${manifest.version}`;
(async () => {
  await refresh(true);
  await showDraft();
})().catch((e) => setStatus(`初始化失败：${e.message}`, 'error'));

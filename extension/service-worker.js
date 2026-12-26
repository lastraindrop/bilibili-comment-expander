// 扩展的可信存储入口。记录、标题和设置的写入都集中在这里串行处理；
// 页面世界和隔离世界只能通过明确的操作读取设置得到当前页所需的配置。
'use strict';

importScripts('records.js');

const RECORDS = globalThis.BCE_RECORDS;
const SETTING_KEYS = ['BCE_ENABLED', 'BCE_ALL_PAGES', 'BCE_AUTOSCROLL', 'BCE_OPTIONS'];

// 记录和设置不再对内容脚本开放。低版本 Chromium 没有这个能力时保持默认，桥接仍只提供设置读取。
if (chrome.storage.local.setAccessLevel) {
  chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
}

let writeQueue = Promise.resolve();
function serial(task) {
  const run = writeQueue.then(task, task);
  writeQueue = run.catch(() => {});
  return run;
}

function fail(error) {
  return { ok: false, error: error.message || String(error) };
}

function ok(payload = {}) {
  return { ok: true, payload };
}

async function readAll() {
  return chrome.storage.local.get(null);
}

async function readSettings() {
  const all = await chrome.storage.local.get(SETTING_KEYS);
  const data = {};
  for (const key of SETTING_KEYS) if (Object.hasOwn(all, key)) data[key] = all[key];
  return data;
}

// 只把设置键发给页面；记录键、标题和草稿都不能通过这条路径离开扩展。
async function settingsSnapshot() {
  return readSettings();
}

function settingsChanged(changes) {
  return Object.keys(changes).some((key) => SETTING_KEYS.includes(key));
}

async function listRecords() {
  const all = await readAll();
  const library = RECORDS.inspectLibrary(all);
  // 工具页需要正文才能按内容筛选；记录库上限只有 200 项 / 5 MiB。
  const records = library.records.map(({ id }) => RECORDS.recordFrom(
    all[RECORDS.recordKey(id)], all[RECORDS.titleKey(id)], all[RECORDS.tagsKey(id)],
  ));
  return { ...library, records };
}

async function readRecord(id) {
  if (!RECORDS.ID_PATTERN.test(id)) throw new Error('无效的记录 ID');
  const all = await readAll();
  const value = all[RECORDS.recordKey(id)];
  return value && RECORDS.validRecord(value, id)
    ? RECORDS.recordFrom(value, all[RECORDS.titleKey(id)], all[RECORDS.tagsKey(id)])
    : null;
}

async function saveRecord(value) {
  if (!value || !RECORDS.validRecord(value, value.id)) throw new Error('记录格式无效');
  return serial(async () => {
    const all = await readAll();
    const library = RECORDS.inspectLibrary(all);
    const existing = all[RECORDS.recordKey(value.id)];
    if (!existing && library.count >= RECORDS.RECORD_LIMIT) throw new Error('记录库已达到 200 项，请先导出或删除旧记录');
    const previousBytes = existing ? RECORDS.byteSize(existing) : 0;
    if (library.bytes - previousBytes + RECORDS.byteSize(value) > RECORDS.RECORD_BYTES) {
      throw new Error('记录库接近容量上限，请先导出或删除旧记录');
    }
    const clean = { ...value };
    const tags = Array.isArray(clean.tags) ? RECORDS.normalizeTags(clean.tags) : [];
    delete clean.tags;
    await chrome.storage.local.set({ [RECORDS.recordKey(value.id)]: clean });
    if (tags.length) await chrome.storage.local.set({ [RECORDS.tagsKey(value.id)]: tags });
    return { id: value.id };
  });
}

async function renameRecord(id, title) {
  if (!RECORDS.ID_PATTERN.test(id)) throw new Error('无效的记录 ID');
  const text = String(title || '').trim().slice(0, 100);
  return serial(async () => {
    const all = await readAll();
    if (!all[RECORDS.recordKey(id)]) throw new Error('记录已移除');
    await chrome.storage.local.set({ [RECORDS.titleKey(id)]: text || '未命名记录' });
    return { id, title: text || '未命名记录' };
  });
}

async function updateRecordTags(id, tags) {
  if (!RECORDS.ID_PATTERN.test(id)) throw new Error('无效的记录 ID');
  const next = RECORDS.normalizeTags(tags);
  return serial(async () => {
    const all = await readAll();
    if (!all[RECORDS.recordKey(id)]) throw new Error('记录已移除');
    if (next.length) await chrome.storage.local.set({ [RECORDS.tagsKey(id)]: next });
    else await chrome.storage.local.remove(RECORDS.tagsKey(id));
    return { id, tags: next };
  });
}

async function deleteRecord(id) {
  if (!RECORDS.ID_PATTERN.test(id)) throw new Error('无效的记录 ID');
  return serial(async () => {
    await chrome.storage.local.remove([RECORDS.recordKey(id), RECORDS.titleKey(id), RECORDS.tagsKey(id)]);
    return { id };
  });
}

async function deleteBrokenRecords() {
  return serial(async () => {
    const all = await readAll();
    const { broken, orphanTitles } = RECORDS.inspectLibrary(all);
    const removable = broken.filter(({ id }) => {
      const version = all[RECORDS.recordKey(id)]?.schemaVersion;
      return !Number.isInteger(version) || version === 1;
    });
    const keys = [
      ...removable.flatMap(({ id }) => [RECORDS.recordKey(id), RECORDS.titleKey(id), RECORDS.tagsKey(id)]),
      ...orphanTitles.flatMap(({ id }) => [RECORDS.titleKey(id), RECORDS.tagsKey(id)]),
    ];
    if (keys.length) await chrome.storage.local.remove(keys);
    return { removed: removable.length + orphanTitles.length };
  });
}

async function importRecords(bundle, previewOnly) {
  if (bundle?.schemaVersion !== 1 || !Array.isArray(bundle.records) || bundle.records.length > RECORDS.RECORD_LIMIT) {
    throw new Error('不支持的备份格式或记录数量超限');
  }
  return serial(async () => {
    const all = await readAll();
    const library = RECORDS.inspectLibrary(all);
    const entries = {};
    let added = 0;
    let skipped = 0;
    let bytes = library.bytes;
    for (const record of bundle.records) {
      if (!RECORDS.ID_PATTERN.test(record?.id || '') || !RECORDS.validRecord(record, record.id)) {
        throw new Error('备份含有无效记录；未写入任何记录');
      }
      const key = RECORDS.recordKey(record.id);
      if (Object.hasOwn(all, key) || Object.hasOwn(entries, key)) {
        skipped++;
        continue;
      }
      const { tags, ...body } = record;
      const normalizedTags = RECORDS.normalizeTags(tags);
      entries[key] = body;
      if (normalizedTags.length) entries[RECORDS.tagsKey(record.id)] = normalizedTags;
      bytes += RECORDS.byteSize(body) + RECORDS.byteSize(normalizedTags.length ? normalizedTags : null) + 4;
      added++;
    }
    if (library.count + added > RECORDS.RECORD_LIMIT || bytes > RECORDS.RECORD_BYTES) {
      throw new Error('导入会超过记录库容量；未写入任何记录');
    }
    if (!previewOnly && added) await chrome.storage.local.set(entries);
    return { added, skipped };
  });
}

// 设置按字段合并：只写入本次实际修改的字段，保留其他界面较新的选择。
async function patchSettings(patch) {
  if (!patch || typeof patch !== 'object') throw new Error('无效的设置更新');
  return serial(async () => {
    const current = await readAll();
    const next = {};
    if (Object.hasOwn(patch, 'BCE_ENABLED') && typeof patch.BCE_ENABLED === 'boolean') next.BCE_ENABLED = patch.BCE_ENABLED;
    if (Object.hasOwn(patch, 'BCE_ALL_PAGES') && typeof patch.BCE_ALL_PAGES === 'boolean') next.BCE_ALL_PAGES = patch.BCE_ALL_PAGES;
    if (Object.hasOwn(patch, 'BCE_AUTOSCROLL') && typeof patch.BCE_AUTOSCROLL === 'boolean') next.BCE_AUTOSCROLL = patch.BCE_AUTOSCROLL;
    if (Object.hasOwn(patch, 'BCE_OPTIONS') && patch.BCE_OPTIONS && typeof patch.BCE_OPTIONS === 'object') {
      next.BCE_OPTIONS = mergeOptions(current.BCE_OPTIONS, patch.BCE_OPTIONS);
    }
    if (!Object.keys(next).length) return { changed: [] };
    await chrome.storage.local.set(next);
    // 不等待所有标签页应答：弹窗正在等待本次写入结果，后台标签页可能在忙。
    // 由存储变更监听通知页面重新读取。
    return { changed: Object.keys(next), values: next };
  });
}

function changedSettings(changes) {
  const values = {};
  for (const [key, { newValue }] of Object.entries(changes || {})) {
    if (SETTING_KEYS.includes(key)) values[key] = newValue ?? null;
  }
  return values;
}

async function broadcastSettings(values) {
  try {
    const tabs = await chrome.tabs.query({});
    await Promise.allSettled(tabs.filter((tab) => tab.id != null)
      .map((tab) => chrome.tabs.sendMessage(tab.id, { type: 'BCE_SETTINGS_CHANGED', values })));
  } catch {
    // 标签页暂时不可达时由下次扫描前的握手补偿；不让设置写入失败。
  }
}

const OPTION_RANGES = {
  triggerGap: [300, 2000], maxInFlight: [1, 2], viewportMargin: [0, 2],
  maxPages: [1, 10], pageBudget: [1, 300],
};
const PRESETS = new Set(['balanced', 'economy', 'custom']);

function mergeOptions(current, patch) {
  const base = current && current.version === 1 ? { ...current } : { version: 1 };
  if (Object.hasOwn(patch, 'preset') && PRESETS.has(patch.preset)) base.preset = patch.preset;
  if (Object.hasOwn(patch, 'catchUp') && typeof patch.catchUp === 'boolean') base.catchUp = patch.catchUp;
  for (const [key, [min, max]] of Object.entries(OPTION_RANGES)) {
    if (!Object.hasOwn(patch, key)) continue;
    const value = patch[key];
    if (Number.isFinite(value) && value >= min && value <= max
      && (key === 'viewportMargin' || Number.isInteger(value))) base[key] = value;
  }
  // 预设始终覆盖手动间隔，避免界面显示与实际派发节奏不一致。
  if (base.preset === 'balanced') Object.assign(base, { triggerGap: 500, maxInFlight: 1 });
  if (base.preset === 'economy') Object.assign(base, { triggerGap: 1000, maxInFlight: 1 });
  return base;
}

// 弹窗或工作台向当前页面读取「记录…」打开的那份预览；页面只返回当前可见的草稿。
async function captureActiveDraft(tabId, summaryOnly) {
  let id = Number.isInteger(tabId) ? tabId : null;
  if (id == null) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    id = tab?.id ?? null;
  }
  if (id == null) throw new Error('没有可用的标签页');
  let response;
  try {
    response = await chrome.tabs.sendMessage(id, { type: 'BCE_CAPTURE_DRAFT' });
  } catch {
    throw new Error('页面没有响应，请刷新后重试');
  }
  const record = response?.ok ? response.payload?.record : null;
  if (!record || !RECORDS.validRecord(record, record.id)) throw new Error('当前页面没有可直接保存的评论预览');
  if (summaryOnly) return { summary: { title: record.title, count: record.comments.length } };
  const url = chrome.runtime.getURL(`extension/tools.html?tab=${id}&draft=${encodeURIComponent(record.id)}`);
  return { url };
}

chrome.runtime.onInstalled.addListener(() => {
  // 旧版本留下的记录键不需要迁移；同扩展 ID 升级时直接读取。
  chrome.storage.local.get(null).catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const type = message?.type;
  const trusted = sender.id === chrome.runtime.id;
  if (!trusted) {
    sendResponse(fail(new Error('来源不可信')));
    return false;
  }
  // 内容脚本可以读取设置和报告当前页面的草稿；
  // 记录正文、标题、删除和容量操作只能在扩展自有界面中执行。
  // 扩展页面也可能在标签页里打开，所以不能只凭 sender.tab 判断来源。
  const extensionOrigin = chrome.runtime.getURL('');
  const fromExtensionPage = typeof sender.url === 'string' && sender.url.startsWith(extensionOrigin);
  const fromContentScript = !fromExtensionPage;
  const contentAllowed = new Set(['BCE_GET_SETTINGS']);
  if (fromContentScript && !contentAllowed.has(type)) {
    sendResponse(fail(new Error('该操作只能在扩展界面中执行')));
    return false;
  }
  const run = async () => {
    switch (type) {
      case 'BCE_GET_SETTINGS':
        return settingsSnapshot();
      case 'BCE_PATCH_SETTINGS':
        return patchSettings(message.patch);
      case 'BCE_RECORDS_LIST':
        return listRecords();
      case 'BCE_RECORDS_IMPORT':
        return importRecords(message.bundle, message.previewOnly === true);
      case 'BCE_RECORDS_RAW_BACKUP': {
        const all = await readAll();
        return Object.fromEntries(Object.entries(all).filter(([key]) => key.startsWith(RECORDS.RECORD_PREFIX)));
      }
      case 'BCE_RECORD_GET':
        return { record: await readRecord(message.id) };
      case 'BCE_RECORD_SAVE': {
        const { tabId, record } = message;
        if (!Number.isInteger(tabId) || !record?.id) throw new Error('预览来源缺失');
        const response = await chrome.tabs.sendMessage(tabId, { type: 'BCE_CAPTURE_DRAFT' })
          .catch(() => null);
        const current = response?.ok ? response.payload?.record : null;
        if (!current || JSON.stringify(current) !== JSON.stringify(record)) {
          throw new Error('来源预览已关闭或变更，请重新生成');
        }
        return saveRecord(current);
      }
      case 'BCE_RECORD_RENAME':
        return renameRecord(message.id, message.title);
      case 'BCE_RECORD_TAGS':
        return updateRecordTags(message.id, message.tags);
      case 'BCE_RECORD_DELETE':
        return deleteRecord(message.id);
      case 'BCE_RECORDS_DELETE_BROKEN':
        return deleteBrokenRecords();
      case 'BCE_CAPTURE_ACTIVE_DRAFT':
        return captureActiveDraft(message.tabId, message.summaryOnly === true);
      case 'BCE_DRAFT_READ': {
        const tabId = Number(message.tabId);
        if (!Number.isInteger(tabId)) throw new Error('无效的标签页');
        let response;
        try {
          response = await chrome.tabs.sendMessage(tabId, { type: 'BCE_CAPTURE_DRAFT' });
        } catch {
          throw new Error('来源标签页不可用，请重新打开评论预览');
        }
        const record = response?.ok ? response.payload?.record : null;
        if (!record || !RECORDS.validRecord(record, record.id) || (message.id && record.id !== message.id)) {
          throw new Error('当前页面没有可直接保存的评论预览');
        }
        return { record };
      }
      default:
        throw new Error('未知的请求');
    }
  };
  run().then((payload) => sendResponse(ok(payload)), (error) => sendResponse(fail(error)));
  return true;
});

// 设置变更后只通知设置了内容脚本的标签页；内容脚本再取裁剪后的设置快照。
// chrome.runtime.sendMessage 不会送达内容脚本，必须逐个标签页转发。
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !settingsChanged(changes)) return;
  void broadcastSettings(changedSettings(changes));
});

// 本地记录的数据规则：校验、容量、标题和导出。
// 扩展工作台直接引用；service worker 通过 importScripts 使用。
// 这里不接触页面或 chrome API，便于在 Node 里单独测试。
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BCE_RECORDS = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const RECORD_PREFIX = 'BCE_RECORD_';
  const TITLE_PREFIX = 'BCE_RECORD_TITLE_';
  const TAGS_PREFIX = 'BCE_RECORD_TAGS_';
  const RECORD_LIMIT = 200;
  const RECORD_BYTES = 5 * 1024 * 1024;
  const ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const KEY_PATTERN = /^BCE_RECORD_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const SCOPES = ['single', 'floor', 'chain'];
  const SCOPE_LABELS = { single: '单条', floor: '整楼', chain: '回复链' };

  const encoder = new TextEncoder();
  const byteSize = (value) => encoder.encode(JSON.stringify(value)).length;
  const isRecordKey = (key) => typeof key === 'string' && KEY_PATTERN.test(key);
  const recordKey = (id) => RECORD_PREFIX + id;
  const titleKey = (id) => TITLE_PREFIX + id;
  const tagsKey = (id) => TAGS_PREFIX + id;
  const idFromKey = (key) => key.slice(RECORD_PREFIX.length);
  const titleFor = (record) => record.title;

  // 标签只做轻量产品保护：最多 10 个、每个 30 字；不改变正文快照。
  function normalizeTags(value) {
    if (!Array.isArray(value)) return [];
    const seen = new Set();
    const tags = [];
    for (const item of value) {
      if (typeof item !== 'string') continue;
      const tag = item.trim().slice(0, 30);
      if (!tag || seen.has(tag)) continue;
      seen.add(tag);
      tags.push(tag);
      if (tags.length >= 10) break;
    }
    return tags;
  }

  // 只接受正文、结构符合 schemaVersion 1 的记录；作者昵称允许为空字符串。
  function validRecord(value, id) {
    return typeof id === 'string' && ID_PATTERN.test(id)
      && !!value && value.schemaVersion === 1 && value.id === id && typeof value.title === 'string'
      && SCOPES.includes(value.scope) && typeof value.savedAt === 'string' && Number.isFinite(Date.parse(value.savedAt))
      && Array.isArray(value.comments) && value.comments.length > 0
      && value.comments.every((item) => item && typeof item.text === 'string'
        && item.author && typeof item.author.nickname === 'string');
  }

  // 将一条记录投影成库列表所需的摘要，避免把整段正文复制进列表。
  function summary(value, title, id, tags) {
    return {
      id,
      title: typeof title === 'string' ? title : value.title,
      scope: value.scope,
      savedAt: value.savedAt,
      count: value.comments.length,
      source: value.source && typeof value.source.url === 'string' ? value.source.url : '',
      tags: normalizeTags(tags),
      commentIds: value.comments.map((item) => String(item.id || '')).filter(Boolean).slice(0, 6),
    };
  }

  // 从存储快照裁剪出一份可用的库视图。读取失败的条目单独计数，不阻断其他记录。
  function inspectLibrary(values) {
    let bytes = 0;
    let count = 0;
    const records = [];
    const broken = [];
    const orphanTitles = [];
    for (const [key, value] of Object.entries(values || {})) {
      if (isRecordKey(key)) {
        count++;
        const id = idFromKey(key);
        const title = values[TITLE_PREFIX + id];
        const tags = values[TAGS_PREFIX + id];
        bytes += byteSize(value ?? null) + byteSize(title ?? null) + byteSize(tags ?? null);
        if (validRecord(value, id)) records.push(summary(value, title, id, tags));
        else broken.push({ id, bytes: byteSize(value ?? null) });
      }
    }
    const orphans = new Set();
    for (const [key, value] of Object.entries(values || {})) {
      let id = null;
      if (key.startsWith(TITLE_PREFIX)) id = key.slice(TITLE_PREFIX.length);
      else if (key.startsWith(TAGS_PREFIX)) id = key.slice(TAGS_PREFIX.length);
      if (!id || values[RECORD_PREFIX + id] || orphans.has(id)) continue;
      orphans.add(id);
      orphanTitles.push({ id, bytes: byteSize(value ?? null) });
    }
    records.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
    return { records, broken, orphanTitles, count, bytes };
  }

  // 合并一份正文、标题和标签。写入前由调用方完成容量检查。
  function recordFrom(value, title, tags) {
    return { ...value, title: typeof title === 'string' ? title : value.title, tags: normalizeTags(tags) };
  }

  const escapeInline = (text) => String(text).replace(/([\\`*_{}\[\]()#+.!|>~-])/g, '\\$1');
  function fenceFor(text) {
    const longest = Math.max(0, ...(String(text).match(/`+/g) || []).map((run) => run.length));
    return '`'.repeat(Math.max(3, longest + 1));
  }

  // Markdown 用于分享：标题和标签做行内转义，正文放进足够长的围栏代码块，
  // 保留原文换行和特殊符号，且不会被解释为标题、链接或 HTML。
  function toMarkdown(records, { redactAuthors = false, hideSource = false } = {}) {
    const blocks = [];
    for (const record of records) {
      const lines = [`# ${escapeInline(record.title)}`, ''];
      lines.push(`- 范围：${SCOPE_LABELS[record.scope] || record.scope}`);
      lines.push(`- 保存时间：${record.savedAt}`);
      const tags = normalizeTags(record.tags);
      if (tags.length) lines.push(`- 标签：${tags.map(escapeInline).join('、')}`);
      if (!hideSource && record.source?.url) {
        lines.push(`- 来源：\`${String(record.source.url).replace(/`/g, '%60')}\``);
      }
      lines.push('');
      for (const comment of record.comments) {
        const name = redactAuthors ? '匿名'
          : comment.author?.nickname || (comment.author?.uid ? `UID ${comment.author.uid}` : '未知作者');
        lines.push(`## ${escapeInline(name)} · ${comment.level === 'root' ? '顶层' : '回复'}`);
        if (comment.publishedAt) lines.push(`*${comment.publishedAt}*`);
        lines.push('');
        const fence = fenceFor(comment.text);
        lines.push(`${fence}text`, comment.text, fence, '');
      }
      lines.push('---', '');
      blocks.push(lines.join('\n'));
    }
    return blocks.join('\n');
  }

  // 导出时按需隐藏作者字段和来源；正文保持纯文本。
  function exportRecords(records, { redactAuthors = false, hideSource = false } = {}) {
    return {
      schemaVersion: 1,
      records: records.map((record) => {
        const next = { ...record };
        if (redactAuthors) {
          next.comments = record.comments.map(({ author, ...item }) => ({ ...item, author: { uid: null, nickname: '' } }));
        }
        if (hideSource) delete next.source;
        return next;
      }),
    };
  }

  return {
    RECORD_PREFIX, TITLE_PREFIX, TAGS_PREFIX, RECORD_LIMIT, RECORD_BYTES, ID_PATTERN, KEY_PATTERN,
    byteSize, isRecordKey, recordKey, titleKey, tagsKey, idFromKey, titleFor,
    validRecord, summary, inspectLibrary, recordFrom, normalizeTags, exportRecords, toMarkdown,
  };
});

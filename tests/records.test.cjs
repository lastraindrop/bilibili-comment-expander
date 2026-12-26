const assert = require('node:assert/strict');
const test = require('node:test');
const RECORDS = require('../extension/records.js');

const id = '123e4567-e89b-12d3-a456-426614174000';
const record = (overrides = {}) => ({
  schemaVersion: 1,
  id,
  title: '测试记录',
  scope: 'floor',
  savedAt: '2026-12-05T00:00:00.000Z',
  source: { type: 'video', url: 'https://www.bilibili.com/video/BVtest' },
  comments: [
    { id: '1', text: '顶层评论', author: { uid: '9007199254740993', nickname: 'UP' }, level: 'root' },
    { id: '2', text: '回复正文', author: { uid: '7', nickname: '同名' }, level: 'reply' },
  ],
  ...overrides,
});

test('record validation accepts the current schema and rejects malformed or mismatched entries', () => {
  assert.equal(RECORDS.validRecord(record(), id), true);
  for (const bad of ['other', `TITLE_${id}`, `TAGS_${id}`, [id]]) {
    assert.equal(RECORDS.validRecord(record({ id: bad }), bad), false);
  }
  assert.equal(RECORDS.validRecord(record({ id: 'other' }), id), false);
  assert.equal(RECORDS.validRecord(record({ schemaVersion: 2 }), id), false);
  assert.equal(RECORDS.validRecord(record({ scope: 'whole' }), id), false);
  assert.equal(RECORDS.validRecord(record({ savedAt: 'not-a-date' }), id), false);
  assert.equal(RECORDS.validRecord(record({ comments: [] }), id), false);
  assert.equal(RECORDS.validRecord(record({ comments: [{ text: 1, author: { nickname: '' } }] }), id), false);
  assert.equal(RECORDS.validRecord(record({ comments: [{ text: 'x' }] }), id), false);
});

test('library inspection separates readable records from broken entries and orphan titles', () => {
  const brokenId = '00000000-0000-0000-0000-000000000001';
  const orphanId = '00000000-0000-0000-0000-000000000002';
  const values = {
    [RECORDS.recordKey(id)]: record(),
    [RECORDS.titleKey(id)]: '改名后',
    [RECORDS.tagsKey(id)]: ['画质', '讨论'],
    [RECORDS.recordKey(brokenId)]: { schemaVersion: 9 },
    [RECORDS.titleKey(orphanId)]: '孤立标题',
    [RECORDS.tagsKey(orphanId)]: ['孤立标签'],
  };
  const library = RECORDS.inspectLibrary(values);
  assert.equal(library.count, 2);
  assert.equal(library.records.length, 1);
  assert.equal(library.records[0].title, '改名后');
  assert.deepEqual(library.records[0].tags, ['画质', '讨论']);
  assert.deepEqual(library.records[0].commentIds, ['1', '2']);
  assert.equal(library.broken.length, 1);
  assert.equal(library.broken[0].id, brokenId);
  assert.equal(library.orphanTitles.length, 1);
  assert.equal(library.orphanTitles[0].id, orphanId);
  assert.ok(library.bytes > 0);
});

test('tags are trimmed, deduplicated, bounded, and restored with a record', () => {
  assert.deepEqual(RECORDS.normalizeTags(['  画质 ', '画质', 7, '讨论', '']), ['画质', '讨论']);
  assert.equal(RECORDS.normalizeTags(Array.from({ length: 12 }, (_, index) => `标签${index}`)).length, 10);
  assert.equal(RECORDS.normalizeTags(['x'.repeat(40)])[0].length, 30);
  const restored = RECORDS.recordFrom(record(), '标题', ['画质']);
  assert.deepEqual(restored.tags, ['画质']);
});

test('markdown keeps comment bodies literal and supports author/source redaction', () => {
  const md = RECORDS.toMarkdown([record({
    title: '标题 # 不是标题',
    comments: [{
      text: '# 不是标题\n<script>alert(1)</script>\n```',
      author: { uid: '7', nickname: '作者' },
      level: 'reply',
    }],
  })]);
  assert.ok(md.includes('````text'), 'fence must be longer than the body backticks');
  assert.ok(md.includes('# 不是标题\n<script>alert(1)</script>\n```'));
  assert.ok(md.includes('标题 \\# 不是标题'));
  const redacted = RECORDS.toMarkdown([record()], { redactAuthors: true, hideSource: true });
  assert.ok(redacted.includes('## 匿名'));
  assert.ok(!redacted.includes('https://www.bilibili.com/video/BVtest'));
});

test('export can redact authors and hide source without changing the saved snapshot', () => {
  const original = record();
  const exported = RECORDS.exportRecords([original], { redactAuthors: true, hideSource: true });
  assert.equal(exported.schemaVersion, 1);
  assert.equal(exported.records[0].comments[0].author.uid, null);
  assert.equal(exported.records[0].comments[0].author.nickname, '');
  assert.equal('source' in exported.records[0], false);
  assert.equal(original.comments[0].author.uid, '9007199254740993');
  assert.equal(original.source.url, 'https://www.bilibili.com/video/BVtest');
  assert.equal(original.comments[0].text, '顶层评论');
});

test('record key helpers only accept the generated UUID shape', () => {
  assert.equal(RECORDS.isRecordKey(`BCE_RECORD_${id}`), true);
  assert.equal(RECORDS.isRecordKey('BCE_RECORD_secret'), false);
  assert.equal(RECORDS.idFromKey(`BCE_RECORD_${id}`), id);
  assert.equal(RECORDS.recordKey(id), `BCE_RECORD_${id}`);
  assert.equal(RECORDS.titleKey(id), `BCE_RECORD_TITLE_${id}`);
  assert.equal(RECORDS.validRecord(record(), `BCE_RECORD_${id}`), false, 'record.id must match the storage id, not the key');
});

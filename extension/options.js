// 扩展设置页：按字段提交修改，避免整份草稿覆盖弹窗或其他页面刚做的选择。
'use strict';

const SCHEMA = BCE_OPTION_SCHEMA;
const { switchRow } = BCE_UI;
const $ = (id) => document.getElementById(id);
const form = $('form');
const fields = form.elements;
const SWITCHES = [
  { key: 'enabled', label: '自动展开楼中楼', hint: '随滚动展开视口附近的楼中楼' },
  { key: 'allPages', label: '加载楼中楼全部页', hint: '实验功能，会发出较多请求' },
  { key: 'autoScroll', label: '进入页面时唤醒评论区', hint: '只在评论区尚未加载时生效' },
];
const OPTION_KEYS = ['preset', 'triggerGap', 'maxInFlight', 'viewportMargin', 'catchUp', 'maxPages', 'pageBudget'];

let base = null; // 最近一次从存储确认的值
let draft = null; // 表单当前表示的值
let edited = new Set(); // 本次实际修改的字段；只提交这些键
let saveVersion = 0;
let editVersion = 0;

function defaults() {
  return { enabled: true, allPages: false, autoScroll: false, options: sanitizeOptions(null) };
}

// 与脚本的 validateOptions 规则相同：版本不符或非法的值回落到默认。
function sanitizeOptions(value) {
  const options = { ...SCHEMA.defaults };
  const saved = value && value.version === options.version ? value : {};
  if (typeof saved.preset === 'string' && (saved.preset === 'custom' || SCHEMA.presets[saved.preset])) {
    options.preset = saved.preset;
  }
  for (const [key, [min, max]] of Object.entries(SCHEMA.ranges)) {
    const number = saved[key];
    if (Number.isFinite(number) && number >= min && number <= max
      && (key === 'viewportMargin' || Number.isInteger(number))) {
      options[key] = number;
    }
  }
  if (typeof saved.catchUp === 'boolean') options.catchUp = saved.catchUp;
  return Object.assign(options, SCHEMA.presets[options.preset]);
}

function presetHint(name) {
  if (name === 'custom') return '在下方「高级」里自行调整间隔和在途上限';
  const preset = SCHEMA.presets[name];
  return `每 ${preset.triggerGap} 毫秒最多派发一次，${preset.maxInFlight} 个在途任务`;
}

const marginLabel = (value) => (value === 0 ? '仅可见楼层' : `上下各 ${value} 倍视口高度`);
const dirty = () => edited.size > 0;

function setStatus(message, kind) {
  const status = $('status');
  status.textContent = message;
  status.className = `save-status ${kind || ''}`;
}

function markDirty(field) {
  editVersion++;
  if (field) edited.add(field);
  setStatus(dirty() ? `有 ${edited.size} 项未保存的修改` : '');
}

function setSwitch(key, value) {
  draft[key] = value;
  markDirty(key);
  fill();
}

function fill() {
  const switches = $('switches');
  switches.replaceChildren();
  for (const item of SWITCHES) {
    switches.append(switchRow({
      label: item.label, hint: item.hint, checked: draft[item.key],
      onToggle: () => setSwitch(item.key, !draft[item.key]),
    }));
  }
  const options = draft.options;
  fields.preset.value = options.preset;
  $('preset-hint').textContent = presetHint(options.preset);
  fields.viewportMargin.value = options.viewportMargin;
  $('viewportMargin-out').textContent = marginLabel(options.viewportMargin);
  fields.catchUp.checked = options.catchUp;
  const custom = options.preset === 'custom';
  for (const key of ['triggerGap', 'maxInFlight']) {
    fields[key].value = options[key];
    fields[key].disabled = !custom;
    fields[key].closest('.row').classList.toggle('is-locked', !custom);
  }
  for (const key of ['maxPages', 'pageBudget']) fields[key].value = options[key];
}

async function load() {
  const response = await chrome.runtime.sendMessage({ type: 'BCE_GET_SETTINGS' });
  if (!response?.ok) throw new Error(response?.error || '读取设置失败');
  const data = response.payload || {};
  base = {
    enabled: typeof data.BCE_ENABLED === 'boolean' ? data.BCE_ENABLED : true,
    allPages: typeof data.BCE_ALL_PAGES === 'boolean' ? data.BCE_ALL_PAGES : false,
    autoScroll: typeof data.BCE_AUTOSCROLL === 'boolean' ? data.BCE_AUTOSCROLL : false,
    options: sanitizeOptions(data.BCE_OPTIONS),
  };
  draft = { ...base, options: { ...base.options } };
  edited = new Set();
  fill();
  setStatus('');
}

// 外部修改只合并未被编辑的字段；已编辑字段保留用户的草稿，交由提交时的当前值判断冲突。
function mergeExternal(data) {
  if (!base) return;
  const next = {
    enabled: typeof data.BCE_ENABLED === 'boolean' ? data.BCE_ENABLED : base.enabled,
    allPages: typeof data.BCE_ALL_PAGES === 'boolean' ? data.BCE_ALL_PAGES : base.allPages,
    autoScroll: typeof data.BCE_AUTOSCROLL === 'boolean' ? data.BCE_AUTOSCROLL : base.autoScroll,
    options: sanitizeOptions(data.BCE_OPTIONS),
  };
  for (const key of ['enabled', 'allPages', 'autoScroll']) {
    base[key] = next[key];
    if (!edited.has(key)) draft[key] = next[key];
  }
  for (const key of OPTION_KEYS) {
    base.options[key] = next.options[key];
    if (!edited.has(`options.${key}`)) draft.options[key] = next.options[key];
  }
  fill();
}

function fieldRead() {
  const options = {
    ...draft.options,
    version: SCHEMA.defaults.version,
    preset: fields.preset.value,
    catchUp: fields.catchUp.checked,
    viewportMargin: fields.viewportMargin.valueAsNumber,
  };
  for (const key of SCHEMA.integers) options[key] = fields[key].valueAsNumber;
  Object.assign(options, SCHEMA.presets[options.preset]);
  return {
    enabled: draft.enabled,
    allPages: draft.allPages,
    autoScroll: draft.autoScroll,
    options,
  };
}

function diffPatch(next) {
  const patch = {};
  for (const key of ['enabled', 'allPages', 'autoScroll']) {
    if (edited.has(key) && next[key] !== base[key]) {
      patch[key === 'enabled' ? 'BCE_ENABLED' : key === 'allPages' ? 'BCE_ALL_PAGES' : 'BCE_AUTOSCROLL'] = next[key];
    }
  }
  const options = {};
  let optionsChanged = false;
  for (const key of OPTION_KEYS) {
    if (!edited.has(`options.${key}`)) continue;
    if (JSON.stringify(next.options[key]) === JSON.stringify(base.options[key])) continue;
    options[key] = next.options[key];
    optionsChanged = true;
  }
  if (optionsChanged) {
    options.version = SCHEMA.defaults.version;
    patch.BCE_OPTIONS = options;
  }
  return patch;
}

form.addEventListener('input', (event) => {
  const name = event.target?.name;
  if (!name) return;
  if (name === 'preset') {
    draft.options.preset = fields.preset.value;
    // 预设的值立即反映在表单上，避免显示上一个预设的旧间隔。
    Object.assign(draft.options, SCHEMA.presets[draft.options.preset] || {});
    edited.add('options.preset');
    fill();
    markDirty();
    return;
  }
  if (name === 'catchUp') {
    draft.options.catchUp = fields.catchUp.checked;
    edited.add('options.catchUp');
  } else if (name === 'viewportMargin') {
    draft.options.viewportMargin = fields.viewportMargin.valueAsNumber;
    $('viewportMargin-out').textContent = marginLabel(fields.viewportMargin.valueAsNumber);
    edited.add('options.viewportMargin');
  } else if (SCHEMA.integers.includes(name) && Number.isFinite(fields[name].valueAsNumber)) {
    draft.options[name] = fields[name].valueAsNumber;
    edited.add(`options.${name}`);
  }
  markDirty();
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!form.reportValidity()) return;
  const next = fieldRead();
  const patch = diffPatch(next);
  if (!Object.keys(patch).length) {
    setStatus('没有需要保存的修改。');
    return;
  }
  const version = ++saveVersion;
  const submittedEditVersion = editVersion;
  try {
    const response = await chrome.runtime.sendMessage({ type: 'BCE_PATCH_SETTINGS', patch });
    if (!response?.ok) throw new Error(response?.error || '保存失败');
    if (version !== saveVersion) return;
    if (editVersion !== submittedEditVersion) {
      setStatus('已保存提交的修改；后续编辑尚未保存。', 'ok');
      return;
    }
    await load();
    setStatus('已保存，已打开的 B 站页面会立即应用', 'ok');
  } catch (e) {
    if (version === saveVersion) setStatus(`保存失败：${e.message}`, 'error');
  }
});

$('reset').addEventListener('click', () => {
  editVersion++;
  draft = defaults();
  for (const key of ['enabled', 'allPages', 'autoScroll']) edited.add(key);
  for (const key of OPTION_KEYS) edited.add(`options.${key}`);
  fill();
  setStatus('已填入默认值，保存后生效');
});

const SETTING_KEYS = ['BCE_ENABLED', 'BCE_ALL_PAGES', 'BCE_AUTOSCROLL', 'BCE_OPTIONS'];
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !Object.keys(changes).some((key) => SETTING_KEYS.includes(key))) return;
  if (!base) return;
  if (!dirty()) {
    void load().catch((e) => setStatus(`读取设置失败：${e.message}`, 'error'));
    return;
  }
  // 只合并外部的新值；已编辑字段的草稿不被覆盖。
  const data = {};
  for (const [key, { newValue }] of Object.entries(changes)) data[key] = newValue;
  const merged = {
    BCE_ENABLED: changes.BCE_ENABLED ? changes.BCE_ENABLED.newValue : base.enabled,
    BCE_ALL_PAGES: changes.BCE_ALL_PAGES ? changes.BCE_ALL_PAGES.newValue : base.allPages,
    BCE_AUTOSCROLL: changes.BCE_AUTOSCROLL ? changes.BCE_AUTOSCROLL.newValue : base.autoScroll,
    BCE_OPTIONS: changes.BCE_OPTIONS ? changes.BCE_OPTIONS.newValue : base.options,
  };
  mergeExternal(merged);
  setStatus('有其他页面更新了设置；未编辑的字段已同步。', 'ok');
});

(function setup() {
  $('version').textContent = `v${chrome.runtime.getManifest().version}`;
  for (const [key, [min, max]] of Object.entries(SCHEMA.ranges)) {
    fields[key].min = String(min);
    fields[key].max = String(max);
  }
  // 步长保持 1：脚本接受范围内的任意整数，已保存的值不应在这里被判为无效
  fields.viewportMargin.step = '0.25';
  load().catch((e) => setStatus(`读取设置失败：${e.message}`, 'error'));
})();

// 扩展设置页：读写扩展存储中的四个设置键。保存后，已打开的 B 站页面会通过存储变更即时应用。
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

let draft = null; // 表单当前表示的值
let dirty = false; // 有未保存的修改时不被其他页面的变更覆盖

// 与脚本的 validateOptions 规则相同：版本不符或非法的值回落到默认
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

function defaults() {
  return { enabled: true, allPages: false, autoScroll: false, options: sanitizeOptions(null) };
}

function presetHint(name) {
  if (name === 'custom') return '在下方「高级」里自行调整间隔和在途上限';
  const preset = SCHEMA.presets[name];
  return `每 ${preset.triggerGap} 毫秒最多派发一次，${preset.maxInFlight} 个在途任务`;
}

const marginLabel = (value) => (value === 0 ? '仅可见楼层' : `上下各 ${value} 倍视口高度`);

function setStatus(message, kind) {
  const status = $('status');
  status.textContent = message;
  status.className = `save-status ${kind || ''}`;
}

function markDirty() {
  dirty = true;
  setStatus('有未保存的修改');
}

function fill() {
  const switches = $('switches');
  switches.replaceChildren();
  for (const item of SWITCHES) {
    switches.append(switchRow({
      label: item.label, hint: item.hint, checked: draft[item.key],
      onToggle: () => {
        draft[item.key] = !draft[item.key];
        markDirty();
        fill();
      },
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
  const data = await chrome.storage.local.get(Object.values(SCHEMA.keys));
  const flag = (key, fallback) => (typeof data[SCHEMA.keys[key]] === 'boolean' ? data[SCHEMA.keys[key]] : fallback);
  draft = {
    enabled: flag('enabled', true),
    allPages: flag('allPages', false),
    autoScroll: flag('autoScroll', false),
    options: sanitizeOptions(data[SCHEMA.keys.options]),
  };
  dirty = false;
  fill();
}

form.addEventListener('input', () => {
  const preset = fields.preset.value;
  if (draft.options.preset !== preset) {
    draft.options.preset = preset;
    fill(); // 切换预设会更新间隔、在途上限和高级区的可用状态
  } else {
    draft.options.viewportMargin = fields.viewportMargin.valueAsNumber;
    $('viewportMargin-out').textContent = marginLabel(fields.viewportMargin.valueAsNumber);
    draft.options.catchUp = fields.catchUp.checked;
    // 重绘表单前先记下已经输入的数字，避免被旧值覆盖
    for (const key of SCHEMA.integers) {
      if (Number.isFinite(fields[key].valueAsNumber)) draft.options[key] = fields[key].valueAsNumber;
    }
  }
  markDirty();
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!form.reportValidity()) return;
  const options = {
    ...draft.options,
    version: SCHEMA.defaults.version,
    preset: fields.preset.value,
    catchUp: fields.catchUp.checked,
    viewportMargin: fields.viewportMargin.valueAsNumber,
  };
  for (const key of SCHEMA.integers) options[key] = fields[key].valueAsNumber;
  Object.assign(options, SCHEMA.presets[options.preset]);
  const value = {
    [SCHEMA.keys.enabled]: draft.enabled,
    [SCHEMA.keys.allPages]: draft.allPages,
    [SCHEMA.keys.autoScroll]: draft.autoScroll,
    [SCHEMA.keys.options]: options,
  };
  try {
    await chrome.storage.local.set(value);
    draft.options = sanitizeOptions(options);
    dirty = false;
    fill();
    setStatus('已保存，已打开的 B 站页面会立即应用', 'ok');
  } catch (e) {
    setStatus(`保存失败：${e.message}`, 'error');
  }
});

$('reset').addEventListener('click', () => {
  draft = defaults();
  markDirty();
  fill();
  setStatus('已填入默认值，保存后生效');
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || dirty || !Object.keys(changes).some((key) => key.startsWith('BCE_'))) return;
  void load();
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

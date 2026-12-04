// 弹窗和选项页共用的小部件。键名和文案与 bilibili-comment-expander.user.js 无关的部分只服务于扩展界面。
(() => {
  'use strict';

  const ICONS = {
    search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>',
    'arrow-down': '<path d="M12 4.5v15M5.5 13l6.5 6.5 6.5-6.5"/>',
    layers: '<path d="M12 3.5l8.5 4.5-8.5 4.5L3.5 8z"/><path d="M3.5 12.5L12 17l8.5-4.5M3.5 16.5L12 21l8.5-4.5"/>',
    sliders: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
    refresh: '<path d="M20 12a8 8 0 1 1-2.4-5.7M20 4.5v4.8h-4.8"/>',
    retry: '<path d="M4 12a8 8 0 1 0 2.4-5.7M4 4.5v4.8h4.8"/>',
    pulse: '<path d="M3 12h4l2.5-6.5 4.5 13 2.5-6.5H21"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>',
    bug: '<path d="M12 8a4 4 0 0 1 4 4v3a4 4 0 0 1-8 0v-3a4 4 0 0 1 4-4zM9 9a3 3 0 0 1 6 0M4 13h4M16 13h4M5 19.5L8 17M19 19.5L16 17M5 7l3 2.2M19 7l-3 2.2"/>',
  };

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text != null) element.textContent = text;
    return element;
  }

  function icon(name) {
    const wrapper = node('span', 'icon');
    wrapper.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ICONS.pulse}</svg>`;
    return wrapper;
  }

  // 一行开关：标题 +（可选）说明 + 右侧拨杆。整行可点，拨杆本身带 role="switch"。
  // compact 为真时不显示说明，只放进 title 作为悬停提示
  function switchRow({ label, hint, checked, onToggle, compact = false }) {
    const row = node('div', 'switch');
    const text = node('div', 'switch-text');
    text.append(node('span', 'switch-label', label));
    if (hint && !compact) text.append(node('span', 'switch-hint', hint));
    if (hint && compact) row.title = hint;
    const toggle = node('button', 'toggle');
    toggle.type = 'button';
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-checked', String(checked));
    toggle.setAttribute('aria-label', label);
    toggle.addEventListener('click', (event) => {
      event.stopPropagation();
      onToggle();
    });
    row.addEventListener('click', onToggle);
    row.append(text, toggle);
    return row;
  }

  // 去掉 ✅/❌ 和开头的表情，得到脚本菜单命令的稳定标题
  function normalizeTitle(title) {
    return String(title).replace(/^(?:✅|❌)\s*/u, '').replace(/^[\p{Extended_Pictographic}\uFE0F]+\s*/u, '');
  }

  globalThis.BCE_UI = { node, icon, switchRow, normalizeTitle };
})();

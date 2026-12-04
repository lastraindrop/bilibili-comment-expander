// 选项页使用的取值范围、默认值和预设。
// 必须与 bilibili-comment-expander.user.js 的 OPTION_RANGES / DEFAULT_OPTIONS / PRESETS 一致，
// tests/extension.test.cjs 会核对；页面加载时脚本还会按自己的规则再校验一次。
globalThis.BCE_OPTION_SCHEMA = {
  keys: { enabled: 'BCE_ENABLED', allPages: 'BCE_ALL_PAGES', autoScroll: 'BCE_AUTOSCROLL', options: 'BCE_OPTIONS' },
  ranges: { triggerGap: [300, 2000], maxInFlight: [1, 2], viewportMargin: [0, 2], maxPages: [1, 10], pageBudget: [1, 300] },
  integers: ['triggerGap', 'maxInFlight', 'maxPages', 'pageBudget'],
  defaults: { version: 1, preset: 'balanced', triggerGap: 500, maxInFlight: 1, viewportMargin: 1, catchUp: true, maxPages: 10, pageBudget: 120 },
  presets: { balanced: { triggerGap: 500, maxInFlight: 1 }, economy: { triggerGap: 1000, maxInFlight: 1 } },
  presetLabels: { balanced: '平衡', economy: '省请求', custom: '自定义' },
};

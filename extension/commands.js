// 弹窗如何展示脚本登记的菜单命令。
//
// actions 的键是脚本菜单标题去掉状态标记（✅/❌）和开头表情后的文字，必须与
// bilibili-comment-expander.user.js 的 registerMenus() 保持一致；tests/extension.test.cjs 会核对。
// 没有在这里登记的命令（脚本将来新增的）仍会按原始标题显示在操作区里。
globalThis.BCE_COMMANDS = {
  // 持久化开关：弹窗直接写扩展存储，页面通过存储变更即时应用
  stored: [
    { key: 'BCE_ENABLED', fallback: true, menuTitle: '自动展开楼中楼', label: '自动展开楼中楼', hint: '随滚动展开视口附近的楼中楼' },
    { key: 'BCE_ALL_PAGES', fallback: false, menuTitle: '加载楼中楼全部页（实验，请求较多）', label: '加载楼中楼全部页', hint: '实验功能，会发出较多请求' },
    { key: 'BCE_AUTOSCROLL', fallback: false, menuTitle: '进入页面时唤醒未加载评论区', label: '进入页面时唤醒评论区', hint: '只在评论区尚未加载时生效' },
  ],
  // 只影响当前页面的开关：走页面的菜单命令，第二个标题表示「已暂停」
  pauseTitles: ['切换本页暂停状态', '继续本页自动处理'],
  page: { label: '本页暂停自动处理', hint: '只影响当前页面，不改变上面的开关' },
  // group 为 "tools" 的命令显示为主入口，其余按此顺序排成操作按钮。
  // closes：命令会在页面里打开面板，执行后关闭弹窗
  actions: {
    '评论工具：搜索与本地记录': { group: 'tools', label: '搜索与本地记录', hint: '搜索已读评论、查找作者发言、保存评论快照', icon: 'search', closes: true },
    '跳到当前评论区': { label: '跳到评论区', icon: 'arrow-down', closes: true },
    '加载视口中央附近一楼的后续页': { label: '加载一楼后续页', icon: 'layers' },
    '展开设置': { label: '展开设置', icon: 'sliders', opensOptions: true },
    '本页立即检查一次': { label: '立即检查', icon: 'refresh' },
    '重试本页失败的楼层': { label: '重试失败楼层', icon: 'retry' },
    '诊断评论区结构': { label: '诊断结构', icon: 'pulse' },
    '复制诊断报告': { label: '复制诊断报告', icon: 'copy', closes: true },
    '切换调试日志': { label: '调试日志', icon: 'bug', active: (title) => title.startsWith('🐞 ') },
  },
};

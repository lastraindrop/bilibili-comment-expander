# B站评论一键展开 (Bilibili Comment Expander)

一个轻量的 Tampermonkey 油猴脚本，自动展开 B 站视频/番剧/动态页面的楼中楼回复。随滚动就近展开、限速防风控、失败自动重试。

> 仓库：[lastraindrop/bilibili-comment-expander](https://github.com/lastraindrop/bilibili-comment-expander) · [问题反馈](https://github.com/lastraindrop/bilibili-comment-expander/issues) · [更新日志](CHANGELOG.md) · [验证记录](docs/verification.md)

## 功能

- **自动展开楼中楼回复** — 自动点击「共 N 条回复，点击查看」，加载回复内容
- **就近展开 + 补展开** — 视口上下约两屏的楼层优先展开；快速滚动时被限速队列落下的楼层会在空闲时以较慢节奏补齐。用拖动滚动条/End 键直接跳过的楼层不展开，滚到附近再展开
- **限速防风控** — 两次展开间隔 ≥300ms、并发 ≤2，峰值约 3~4 个请求/秒
- **失败自动重试** — 首包失败按 2s / 6s 退避重试，最多 3 次；最终失败会把楼层还原成干净的「点击查看」，而不是停在「分页器 + 预览」的半残状态
- **未登录处理** — B 站限制未登录用户展开楼中楼，脚本会识别并跳过，不会误标记为已完成
- **加载楼中楼全部页（实验，默认关）** — 逐页加载并合并，按 rpid 去重；任一页失败即停止、保留原生分页器并从断点续传；每楼最多前 10 页
- **站内跳转支持** — 切视频/分P/番剧时自动重新检测；站点自身改写 URL（如追加 `?vd_source=`）不会被误判为切页，不会强制滚动、不会重复请求
- **自动滚动到评论区（默认关）** — 开启后只在进入页面后的短时间内、评论区尚未加载时尝试，加载后不再打扰
- **诊断报告** — 菜单「📋 复制诊断报告」一键把版本、URL、楼层统计、失败/重试计数、内部错误、GM 接口探测复制为 JSON，便于反馈问题

## 安装

### 前置条件

1. 安装 [Tampermonkey](https://www.tampermonkey.net/) 浏览器扩展（支持 Chrome / Edge / Firefox）

### 安装脚本

**方式一：从 GitHub 安装（推荐）**

1. 安装 Tampermonkey 后，打开 [脚本地址](https://raw.githubusercontent.com/lastraindrop/bilibili-comment-expander/main/bilibili-comment-expander.user.js)
2. Tampermonkey 会弹出安装页面，点击「安装」

**方式二：手动安装**

1. 打开 Tampermonkey 扩展菜单 →「添加新脚本」
2. 将 `bilibili-comment-expander.user.js` 的内容完全粘贴进去
3. 按 `Ctrl+S` 保存

> 如果之前安装过 1.x 版本：直接用新内容覆盖保存即可（版本号 2.0.0），菜单会新增「📋 复制诊断报告」等项。

> 后续也将提交到 Greasy Fork。

## 使用

安装后，打开任意 B 站视频页面（如 `https://www.bilibili.com/video/BVxxxxxxxxxx`），向下滚动到评论区：

1. 视口附近的楼层会自动展开楼中楼
2. 继续往下滚动，新出现的楼层同样会自动展开
3. 站内跳转到新视频、切换分P、切换「最热/最新」排序时，评论元素重建后会自动重新展开

点击 Tampermonkey 图标可看到脚本菜单：

| 菜单项 | 说明 |
|-------|------|
| ✅/❌ 自动展开楼中楼 | 总开关，设置持久化 |
| ✅/❌ 加载楼中楼全部页（实验，请求较多） | 开启后逐页拉取并合并全部楼中楼；默认关闭 |
| ✅/❌ 打开页面时滚动到评论区 | 是否自动把评论区滚入视口，默认关闭 |
| 🔄 本页立即检查一次 | 手动触发一次扫描 |
| 🔁 重试本页失败的楼层 | 重置失败状态并重试 |
| 🔎 诊断评论区结构 | 在控制台打印评论区宿主、楼层、状态等 |
| 📋 复制诊断报告 | 复制结构化诊断 JSON（反馈问题时提供） |
| 🐞 切换调试日志 | 输出详细 console 日志 |

## 技术细节

B 站的评论区基于 **Lit** 框架，大量使用 Shadow DOM（嵌套 4-5 层）。以下 DOM 路径与组件接口均已对照线上评论组件源码（`bili-comments.<hash>.js`）与真实页面实测：

```text
bili-comments [lazy-load]
  #shadow-root
    #header > bili-comments-header-renderer
    #contents
      #new
      #feed > bili-comment-thread-renderer          ← 每条顶层评论（按 rpid 作 key）
        #shadow-root
          bili-comment-renderer#comment
          #replies > bili-comment-replies-renderer  ← 楼中楼容器
            #shadow-root
              #expander                             ← 已加载的预览回复
              #expander-footer > #view-more         ← 「共N条回复，点击查看」
                > bili-text-button > button
              #pagination                           ← 展开后的原生分页器
      #reply-commentbox > bili-comment-box
    #end
```

脚本策略：

1. **定向查询** — 严格按 `bili-comments → thread → replies-renderer → #view-more` 层级查询，不遍历整棵 DOM；40 个楼层的一次扫描在 0.05ms 量级
2. **以「按钮真实存在」为判据** — 「点击查看」是否显示只取决于回复数是否大于预览数，与 `pageSize` 无关；脚本直接检查 `#view-more bili-text-button` 是否存在
3. **组件方法直调** — 调用 `handleViewMore()` 触发首包；失败后若按钮已换成分页器，用 `getList()` 重取当前页；兜底才点击真实按钮
4. **以「列表变长」判定成功** — 不依赖按钮消失等 UI 状态；配合 `showSpinner` 与超时，失败按退避重试
5. **限速与补展开** — 两档节奏：范围内 300ms/个、已滚过的补展开 600ms/个；并发上限 2。用 `seen` 记录真正进入过预展开范围的楼层，跳过（End/滚动条直接跳）的楼层不触发
6. **状态以元素为 key** — `WeakMap`，切页/切排序时元素重建、状态自然失效，无需手动重置；URL 比较剔除 `vd_source`/`spm_id_from` 等追踪参数
7. **不触碰「展开」** — 新版评论区普通长评不截断，`#expand` 只出现在专栏/动态类评论上（点击会打开专栏阅读器或评论详情弹窗），脚本不点击任何「展开」元素
8. **语言前缀 URL** — 部分会话会被 B 站重定向到 `/zh-Hans/video/...`（番剧等同理），`@match` 同时覆盖带前缀和不带前缀的路径

排查：若脚本不生效，点击菜单「🔎 诊断评论区结构」或「📋 复制诊断报告」，把输出反馈到 issue。

## 兼容性

| 页面类型 | 支持情况 |
|---------|---------|
| 视频播放页 `/video/BV*` | ✅（已实测，含 `/zh-Hans/` 等语言前缀） |
| 番剧播放页 `/bangumi/play/*` | ✅（已实测，含语言前缀） |
| 列表播放页 `/medialist/play/*` | ✅（同一评论组件，未单独实测；含语言前缀） |
| 动态/专栏 `/opus/*` | ✅（已实测，含语言前缀） |
| 动态详情页 `t.bilibili.com` | ✅（已实测） |
| 空间页 `space.bilibili.com` | ⚠️ 依赖动态弹层，未完整实测 |

> 若 B 站改版导致选择器失效，请开启菜单中的「调试日志」并把 console 输出反馈到 issue。

## 已知限制

- **未登录**：B 站在评论组件内部直接拦截展开请求，脚本识别后跳过（不会误标记完成）
- **「加载楼中楼全部页」为实验功能**：请求量大（每楼最多前 10 页、逐页串行），可能触发风控；风控时会保留分页器并稍后从断点重试，不会静默缺页
- **快速滚动**：补展开按 600ms/个的节奏进行，极长的评论区快速滚到底后，剩余楼层需要几秒到几十秒在后台补齐
- 展开楼中楼会产生 API 请求，请自行斟酌开启「全部页」

## 项目结构

```text
bilibili-comment-expander.user.js   脚本本体（单文件，无构建步骤）
README.md                           使用说明
CHANGELOG.md                        更新日志
docs/verification.md                验证记录（方法、数据、未覆盖项）
LICENSE                             MIT
```

## 开发与验证

- 版本与变更：[CHANGELOG.md](CHANGELOG.md)
- 验证方法与数据：[docs/verification.md](docs/verification.md)
- 修改脚本后在 Tampermonkey 中覆盖保存即可；反馈问题时请附上菜单「📋 复制诊断报告」的输出（不含个人信息）

## 许可证

MIT

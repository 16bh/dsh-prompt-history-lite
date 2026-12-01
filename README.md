# dsh-prompt-history-lite

DeepSeek Harness 输入框的**轻量**提示词小工具：历史召回、提示词增强、常用模板，三件事，只此而已。

社区插件 [dsh-prompt-history](https://github.com/Xiaofei-fei/dsh-prompt-history) 功能很全，但在输入框里常驻的东西太多，打字时会卡。这个插件把其中真正高频的三件事单独拎出来重写，其余全部砍掉：**没有剪贴板历史、没有自动补全、没有幽灵文本、没有反馈面板**。

## 功能

### 1. 空输入时按 ↑ 召回上一条消息

输入框为空时按 ↑，依次取回你在这个会话里发过的提示词，最新在前；↑ 继续往前翻，↓ 往回退，退到最新一条之后恢复你原本的草稿（和 shell 历史一个语义）。

- 只在草稿为空、焦点在输入框里时才抢键，不会干扰多行编辑、选区和输入法
- 翻到一半按 `Esc` 直接退出浏览并清空草稿，不用一路按 ↓ 退回去
- 历史在第一次按 ↑ 时向宿主拉一次，本次浏览期间复用；草稿被改动或发送后自动失效
- 只取真人发送的消息，注入的 AGENTS.md 之类的上下文不算

### 2. 提示词增强（✨）

把当前草稿改写成结构化提示词，用**当前会话正在用的模型**，不额外走一份全局默认配置：

```
## 角色与目标
## 上下文与约束
## 可执行步骤
## 输出格式
## 验收标准
```

草稿里没说清楚的地方会写成 `<未提供：…>` 占位，而不是替你编。改写完成后可以一键撤销回原文。

### 3. 提示词模板（📋）

打开常用提示词面板，内置 5 条起步模板：

| 模板 | 用途 |
| --- | --- |
| 代码审查 | 按严重程度列出问题与改法 |
| 解释代码 | 一句话说清作用再讲关键步骤 |
| 写测试 | 覆盖正常、边界、异常路径 |
| 找边界情况 | 列出所有可能出错的输入与状态 |
| 重构建议 | 按收益排序，带改后片段 |

点一行就把正文按**光标位置**写进草稿——不会发送，也不会覆盖你已经写的内容。

模板可以自己维护：右上角「＋ 新增」加一条，行尾「编辑」改标题/说明/正文，「删除」删掉（误删有撤销）。改完存在浏览器 localStorage 里，刷新和重启都在；把 5 条起步模板全删了也不会自己长回来，空面板会提示你新增。

### 设置

设置 → 提示词历史 Lite，两个开关，都默认打开：

- ✨ 提示词增强
- 📋 提示词模板

关掉对应开关，动作行里就不会再出现那个按钮。选择存在浏览器 localStorage 里，按浏览器存储域隔离。

## 安装

```bash
dsh plugin --profile <你的 profile> add github:16bh/dsh-prompt-history-lite
```

本地开发时用 link 装：

```bash
git clone https://github.com/16bh/dsh-prompt-history-lite.git
dsh plugin --profile <你的 profile> add link:$PWD/dsh-prompt-history-lite
```

装完需要重启 DSH：宿主半区（两条 HTTP 路由）只在启动时加载。

## 实现说明

- **纯 JavaScript，没有构建步骤**：`index.js` 是宿主侧（注册 `/prompt-history-lite/api/history` 和 `/prompt-history-lite/api/enhance` 两条路由），`client.js` 是浏览器侧（`window.__ModuleLoader__` 注册两个槽位）。
- **只有一个常驻监听**：客户端在 `document` 上挂 1 个捕获阶段的 `keydown`（组件卸载即移除），没有 MutationObserver、没有轮询、没有 `selectionchange`/`scroll`/`resize` 订阅。模板面板打开时才临时挂两个监听，关闭即摘。
- **历史按需计算**：宿主在收到请求时才从 `session.snapshotEvents()` 倒着扫一遍，不缓存事件、不订阅会话事件。
- **模型路由跟着会话走**：优先 `sessionController.resolveAgent(sessionId)` 拿会话当前模型，拿不到才退回最近一次请求头里的 provider/model。
- **浮层不用 portal**：加载器只提供 `react`，所以模板面板和 toast 用原生 DOM 挂到 `document.body`。
- **模板只存一份**：模板库是 localStorage 里的一条数组（`dsh-prompt-history-lite.templates`），不存在 key 才用内置 5 条起步模板；增删改都是整表覆写，没有定时同步、没有服务端。

## 开发

```bash
node --check index.js
node --check client.js
node --test test/host.test.mjs
```

`test/host.test.mjs` 用假的 ctx / req / res 直接打两个端点，覆盖历史过滤与排序、错误码、模型路由回退和增强结果清洗，不依赖正在运行的 DSH。

## 许可

MIT

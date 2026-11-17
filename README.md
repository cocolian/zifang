# 子房 Zifang

一个以 ChatGPT 桌面客户端的交互为参考、使用原创界面的中文个人办公 Agent。当前是 **0.1.0 工程原型**，不是完整复刻。聊天和任务有各自的会话列表和权限边界。

- **聊天**：连接自选 OpenAI-compatible Chat Completions API，支持流式回复、停止和本机历史。聊天请求不带工具定义，不读取任务目录。模型密钥只保留在当前进程内存中，重启后重新输入，不写入会话文件。
- **任务**：采用 OpenCode V2 进程内 SDK（2.3.0），含任务目录、进度、审批和中止的界面。已用官方 OpenCode v2.3.0 在合成空目录验证基础认证、会话创建、权限规则回显、事件流连接和空闲中止。**真实文件任务仍默认禁用**，因为模型工具执行、用户目录内外隔离及任务全流程还未完成验收，不应拿真实办公材料绕过门禁。
- **文稿**：Word 导出模块保留中文标题、段落和简单项目符号，不生成宏、远程引用或执行字段。保存由用户选择目的地且不允许覆盖同名文件。当前并没有验证从真实任务到成品导出的端到端链路。
- **屏幕**：只在任务运行、等待审批和停止处理中使用 Electron 的临时显示器防休眠锁；最后一项任务退出或应用关闭时释放。不改系统电源设置，也不强制关闭屏幕。这个实现尚需 Mac 实机验证。

## 运行

需要 Node.js、npm 和当前用户的桌面环境。

```sh
npm ci
npm run check
npm test
npm start
```

设置里填写经过授权的模型地址（例如本机网关的 `http://127.0.0.1:PORT/v1`）和模型名称。非本机连接要求 HTTPS。聊天正文会传给所配置的模型服务；不要误把「本机保留历史」理解为「模型完全离线」。常规模式不要求安装 OpenCode 才能打开。OpenCode SDK 在 Electron 主进程内使用内存路由，不启动独立 OpenCode 进程，不监听本机 HTTP 端口。

只看界面可运行 `npm run preview` 并访问 `http://127.0.0.1:4173`；浏览器预览不会接通模型、执行任务或访问本地文件。

## 计划与验收

下一步用合成资料验收真实 OpenCode 执行链路，确认私有工作区、运行策略、模型数据目的地和审批后可编辑 Word 交付，再开启正式任务模式。对照 Claude Cowork 的评测口径见 [办公任务验收](docs/acceptance.md)。不以界面相似、模型连通或样例文档作为「已经超越 Claude」的依据。

## 本轮验收状态

| 长期标准 | 本轮证据与剩余工作 |
| --- | --- |
| 聊天／任务强隔离 | 无工具聊天单测、聊天不可设置任务目录、任务门禁通过；真实工具与 OS 隔离尚未验收 |
| 中文 Office 输出带来源 | DOCX 安全编码单测通过；来源追溯、真实办公输出和排版未验收 |
| 打断或重启不重复写入 | 重启标记中断且不自动重放的单测通过；真实工具写入去重未实现 |
| 私有模型路由和用量统计 | 可配置模型端点、密钥仅内存、读取响应 usage；真实私有模型与用量统计界面未验收 |

Mac 本地安装、10 项测试、桌面切换和临时常亮释放证据见 [Mac 验证记录](docs/mac-verification.md)。没有 TypeScript typecheck、打包 build 或已签名安装包。

## 连接 DeepSeek 官方聊天

启动 `npm start` → 左下角「模型与设置」→ 选择「DeepSeek 官方 · Flash（非思考）」→ 在 API Key 输入框粘贴自己的密钥 → 保存 → 切换「聊天」并发送消息。

预设固定为 `https://api.deepseek.com`、`deepseek-flash`，使用流式 Chat Completions，`thinking.type=disabled`，不声明工具。仍可选择「自定义兼容服务」。聊天正文及历史会发送到所选端点。密钥只在本次应用进程内存中，重启需重新输入；更换预设或服务地址会清除旧密钥，认证请求不跟随重定向。不要在聊天输入框、源码或 Git 中粘贴密钥。

本轮仅使用假密钥、注入提供者及本地假服务验证，不代表已使用用户真实 DeepSeek 账户完成连通测试。任务文件门禁保持关闭。

官方契约参考：[Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/)。


## 进程内 OpenCode 与 Harness

官方源码已单独检出到 `/Users/shamphone/projects/opencode`：`anomalyco/opencode` tag `v2.3.0`，commit `a6b15d33daf6ab7d35569f6d711fdb630b9f04e7`，MIT。子房只锁定 npm SDK 依赖，不提交外部源码或缓存。

当前路径是「UI → Runtime 状态管理 → Harness → 模型提供者／任务权限闸门」。聊天系统提示、角色历史白名单、无工具策略、流式与取消、内存密钥及供应商隔离均由 `src/harness.cjs` 执行，聊天代码不再直接调用 DeepSeek。聊天模型传输目前由 Harness 调用兼容 API；并未宣称聊天通过 OpenCode 的模型循环。任务一律由 Harness 拒绝，不能用构造参数开启。

应用启动时，Harness 持有 `EmbeddedEngine`，通过官方 `OpenCode.create` 加载真实内存宿主，创建一个真实但不执行提示的会话。宿主使用内存数据库、独立临时根目录、禁止配置／指令发现、禁止外部网络、deny-all 权限，关闭应用时释放。这个启动验证不代表已经完成工具执行、模型回合、持久任务恢复或办公文件隔离。

重复验证：`npm ci`、`npm run check`、`npm test`、`npm run probe:embedded`。Electron 实际 Node 的探针：`ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/Electron.app/Contents/MacOS/Electron scripts/probe-embedded.cjs`。探针直接调用真 SDK，阻止子进程和监听；使用隔离状态和合成会话。桌面隔离冒烟可运行 `ZIFANG_SMOKE=1 npm start`，不加载已有子房会话。

本次 SDK 依赖安装的 npm audit 报告 31 项依赖问题（25 moderate、6 high），尚未逐项修复；本轮没有为消除报告而任意升级上游依赖。版本锁与本地可行性证据不等于生产发布认证。

## 架构与安装包

详见 [当前实现架构](docs/architecture.md)：包含UI/IPC、Runtime、Harness、进程内OpenCode、存储和权限边界，明确当前聊天提供者与OpenCode模型循环尚未合并。

在Apple Silicon Mac上运行 `npm ci` 后，执行 `npm run build:mac` 生成 `dist/Zifang-0.1.0-mac-arm64.dmg`。打包脚本固定工具版本，只收集应用源码与生产依赖。DMG内将Zifang.app拖入Applications即可，无需另装Node/npm/OpenCode。仅ad-hoc完整性签名，未Developer ID签名或Apple公证；不改变系统安全设置。构建证据见 `dist/latest-build.json` 与DMG旁的SHA-256文件，产物不提交Git。

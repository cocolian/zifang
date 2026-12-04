# 子房当前实现架构

子房桌面端支持兼容 API 聊天、目录内办公任务及 macOS 主屏操作。办公文件和电脑操作使用各自的 OpenCode 工具循环。

```mermaid
flowchart TD
  UI[Renderer: HTML/CSS/JavaScript] -->|限定IPC| Preload[contextBridge API]
  Preload --> Main[Electron主进程: IPC校验/窗口/对话框]
  Main --> Runtime[Runtime: 会话/运行状态/持久化]
  Runtime --> Harness[Harness: 策略/角色历史/凭据/取消]
  Harness -->|纯聊天 HTTPS/SSE| Provider[DeepSeek或自定义兼容服务]
  Harness -->|联网检索| Research[公开 HTTPS 网页与本机原文核对]
  Harness -->|初始化与生命周期| Embed[EmbeddedEngine: OpenCode SDK 2.3.0]
  Embed --> Memory[同进程内存路由与SQLite]
  Harness -->|经客户端授权| ToolSession[OpenCode 办公或电脑会话]
  ToolSession -->|办公任务| Office[进程内办公 MCP 和内置 Skill]
  Office --> Files[选定目录的办公文件]
  ToolSession -->|模型工具回合| Provider
  Runtime --> State[应用userData/state.json]
```

## 1. 桌面与信任边界

`renderer/index.html`、`style.css`、`app.js` 是原创中文界面，使用原生DOM而非React。侧栏按置顶和时间归类会话，支持本地搜索、归档和成品浏览。输入框组织模式切换、文件选择、流式回复的发送与停止。浏览器预览提供明确标识的界面演示。

Electron 45.3.3主进程使用 `contextIsolation=true`、`nodeIntegration=false`、`sandbox=true`。渲染页不能直接require Node。CSP限制脚本和资源来源；禁止弹出新窗口、导航到外站，默认拒绝权限请求。`preload.cjs` 仅暴露固定IPC方法。主进程核对 sender 及 mainFrame，处理文件选择、保存对话框和用户点击回复链接后的浏览器跳转。这是应用边界控制，不能宣称整个Agent已被操作系统沙箱隔离。

## 2. Runtime状态层

`src/runtime.cjs` 管理会话、标题、消息、事件、当前会话ID与设置；`runs` Map按会话跟踪AbortController和正在追加的答复。每会话只能运行一次，重复发送被拒绝。切换会话不改变正在执行的答复归属。输出通过state事件推回renderer。

运行状态包括idle/running/completed/stopping/interrupted/error。错误会留下事件，用户可检查设置后重新发起；没有自动重试或偷偷重放。重启时把未完成运行标为interrupted并清除审批。当前不是完整的事务或工作流恢复系统，不能保证未来工具写入恰好一次。

## 3. Harness执行层

`src/harness.cjs` 是所有消息执行的策略入口。Runtime先调用prepare验证，再调用run消费事件，自己不构造模型请求或调用DeepSeek。

聊天路径固定构造子房system提示，过滤历史角色为user/assistant，拒绝以非用户消息结尾。请求包含模型、明确角色历史、stream=true，不声明tools；DeepSeek预设附thinking.type=disabled。SSE增量转为text/usage事件，HTTP错误、非SSE及提前断流会报错；AbortSignal贯穿请求与消费。

DeepSeek 官方预设固定 `https://api.deepseek.com`、`deepseek-flash`。自定义服务支持 HTTPS 或本机 HTTP，拒绝地址中的凭据、查询和片段。Harness 在主进程持有文本和图片的独立凭据，分别绑定各自的服务地址。带认证请求使用 `redirect: error`。界面只接收已配置状态。

联网检索由主进程显示查询词和网址后调用 `research.cjs`。查找阶段优先使用官方入口或限定发布机构的检索。由 `web-reader.cjs` 读取公开 HTTPS 正文，校验跳转并固定已验证的公网 DNS 结果，再解析正文。搜索结果只用于发现网址。法规比较需要可解析的连续条文及施行日期。运行结果附原文链接、条号、摘录和时间，回放 JSON 可保存并重新导入这些证据。

普通聊天和办公任务经 `automatic-research.cjs` 判断当前提问是否需要官方证据。检索器收到结构化的公开名称、年份或网址。可直接从原文完成的条文对照在本机完成。需要模型写作或办公工具时，Harness 提供同一轮读到的原文和引用编号，完成后将引用编号转换为真实来源链接。办公工具继续使用已经确认的目录和模型配置。

图片请求由 `images.cjs` 识别。圆点、圆形、方块和几何星形可以在本机绘制和计数。现实物体、场景及画风交给用户配置的图片模型。`image-workflow.cjs` 保留本轮描述，并添加可通用的视觉质量和计数要求。配置同一服务的视觉验收模型后，确认窗口告知将提交本轮描述和候选图，最多生成两张。验收覆盖主体、质感、风格和明确约束。验收不通过则带着反馈重绘一次，验收通过的候选图才会保存为成品。只有生成模型时，输出标注画面要求待核对。

## 4. OpenCode真实内嵌

`src/embedded-engine.cjs` 导入官方 `@opencode/sdk@2.3.0`，调用 `OpenCode.create`。SDK在同进程装配内存Fetch路由，没有启动独立OpenCode服务、子进程或本机HTTP监听。Electron的renderer/GPU等自身多进程不属于OpenCode服务。

应用启动时由Harness持有宿主并创建一个真实合成会话，退出时close。独立临时目录隔离Global路径；内存数据库；关闭全局/系统/项目/Claude配置与指令发现；关闭文件监听和模型目录获取；宿主外部fetch抛错，权限deny-all。Node及Electron探针已验证真实会话、同PID、零监听、零子进程；桌面启动也已验证。SDK使用Bun构建但发布产物支持Node，这台Mac无须安装Bun即可运行。

聊天模型由 Harness 直连兼容 API。办公与电脑操作由 `tool-session.cjs` 创建短期会话，校验发往模型的工具白名单和目标地址。

办公任务按需拆解多材料、对照和多格式交付。拆解向用户配置的文本模型发送一次无工具请求，校验返回的材料、交付和验收清单。DeepSeek 预设在此阶段开启 `deepseek-flash` 的思考模式。拆解超时或输出无法解析时采用本机基础计划。OpenCode 以 `workspace-model` 为内部别名，使用同一文本模型及原有的工具权限执行。复杂任务保存成品后会检查重读记录，必要时追加一次只读复核，并标明待核对的成品。

## 5. 任务权限与产物

任务从桌面端选定目录或添加文件，再确认本次授权。主动添加的文件复制至本机 userData 中各自独立的任务目录。确认时展示目录及模型目的地，执行前重新核对目录身份和模型设置。文件工具仅接受目录第一层文件名，并检查目录身份、普通文件和文件大小。输出以完整文件另存，目标已存在时提示改名。

办公 MCP 客户端和服务端经内存传输使用 MCP 工具发现及调用。OpenCode 通过插件加载实际工具列表，并按需读取随应用安装的四份 Skill。API 请求只发往用户配置的模型，工具内容随当前回合传递，会话持久状态保留回复、简短活动与成品名称。旧任务会话可继续使用。

Word 原文替换保留其他 OOXML 部件，Excel 更新单元格保留现有公式并通知 Excel 重算，PowerPoint 可生成可编辑文件，PDF 按页读取文字层。成品通过会话中的文件列表或侧栏「任务成品」定位。

## 6. 存储与电源

聊天历史写到 Electron userData 的 `state.json`。模型地址、模型名称和 API Key 由 `src/model-settings.cjs` 使用 Electron 异步 safeStorage 加密为 `model-settings.enc`。加密依赖 macOS 登录钥匙串，配置文件以 0600 权限原子替换。加密配置成功写入后才更新生效设置。旧版模型元数据成功迁移后从会话文件移除。OpenCode 宿主会话保存在内存，每次启动创建独立临时工作目录。

办公任务、联网检索、图片生成、回放与电脑操作期间使用 Electron powerSaveBlocker 临时阻止显示器休眠。开发和安装包烟测使用临时 caffeinate 断言，退出后释放。

## 7. 测试、复测与打包

24 项测试覆盖 Harness 聊天边界、电脑操作、本地办公 MCP、Skill 加载、文件读写和目录范围。官方SDK探针真实导入，不用mock冒充内嵌。`benchmarks/office-replay/`有5个合成办公用例、答案和盲评规则，5项链路smoke通过，但真实三产品质量分为空。

安装包由固定版本 `@electron/packager` 生成Apple Silicon .app和DMG，携带Electron与生产依赖，无需用户安装Node/npm/OpenCode。仅打包src/renderer/package及生产依赖，不包含个人历史、密钥、外部OpenCode源码、测试与评测包。默认构建使用 ad-hoc 签名。传入显式的 Developer ID 身份可生成签名包，通过 Apple 公证的 DMG 放在 setup 中。

## 验证范围

- 合成材料和模拟模型验证了技术链路。成品质量需要用选定的真实模型与办公复测材料评估。
- PDF 提取基于文字层。Excel 的原公式由 Excel 重算。PowerPoint 新作使用应用自带版式。

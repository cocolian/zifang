# 子房当前实现架构

这份说明对应当前工程原型，区分已接通路径、启动可行性验证和未来功能。当前可实际使用的是中文桌面会话、经过Harness的兼容API聊天、历史持久化、DeepSeek预设及停止。OpenCode已真实进程内启动，但文件任务和OpenCode模型执行回合尚未开放。

```mermaid
flowchart TD
  UI[Renderer: HTML/CSS/JavaScript] -->|限定IPC| Preload[contextBridge API]
  Preload --> Main[Electron主进程: IPC校验/窗口/对话框]
  Main --> Runtime[Runtime: 会话/运行状态/持久化]
  Runtime --> Harness[Harness: 策略/角色历史/凭据/取消]
  Harness -->|纯聊天 HTTPS/SSE| Provider[DeepSeek或自定义兼容服务]
  Harness -->|初始化与生命周期| Embed[EmbeddedEngine: OpenCode SDK 2.3.0]
  Embed --> Memory[同进程内存路由与SQLite]
  Harness -->|任务请求| Gate[关闭的任务闸门]
  Runtime --> State[应用userData/state.json]
```

## 1. 桌面与信任边界

`renderer/index.html`、`style.css`、`app.js` 是原创中文界面，使用原生DOM而非React。左侧按聊天/任务分组历史，右侧会话、流式消息、停止按钮、工作目录与设置。浏览器预览只提供明确标识的演示，不接真实引擎。

Electron 45.3.3主进程使用 `contextIsolation=true`、`nodeIntegration=false`、`sandbox=true`。渲染页不能直接require Node。CSP限制脚本和资源来源；禁止弹出新窗口、导航到外站，默认拒绝权限请求。`preload.cjs` 仅暴露固定IPC方法。主进程核对sender及mainFrame，处理目录选择和保存对话框。这是应用边界控制，不能宣称整个Agent已被操作系统沙箱隔离。

## 2. Runtime状态层

`src/runtime.cjs` 管理会话、标题、消息、事件、当前会话ID与设置；`runs` Map按会话跟踪AbortController和正在追加的答复。每会话只能运行一次，重复发送被拒绝。切换会话不改变正在执行的答复归属。输出通过state事件推回renderer。

运行状态包括idle/running/completed/stopping/interrupted/error。错误会留下事件，用户可检查设置后重新发起；没有自动重试或偷偷重放。重启时把未完成运行标为interrupted并清除审批。当前不是完整的事务或工作流恢复系统，不能保证未来工具写入恰好一次。

## 3. Harness执行层

`src/harness.cjs` 是所有消息执行的策略入口。Runtime先调用prepare验证，再调用run消费事件，自己不构造模型请求或调用DeepSeek。

聊天路径固定构造子房system提示，过滤历史角色为user/assistant，拒绝以非用户消息结尾。请求包含模型、明确角色历史、stream=true，不声明tools；DeepSeek预设附thinking.type=disabled。SSE增量转为text/usage事件，HTTP错误、非SSE及提前断流会报错；AbortSignal贯穿请求与消费。

DeepSeek官方预设固定 `https://api.deepseek.com`、`deepseek-flash`。自定义服务支持HTTPS或本机HTTP；拒绝URL内凭据、query、fragment。密钥保存在Harness私有内存字段，按provider与规范化baseUrl绑定，切换即清除，重启消失；带认证请求redirect=error。UI只知道hasApiKey，不得到密钥回传。这里的密钥内存策略不等于历史消息加密。

## 4. OpenCode真实内嵌

`src/embedded-engine.cjs` 导入官方 `@opencode/sdk@2.3.0`，调用 `OpenCode.create`。SDK在同进程装配内存Fetch路由，没有启动独立OpenCode服务、子进程或本机HTTP监听。Electron的renderer/GPU等自身多进程不属于OpenCode服务。

应用启动时由Harness持有宿主并创建一个真实合成会话，退出时close。独立临时目录隔离Global路径；内存数据库；关闭全局/系统/项目/Claude配置与指令发现；关闭文件监听和模型目录获取；宿主外部fetch抛错，权限deny-all。Node及Electron探针已验证真实会话、同PID、零监听、零子进程；桌面启动也已验证。SDK使用Bun构建但发布产物支持Node，这台Mac无须安装Bun即可运行。

**当前聊天模型调用由Harness直连兼容API完成，并未经过OpenCode模型循环。** 当前OpenCode集成证明宿主可嵌入并管理生命周期，不代表工具、审批、事件处理、模型路由与办公任务全流程已经完成。

## 5. 任务权限与产物

任务UI能建会话和选择目录，但Harness无条件拒绝真实任务请求；构造参数不能打开。Shell、外部目录与编辑权限没有向用户开放，审批方法返回不可用。没有读写真实办公文件做演示。

`src/docx.cjs` 有轻量DOCX生成器，支持中文普通文本、简单标题和项目符号，做XML转义且不生成宏或外部关系。主进程保存使用wx禁止覆盖。当前renderer仅在任务completed时展示导出，而任务关闭，因此正式任务到Word产物链路不可用；聊天回复尚无导出按钮。并未实现Word修订痕迹、格式保真、Excel/PDF工作流。

## 6. 存储与电源

聊天历史及非秘密设置写到Electron userData的state.json（打包产品名Zifang），目录0700、文件0600，先写临时文件再rename。模型密钥不落文件；会话文本仍为本机明文，未加密、未云同步。OpenCode宿主会话仅内存，关闭即丢失；每次启动创建独立临时工作目录，尚无定期清理策略。

任务运行/等待/停止状态使用Electron powerSaveBlocker临时阻止显示器休眠；任务关闭，真实任务生命周期尚待验收。开发和安装包烟测使用scoped caffeinate，退出释放；不改变系统永久设置。

## 7. 测试、复测与打包

17项单测覆盖Harness角色/密钥/任务隔离、流式/中止、重复发送、历史恢复、DOCX安全编码等。官方SDK探针真实导入，不用mock冒充内嵌。`benchmarks/office-replay/`有5个合成办公用例、答案和盲评规则，5项链路smoke通过，但真实三产品质量分为空。

安装包由固定版本 `@electron/packager` 生成Apple Silicon .app和DMG，携带Electron与生产依赖，无需用户安装Node/npm/OpenCode。仅打包src/renderer/package及生产依赖，不包含个人历史、密钥、外部OpenCode源码、测试与评测包。没有Developer ID身份，因此仅ad-hoc本机完整性签名，未Apple公证；不是正式可公开发行版本。

## 当前限制与下一步验收

- 真实任务模型回合、工具、批准/拒绝、工具级取消、文件隔离和恢复均未完成。
- OpenCode内存引擎与聊天提供者路径尚未合并；需在同一Harness策略下接通经过验证的执行回合。
- 依赖审计仍有31项问题（25 moderate/6 high）；本轮不盲目升级上游依赖。
- 需用合成材料完成目录边界、注入防御、幂等写入、中文Office来源与保真验收，再开放任务。
- 生产分发需要Developer ID、签名/公证、更新机制及独立发布验收；目前没有自动更新。

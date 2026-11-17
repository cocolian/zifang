# OpenCode 进程内嵌入：2026-11-17 Mac 证据

## 来源与版本

- 官方仓库：https://github.com/anomalyco/opencode
- 本机路径：`/Users/shamphone/projects/opencode`
- tag：`v2.3.0`；commit：`a6b15d33daf6ab7d35569f6d711fdb630b9f04e7`；原始源码工作区干净。
- 上游 LICENSE：MIT，Copyright (c) 2025 opencode。
- 子房依赖锁：`@opencode/sdk`、`@opencode/core`、`@opencode/util` 均 `2.3.0`。源码副本、node_modules 和缓存不上传到子房仓库。

## 上游路径与运行时结论

上游 SDK `packages/sdk/src/promise.ts` 调用 EmbeddedHost，内部将请求交给内存 fetch router；`packages/server/src/fetch.ts` 的 ServerFetch.make 也提供无监听宿主。SDK 的构建脚本使用 Bun，但产物 target=node；core 有 Node SQLite、PTY 等条件实现。没有把「Bun 用于构建」误判成 Node 无法运行。

本机直接安装官方已发布包，而非自行修改上游构建。真实 SDK 导入、宿主创建、建会话和 close 成功：

| 环境 | PID | 真会话 ID | TCP listen 调用 | 子进程调用 |
| --- | --- | --- | --- | --- |
| Node 26.5.0 | 29668 | ses_e18bc0088ffeMoqeJmPMZ8xLsH | 0 | 0 |
| Electron 45.3.3 / Node 24.22.3 | 29643 | ses_e18bbfe5effe6wgp3n6WMFlFQx | 0 | 0 |

探针在导入前将 net.listen 与 child_process 方法替换为抛错护栏，并同步 ESM builtin exports；成功结果来自真实 SDK，不是 mock。只创建合成会话，不发模型提示。HOME/XDG 环境仅在探针自身进程内指向临时目录；未读取真实密钥和办公文件。

实际桌面以 `ZIFANG_SMOKE=1 npm start` 启动，使用独立 userData；主进程输出 mainPID=29768，engine.pid=29768，version=2.3.0，sessionID=ses_e18bbbbf2ffe1ITfdhoBaUWCur，taskEnabled=false。`lsof -nP -a -p 29768 -iTCP -sTCP:LISTEN` 无监听。窗口切换任务显示「OpenCode 内嵌 · 任务未开放」。Electron 自身的 renderer/GPU 进程不属于独立 OpenCode 服务。

宿主通过 Global/Config/InstructionDiscovery 层替换，关闭 global/system/project/Claude 配置和全局／项目指令发现，使用独立临时根目录和 `:memory:` 数据库，关闭模型目录下载、文件监听与外部 fetch，使用 deny-all 会话权限。工具权限不等于 OS 沙箱；本轮没有调用工具证明真实办公文件隔离。

## Harness 与回归

UI → Runtime → Harness。模型 URL、系统提示、角色历史筛选、聊天不声明工具、DeepSeek 非思考参数、认证不跟随重定向、供应商密钥隔离、流式与取消都由 Harness 执行。Runtime 不再含模型 fetch 或外部 OpenCode adapter 执行路径。任务无条件经过 Harness 关闭门禁，构造 taskVerified=true 也不能开启。

语法检查通过；17 项测试通过，包括本地双假服务的认证重定向阻断。一次在受限 shell 的测试因 listen EPERM 失败；在获授权的本机环境重跑 17/17 通过，未跳过测试。

## 尚未完成

- 聊天模型传输仍由 Harness 使用兼容 API，不声称已运行 OpenCode 模型回合。
- OpenCode 工具任务、批准／拒绝、任务流式事件、取消执行、断点恢复及文件读写隔离均未验收，任务关闭。
- 未使用真实 DeepSeek 密钥；没有真实模型或办公材料测试。
- npm audit：31 项（25 moderate、6 high）；依赖 @parcel/watcher 的可选构建脚本未获自动允许，实际无文件监听烟测不依赖它。未更改全局脚本安全设置，未盲目升级依赖。
- 无打包构建、签名安装包或 TypeScript typecheck。

## 常亮与本地启动器

验证命令使用 scoped `caffeinate -d command`。桌面运行时 caffeinate pid 29754 持有 PreventUserIdleDisplaySleep；结束测试后 10:10:49 +0800 该断言为 0，持有者消失。永久电源参数未改。

原本地 `启动子房.command` 保持原内容和可执行权限，SHA-256 `8d6a004626d8f9ccc6e4cb1b64e19cadce2c7ca200264418ca903427994c003d`；不纳入本轮 Git 提交。

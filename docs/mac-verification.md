# Mac 首次验证记录

日期：2026-11-17；机器：arm64 macOS；Node v26.5.0，npm 11.17.0。

## 已验证

- Library 源码 ZIP SHA-256：`ae567b52999651d73dccbb8a9f9e56cbee1b999e3e7e129a5494dd30245f715b`。解包前目标目录为空，源码位于 `/Users/shamphone/projects/zifang`。
- `npm ci` 成功，锁定 Electron 45.3.3；安装报告 0 vulnerabilities。
- `npm run check` 成功（JavaScript 语法检查，不是 TypeScript 类型检查）。
- `npm test`：10 项通过，0 失败。覆盖无工具聊天、密钥不持久化、任务门禁、重复发送、流中断、中止、重启中断状态、过期审批、V2 权限契约及 DOCX XML 转义。
- `npm start` 完成运行时下载后成功显示 Electron 中文窗口。实机操作聊天／任务切换，分别显示「无工具对话」与「任务引擎待验证」，聊天页没有任务目录选择。
- 长命令使用临时 `caffeinate -d`。09:44:09 +0800 运行时 `PreventUserIdleDisplaySleep=1`，持有者 caffeinate pid 26523。结束 npm/Electron 冒烟后 09:44:28 该断言为 0，caffeinate 持有者消失。未改变永久电源设置。
- GitHub 使用已有 shamphone 身份，在 cocolian 下创建 Private 的 zifang 空仓库，经 SSH 正常推送，未强推。

## 尚未验证／未实现

- 本机没有配置真实模型，本次没有发送真实模型请求；单测使用明确注入的测试提供者。
- OpenCode 2.3.0 认证、建会话、事件流、空闲中止的基础检查来自云端先前验证；未在本 Mac 运行真实 OpenCode 文件任务。
- 文件任务默认禁用。因此审批允许／拒绝、工具中止、工作目录内外隔离、任务防休眠锁完整生命周期和办公交付全流程尚未验收。
- 项目是 CommonJS/JavaScript，没有 TypeScript typecheck 脚本，也没有打包 build 脚本。未生成签名安装包。
- 本次没有完成真实模型下多会话并发、重启 UI 持久化、Word 打开与分页验证。

以上限制不是已完成的路线图。下一阶段按 acceptance.md 用合成资料逐项验收后才开启文件任务。

## DeepSeek 预设增量验证

2026-11-17：新增官方 DeepSeek Flash 非思考聊天预设；保持自定义兼容端点与真实任务门禁。

- `npm run check` 通过；`npm test` 共 13 项通过（新增官方预设固定地址／模型与无工具请求、密钥按服务隔离／重启丢弃、本地双假服务重定向阻断）。没有真实密钥或真实模型调用。
- Mac Electron 实机打开设置，选择 DeepSeek，观察只读 `https://api.deepseek.com` 与 `deepseek-flash`；保存无密钥预设后明确提示输入当前服务密钥。没有在 UI 填写测试或用户密钥。
- 09:56:43 +0800 冒烟运行时 caffeinate pid 27823 持有显示器常亮断言；结束 npm/Electron 后再读 `pmset -g assertions`，本次 caffeinate 不再持有断言。永久电源设置未修改。

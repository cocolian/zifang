# macOS 安装包验证（2026-11-17）

产物：`dist/Zifang-0.1.0-mac-arm64.dmg`，Apple Silicon arm64，约299 MiB。完整应用携带Electron 45.3.3、OpenCode SDK 2.3.0和生产依赖。开发工具、测试、评测包、Git、个人历史、密钥及外部OpenCode源码均不打入app。

SHA-256：`e3bd6e2332968f2ad95befbd51f0727a9804d3fdf478aca37c20faf35fecab65`。

验证通过：

- `npm run check`：语法通过；`npm test`：17/17；office-replay smoke：5/5。真实模型质量未测。
- `npm run build:mac`：使用固定 @electron/packager 20.3.0，在本机生成 .app 和 UDZO DMG。
- 应用及复制后的应用 `codesign --verify --deep --strict` 通过，DMG `hdiutil verify` 通过。
- 只读挂载DMG，用ditto复制到 `/tmp/zifang-installed-smoke-fixed/Zifang.app`，在项目之外启动。没有写入/覆盖用户的Applications。
- 使用 `ZIFANG_SMOKE=1` 隔离应用状态，未加载或修改已有子房配置；UI显示来自app/Contents/Resources/app/renderer。
- 实际包启动主进程PID=32557，OpenCode engine.pid=32557，真实会话ses_e188be1ceffejImRvVSjc5BdPw，taskEnabled=false。
- 安装版主界面与设置页可见；未输入真实密钥、未调用外网模型，文件门禁保持关闭。
- 10个src/renderer源码文件与工作区逐字节一致；应用内绝对符号链接0个，无开发目录依赖。
- 首轮打包曾因fs.cp默认重写framework符号链接导致安装后失败；已修为verbatimSymlinks并加入复制后的签名校验。失败产物仅留在被忽略的dist/rejected-symlink-build.dmg，不作为交付。
- 测试通过scoped caffeinate保持常亮；完成后停止测试进程并释放断言，未改永久电源设置。

签名边界：本机没有有效Developer ID代码签名身份。只有ad-hoc完整性签名，没有Apple公证；Gatekeeper分发放行没有宣称通过，不修改系统安全设置。当前为内部工程测试包，不是正式公开发行包。SDK传递依赖还有31项audit问题（25 moderate、6 high），未修复。

安装：打开DMG，将Zifang.app拖到Applications。无需安装Node/npm/OpenCode。模型密钥在应用设置中填写，仅保留当前进程内存。安装版本产品名Zifang使用其独立userData；不自动迁移开发期Electron历史。

重建：Apple Silicon Mac上 `npm ci` 后 `npm run build:mac`。脚本为防止误覆盖拒绝已有同名DMG；保留旧产物或自行移走后重建。新构建的 `setup/latest-build.json` 记录构建时基准提交及工作区dirty状态，安装包hash不要求跨机器字节级复现（包含本地签名及磁盘映像元数据）。

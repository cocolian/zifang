#!/bin/bash
# Finder / Terminal launcher; uses the project's already installed runtime.
set -u
project_dir="$(cd -- "$(dirname -- "$0")" && pwd -P)" || exit 1
cd -- "$project_dir" || exit 1
electron_bin="$project_dir/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
if [ ! -x "$electron_bin" ] || [ ! -f "$project_dir/src/main.cjs" ]; then
  printf '\n子房无法启动：缺少项目文件或 Electron 运行时。\n请在此项目目录手动运行 npm ci 后重试；本启动器不会自动安装。\n项目目录：%s\n\n按回车关闭此窗口。' "$project_dir"
  read -r unused
  exit 1
fi
# Electron itself is the runtime; no Node/npm PATH or automatic downloads needed.
"$electron_bin" "$project_dir"
result=$?
if [ "$result" -ne 0 ]; then
  printf '\n子房退出，状态码：%s。请查看上方错误。按回车关闭此窗口。' "$result"
  read -r unused
fi
exit "$result"

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function buildComputerHelper(root, destination) {
  const architecture = { arm64: 'arm64', x64: 'x86_64' }[process.arch];
  if (process.platform !== 'darwin' || !architecture) throw Error('电脑操作助手需要 macOS');
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = fs.mkdtempSync(path.join(path.dirname(destination), '.build-input-'));
  try {
    const executable = path.join(temporary, 'zifang-computer');
    execFileSync('/usr/bin/xcrun', [
      'swiftc', '-O', '-target', architecture + '-apple-macosx12.0',
      '-module-cache-path', path.join(temporary, 'cache'),
      path.join(root, 'src/native/computer-input.swift'), '-o', executable,
    ], { stdio: 'inherit' });
    execFileSync('/usr/bin/codesign', [
      '--force', '--sign', '-', '--identifier', 'cn.cocolian.zifang.input', executable,
    ], { stdio: 'inherit' });
    fs.renameSync(executable, destination);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const root = path.join(__dirname, '..');
  const destination = path.join(root, 'dist/native/zifang-computer');
  buildComputerHelper(root, destination);
  console.log(destination);
}
module.exports = { buildComputerHelper };

import { packager } from '@electron/packager';
import fs from 'node:fs/promises';
import { closeSync, existsSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import computer from './build-computer.cjs';
import { notarizeMac, sha256File } from './notarize-mac.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
if (process.platform !== 'darwin' || process.arch !== 'arm64') throw Error('This build targets Apple Silicon macOS only');

const args = process.argv.slice(2);
const local = args.length === 1 && args[0] === '--local';
if (args.length && !local) throw Error('Usage: node scripts/package-mac.mjs [--local]');

const pkg = JSON.parse(await fs.readFile('package.json', 'utf8'));
const displayName = 'Zifang ' + pkg.version;
const stagingRoot = process.env.ZIFANG_MAC_STAGE_DIR ? path.resolve(process.env.ZIFANG_MAC_STAGE_DIR) : root;
const setup = path.join(stagingRoot, 'setup');
const dist = path.join(stagingRoot, 'dist');
const run = (command, args, options) => execFileSync(command, args, { stdio: 'inherit', ...options });
const keychain = process.env.ZIFANG_MAC_SIGN_KEYCHAIN;

function developerId() {
  const identities = run('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning', ...(keychain ? [keychain] : [])], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  });
  const matches = new Set(Array.from(identities.matchAll(/^[ \t]*\d+\) ([A-F0-9]{40}) "Developer ID Application: /gm), match => match[1]));
  if (matches.size !== 1) {
    throw Error('Set ZIFANG_MAC_SIGN_IDENTITY to the SHA-1 fingerprint of a Developer ID Application identity');
  }
  return matches.values().next().value;
}

const identity = process.env.ZIFANG_MAC_SIGN_IDENTITY?.toUpperCase() || (local ? undefined : developerId());
if (identity && !/^[A-F0-9]{40}$/.test(identity)) throw Error('ZIFANG_MAC_SIGN_IDENTITY must be a certificate SHA-1 fingerprint');
const verification = identity ? ['-R=anchor apple generic and certificate leaf = H"' + identity + '"'] : [];
await fs.mkdir(dist, { recursive: true });

async function buildMac() {
  const buildRoot = path.join(dist, 'mac-builds.noindex');
  await fs.mkdir(buildRoot, { recursive: true });
  const work = await fs.mkdtemp(path.join(buildRoot, 'mac-build-'));
  const dmg = path.join(work, 'Zifang-' + pkg.version + '-mac-arm64' + (identity ? '-signed' : '-local') + '.dmg');
  const iconSource = path.join(root, 'assets/icons/zifang-1.png');
  const iconset = path.join(work, 'Zifang.iconset');
  const icon = path.join(work, 'Zifang.icns');
  await fs.mkdir(iconset);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const pixels = String(size * scale);
      const filename = 'icon_' + size + 'x' + size + (scale === 2 ? '@2x' : '') + '.png';
      run('/usr/bin/sips', ['--resampleHeightWidth', pixels, pixels, iconSource, '--out', path.join(iconset, filename)],
        { stdio: ['ignore', 'ignore', 'inherit'] });
    }
  }
  run('/usr/bin/iconutil', ['--convert', 'icns', '--output', icon, iconset]);
  const nativeInput = path.join(work, 'zifang-computer');
  computer.buildComputerHelper(root, nativeInput);

  let osxSign;
  if (identity) {
    const signatures = new Set([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca]);
    const ignore = file => {
      if (['.app', '.framework'].includes(path.extname(file))) return false;
      const fd = openSync(file, 'r');
      try {
        const bytes = Buffer.alloc(4);
        return readSync(fd, bytes, 0, 4, 0) !== 4 || !signatures.has(bytes.readUInt32BE());
      } finally {
        closeSync(fd);
      }
    };
    osxSign = {
      identity, keychain, continueOnError: false, preAutoEntitlements: false,
      preEmbedProvisioningProfile: false, batchCodesignCalls: true, ignore: [ignore],
      optionsForFile(file) {
        const electron = file.endsWith('.app') || /\.app\/Contents\/MacOS\/[^/]+$/.test(file);
        return { hardenedRuntime: true, entitlements: electron ? ['com.apple.security.cs.allow-jit'] : [] };
      },
    };
  }
  const bundles = await packager({
    dir: root, out: work, name: 'Zifang', executableName: 'Zifang', appBundleId: 'cn.cocolian.zifang',
    appVersion: pkg.version, platform: 'darwin', arch: 'arm64', electronVersion: pkg.devDependencies.electron,
    prune: true, asar: false, icon, extraResource: [nativeInput], osxSign, overwrite: false,
    ignore(name) {
      const first = name.split('/').filter(Boolean)[0];
      return (first && !['package.json', 'src', 'renderer', 'node_modules'].includes(first)) ||
        name.includes('/.git/') || name.includes('/node_modules/.bin/');
    },
    afterCopyExtraResources: [async ({ buildPath }) => {
      const resources = path.join(buildPath, 'Zifang.app', 'Contents', 'Resources');
      await fs.mkdir(path.join(resources, 'en.lproj'), { recursive: true });
      const locales = (await fs.readdir(resources, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && entry.name.endsWith('.lproj'));
      const localizedName = JSON.stringify(displayName);
      const strings = 'CFBundleDisplayName = ' + localizedName + ';\nCFBundleName = ' + localizedName + ';\n';
      await Promise.all(locales.map(locale =>
        fs.writeFile(path.join(resources, locale.name, 'InfoPlist.strings'), strings)));
    }],
    extendInfo: {
      // Finder matches the unlocalized name against the on-disk bundle name.
      CFBundleDisplayName: 'Zifang', CFBundleDevelopmentRegion: 'en', LSHasLocalizedDisplayName: true,
      NSHumanReadableCopyright: 'Zifang personal office prototype',
    },
  });
  const app = path.join(bundles[0], 'Zifang.app');
  if (!identity) run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', app]);
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', ...verification, app]);
  run('/usr/bin/codesign', ['--verify', '--strict', ...verification, path.join(app, 'Contents/Resources/zifang-computer')]);

  const imageRoot = path.join(work, 'image');
  await fs.mkdir(imageRoot);
  await fs.cp(app, path.join(imageRoot, 'Zifang.app'), { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', ...verification, path.join(imageRoot, 'Zifang.app')]);
  await fs.symlink('/Applications', path.join(imageRoot, 'Applications'));
  await fs.writeFile(path.join(imageRoot, '安装说明.txt'),
    '子房 ' + displayName + ' · Apple Silicon · macOS 13+\n\n将 Zifang.app 拖入 Applications。升级时选择替换，应用显示为 ' + displayName + '。\n' +
    '在输入框选择「办公任务」。配置支持工具调用的模型后，添加文件或选择工作目录，再按提示确认。点击侧栏「任务成品」可以定位输出。\n' +
    '电脑操作需要支持图像输入和工具调用的模型，以及屏幕录制和辅助功能权限。按 ⌘⌥⇧Esc 或点击 Dock 中的子房图标停止。\n' +
    '从「设置」的「自定义模型」打开「配置当前模型」，选择「使用 OpenAI 图片与验收模型」，填入有相应权限的 API Key 并保存。然后在输入框选择「生成图片」。\n' +
    '在「聊天」和「办公任务」中，子房会按需核对公开法规版本及官方原文，回复附可点击的出处。在「会话回放」可联网复核并保存对照 JSON。\n' +
    '从侧栏打开「迁移导入」，在 ChatGPT 一栏点击「直接读取」，可预览同一台 Mac 上已登录客户端的项目和应用。会话文字可使用「选择导出」。Codex 和 Claude Code 可读取本机。「更多选项」可选择配置文件、系统级范围或本机 CLI。\n' +
    '可在导入页查看历史、设置同步范围，并通过「查看资源」打开项目、任务和工具。项目需选定此 Mac 上的工作目录。首次运行导入的工具或启用定时任务时，按界面提示确认。定时任务在子房运行期间执行。\n' +
    (identity ? '' : '这是 ad-hoc 签名的内部测试版。\n') +
    '模型配置与密钥由本机钥匙串保护。替换同一个签名应用时，保留本机应用数据和登录钥匙串。\n');

  run('/usr/bin/hdiutil', ['create', '-volname', displayName, '-srcfolder', imageRoot, '-format', 'UDZO', dmg]);
  if (identity) {
    run('/usr/bin/codesign', ['--sign', identity, ...(keychain ? ['--keychain', keychain] : []),
      '--timestamp', '--identifier', 'cn.cocolian.zifang.dmg', dmg]);
    run('/usr/bin/codesign', ['--verify', '--strict', ...verification, dmg]);
  }
  run('/usr/bin/hdiutil', ['verify', dmg]);
  const sha256 = await sha256File(dmg);
  await fs.writeFile(dmg + '.sha256', sha256 + '  ' + path.basename(dmg) + '\n');
  return {
    version: pkg.version, displayName, arch: 'arm64', minimumMacOS: '13.0', app, dmg, sha256,
    signing: identity ? 'developer-id' : 'ad-hoc', notarized: false,
    sourceTreeDirty: execFileSync('/usr/bin/git', ['status', '--porcelain'], { encoding: 'utf8' }).trim().length > 0,
    sourceCommit: execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  };
}

async function releaseMac() {
  const lock = path.join(dist, 'mac-release.lock');
  let releaseLock;
  try {
    releaseLock = await fs.open(lock, 'wx');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw Error('A macOS release is already locked at ' + lock, { cause: error });
  }
  try {
    await releaseLock.writeFile(process.pid + '\n');
    await fs.mkdir(setup, { recursive: true });
    const output = path.join(setup, 'Zifang-' + pkg.version + '-mac-arm64-notarized.dmg');
    if (existsSync(output) || existsSync(output + '.sha256')) {
      throw Error('This version already has a release file in setup: ' + output);
    }

    const work = path.join(dist, 'mac-release-' + pkg.version);
    await fs.mkdir(work, { recursive: true });
    const savedBuild = path.join(work, 'signed-build.json');
    let build;
    try {
      build = JSON.parse(await fs.readFile(savedBuild, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      build = await buildMac();
      await fs.writeFile(savedBuild + '.tmp', JSON.stringify(build, null, 2) + '\n');
      await fs.rename(savedBuild + '.tmp', savedBuild);
    }
    if (build.version !== pkg.version || build.signing !== 'developer-id' || build.notarized !== false) {
      throw Error('The saved build is not a signed candidate for ' + pkg.version);
    }
    return await notarizeMac({
      build, work, setup, run, verification, profile: process.env.ZIFANG_MAC_NOTARY_PROFILE || 'zifang-notary',
    });
  } finally {
    await releaseLock.close();
    await fs.unlink(lock);
  }
}

console.log(JSON.stringify(local ? await buildMac() : await releaseMac()));

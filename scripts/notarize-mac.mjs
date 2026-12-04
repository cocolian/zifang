import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

const capture = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] };

export async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function readSubmission(dmg, receipt, notarytool) {
  let submission;
  try {
    submission = await fs.open(receipt, 'wx');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (submission) {
    try {
      console.log('Submitting the signed DMG to Apple: ' + dmg);
      notarytool(['submit', dmg, '--output-format', 'json'], {
        stdio: ['ignore', submission.fd, 'inherit'],
      });
      await submission.sync();
    } finally {
      await submission.close();
    }
  }
  try {
    const { id } = JSON.parse(await fs.readFile(receipt, 'utf8'));
    if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
      throw Error('Missing submission ID');
    }
    return id;
  } catch (error) {
    throw Error('Check notarytool history before retrying the incomplete submission at ' + receipt, { cause: error });
  }
}

async function publish(dmg, setup, build, run, verification) {
  const name = 'Zifang-' + build.version + '-mac-arm64-notarized.dmg';
  const stage = await fs.mkdtemp(path.join(setup, '.notarize-'));
  const stagedDmg = path.join(stage, name);
  const published = [];
  let attached = false;
  try {
    run('/usr/bin/ditto', ['--rsrc', '--extattr', dmg, stagedDmg]);
    run('/usr/bin/xcrun', ['stapler', 'staple', stagedDmg]);
    run('/usr/bin/xcrun', ['stapler', 'validate', stagedDmg]);
    run('/usr/bin/codesign', ['--verify', '--strict', ...verification, stagedDmg]);
    run('/usr/sbin/spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', '-vv', stagedDmg]);
    run('/usr/bin/hdiutil', ['verify', stagedDmg]);

    const mounted = path.join(stage, 'mounted');
    await fs.mkdir(mounted);
    run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mounted, stagedDmg]);
    attached = true;
    try {
      const app = path.join(mounted, 'Zifang.app');
      run('/usr/bin/codesign', ['--verify', '--deep', '--strict', ...verification, app]);
      run('/usr/sbin/spctl', ['--assess', '--type', 'execute', '-vv', app]);
      const info = path.join(app, 'Contents', 'Info.plist');
      const version = run('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', info], capture).trim();
      const id = run('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', info], capture).trim();
      if (version !== build.version || id !== 'cn.cocolian.zifang') {
        throw Error('The mounted DMG does not contain the expected Zifang version');
      }
      if (build.displayName) {
        const strings = path.join(app, 'Contents', 'Resources', 'en.lproj', 'InfoPlist.strings');
        const label = run('/usr/bin/plutil', ['-extract', 'CFBundleDisplayName', 'raw', '-o', '-', strings], capture).trim();
        if (label !== build.displayName) throw Error('The mounted application has an unexpected display name');
      }
    } finally {
      run('/usr/bin/hdiutil', ['detach', mounted]);
      attached = false;
    }

    const sha256 = await sha256File(stagedDmg);
    const release = { ...build, dmg: path.join(setup, name), sha256, validation: { ...build.validation, gatekeeper: true } };
    const manifest = path.join(stage, 'latest-build.json');
    await fs.writeFile(manifest, JSON.stringify(release, null, 2) + '\n');
    await fs.writeFile(stagedDmg + '.sha256', sha256 + '  ' + name + '\n');
    for (const file of [name, name + '.sha256']) {
      const destination = path.join(setup, file);
      await fs.link(path.join(stage, file), destination);
      published.push(destination);
    }
    await fs.rename(manifest, path.join(setup, 'latest-build.json'));
    return release;
  } catch (error) {
    for (const file of published) await fs.unlink(file);
    throw error;
  } finally {
    if (!attached) await fs.rm(stage, { recursive: true, force: true });
  }
}

export async function notarizeMac({ build, work, setup, profile, run, verification }) {
  if (await sha256File(build.dmg) !== build.sha256) throw Error('The signed DMG changed since the build');
  run('/usr/bin/codesign', ['--verify', '--strict', ...verification, build.dmg]);
  const notarytool = (args, options) => run('/usr/bin/xcrun', ['notarytool', ...args, '--keychain-profile', profile], options);
  const id = await readSubmission(build.dmg, path.join(work, 'notary-submission.json'), notarytool);
  console.log('Waiting for Apple notarization: ' + id);

  let status;
  try {
    status = JSON.parse(notarytool(['wait', id, '--timeout', '30m', '--output-format', 'json'], capture));
  } catch (error) {
    if (!error.stdout) throw error;
    status = JSON.parse(error.stdout);
  }
  if (status.id?.toLowerCase() !== id.toLowerCase() || !['Accepted', 'Invalid', 'Rejected'].includes(status.status)) {
    throw Error('Notarization is pending or could not be verified. Run the same build command to resume ' + id);
  }

  const log = JSON.parse(notarytool(['log', id], capture));
  const logPath = path.join(work, 'notary-log.json');
  await fs.writeFile(logPath, JSON.stringify(log, null, 2) + '\n');
  if (status.status !== 'Accepted' || log.status !== 'Accepted' ||
      log.jobId?.toLowerCase() !== id.toLowerCase() || log.sha256 !== build.sha256) {
    throw Error('Apple did not accept this exact installer. See ' + logPath);
  }
  if (log.issues?.length) console.warn('Apple reported warnings. See ' + logPath);
  return publish(build.dmg, setup, { ...build, notarized: true, notarizationId: id }, run, verification);
}

'use strict';

const assert = require('node:assert/strict');
const { copyFileSync, writeFileSync, writeSync } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const submissionId = '48aeb424-4c31-4449-aed4-5b63497a058b';

async function fixture(t) {
  const { notarizeMac, sha256File } = await import('../scripts/notarize-mac.mjs');
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'zifang-notary-test-'));
  t.after(() => fs.rm(work, { recursive: true, force: true }));
  const setup = path.join(work, 'setup');
  await fs.mkdir(setup);
  const manifest = path.join(setup, 'latest-build.json');
  const previous = '{"version":"0.1.17","notarized":true}\n';
  await fs.writeFile(manifest, previous);
  const dmg = path.join(work, 'signed.dmg');
  await fs.writeFile(dmg, 'signed installer');
  const build = { version: '0.1.18', displayName: 'Zifang 0.1.18', dmg, sha256: await sha256File(dmg), notarized: false };
  const calls = [];
  const options = { waitFailed: false, gatekeeperFailed: false, status: 'Accepted', digest: build.sha256, label: build.displayName };
  const run = (command, args, io) => {
    calls.push([command, ...args]);
    if (args[0] === 'notarytool') {
      assert.equal(args.at(-1), 'test-profile');
      if (args[1] === 'submit') writeSync(io.stdio[1], JSON.stringify({ id: submissionId }));
      if (args[1] === 'wait') {
        assert.equal(args[2], submissionId);
        if (options.waitFailed) {
          options.waitFailed = false;
          throw Error('Apple timed out');
        }
        return JSON.stringify({ id: submissionId, status: options.status });
      }
      if (args[1] === 'log') {
        return JSON.stringify({ jobId: submissionId, status: options.status, sha256: options.digest });
      }
    }
    if (command === '/usr/bin/ditto') copyFileSync(args.at(-2), args.at(-1));
    if (args[0] === 'stapler' && args[1] === 'staple') writeFileSync(args[2], 'signed installer with ticket');
    if (command === '/usr/sbin/spctl' && args.includes('execute') && options.gatekeeperFailed) {
      throw Error('Gatekeeper rejected the application');
    }
    if (command === '/usr/bin/plutil') return options.label;
    if (command === '/usr/libexec/PlistBuddy') {
      return args[1].includes('ShortVersionString') ? build.version : 'cn.cocolian.zifang';
    }
  };
  return {
    setup, manifest, previous, calls, options, sha256File,
    release: () => notarizeMac({ build, work, setup, profile: 'test-profile', run, verification: [] }),
  };
}

test('the release resumes the existing notarization after a timeout and publishes the stapled DMG', async t => {
  const f = await fixture(t);
  f.options.waitFailed = true;
  await assert.rejects(f.release, /Apple timed out/);
  assert.equal(await fs.readFile(f.manifest, 'utf8'), f.previous);
  assert.deepEqual(await fs.readdir(f.setup), ['latest-build.json']);

  const release = await f.release();
  assert.equal(f.calls.filter(call => call[2] === 'submit').length, 1);
  assert.equal(f.calls.filter(call => call[0] === '/usr/sbin/spctl').length, 2);
  assert.equal(release.notarizationId, submissionId);
  assert.equal(release.notarized, true);
  assert.equal(release.validation.gatekeeper, true);
  assert.deepEqual(JSON.parse(await fs.readFile(f.manifest, 'utf8')), release);
  assert.equal(await fs.readFile(release.dmg + '.sha256', 'utf8'), release.sha256 + '  ' + path.basename(release.dmg) + '\n');
  assert.equal(await fs.readFile(release.dmg, 'utf8'), 'signed installer with ticket');
  assert.equal(await f.sha256File(release.dmg), release.sha256);
});

test('the release keeps the previous manifest when Apple rejects the build or returns a different digest', async t => {
  for (const result of [{ status: 'Invalid' }, { digest: 'another installer' }]) {
    const f = await fixture(t);
    Object.assign(f.options, result);
    await assert.rejects(f.release, /Apple did not accept this exact installer/);
    assert.equal(await fs.readFile(f.manifest, 'utf8'), f.previous);
    assert.deepEqual(await fs.readdir(f.setup), ['latest-build.json']);
    assert.equal(f.calls.some(call => call[1] === 'stapler'), false);
  }
});

test('the release keeps the previous manifest and detaches the DMG when Gatekeeper rejects the app', async t => {
  const f = await fixture(t);
  f.options.gatekeeperFailed = true;
  await assert.rejects(f.release, /Gatekeeper rejected the application/);
  assert.equal(await fs.readFile(f.manifest, 'utf8'), f.previous);
  assert.deepEqual(await fs.readdir(f.setup), ['latest-build.json']);
  assert.ok(f.calls.some(call => call[0] === '/usr/bin/hdiutil' && call[1] === 'detach'));
});

test('the release requires the declared display name in the mounted application', async t => {
  const f = await fixture(t);
  f.options.label = 'Zifang';
  await assert.rejects(f.release, /unexpected display name/);
  assert.equal(await fs.readFile(f.manifest, 'utf8'), f.previous);
  assert.deepEqual(await fs.readdir(f.setup), ['latest-build.json']);
});

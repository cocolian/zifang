'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execute = promisify(execFile);

async function git(directory, ...args) {
  const { stdout } = await execute('/usr/bin/git', ['-C', directory, '-c', 'core.hooksPath=/dev/null', '-c',
    'core.fsmonitor=false', ...args], { timeout: 120000, maxBuffer: 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } });
  return stdout.trim();
}

class Worktrees {
  constructor(profile, state, inUse) {
    this.defaultRoot = path.join(profile, 'worktrees');
    this.state = state;
    this.inUse = inUse;
  }

  index() { return this.state.state.worktrees; }

  item(id) {
    const item = this.index().find(item => item.id === id);
    if (!item) throw Error('找不到受管工作树');
    return item;
  }

  async create(folder) {
    if (this.index().length >= 100) throw Error('受管工作树已达到上限');
    const repo = await fs.realpath(await git(folder, 'rev-parse', '--show-toplevel'));
    const options = this.state.state.preferences.worktrees;
    const root = options.root || this.defaultRoot;
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const base = await fs.realpath(root);
    if (base === repo || base.startsWith(repo + path.sep)) throw Error('工作树根目录应位于源仓库之外');
    if (options.fetch) await git(repo, 'fetch', '--no-recurse-submodules');
    const commit = await git(repo, 'rev-parse', '--verify', 'HEAD^{commit}');
    const name = path.basename(repo);
    const id = randomUUID();
    const directory = path.join(base, name.slice(0, 48) + '-' + id.slice(0, 10));
    await git(repo, 'worktree', 'add', '--detach', '--', directory, commit);
    const item = { id, name, repo, directory, commit, at: Date.now() };
    try { this.state.persist({ worktrees: [item, ...this.index()] }); }
    catch (error) {
      await git(repo, 'worktree', 'remove', '--', directory).catch(() => {});
      throw error;
    }
    if (options.cleanup) {
      for (const old of this.index().slice(options.limit)) await this.remove(old.id).catch(() => {});
    }
    return item;
  }

  async remove(id) {
    const item = this.item(id);
    if (this.inUse(item.directory)) throw Error('工作树已关联子房会话');
    if (await fs.realpath(item.directory) !== item.directory || !await fs.stat(item.directory).then(stat => stat.isDirectory())) {
      throw Error('工作树目录已移动');
    }
    if (await git(item.directory, 'status', '--porcelain', '--untracked-files=all', '--ignored') ||
      await git(item.directory, 'rev-parse', '--verify', 'HEAD^{commit}') !== item.commit) {
      throw Error('工作树存在变更、额外文件或新提交');
    }
    await git(item.repo, 'worktree', 'remove', '--', item.directory);
    this.state.persist({ worktrees: this.index().filter(item => item.id !== id) });
  }
}

module.exports = { Worktrees };

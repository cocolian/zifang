'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const extensions = new Set(['.docx', '.xlsx', '.pptx', '.pdf', '.txt', '.md', '.csv']);
const maxFileBytes = 32 * 1024 * 1024;
const maxDepth = 8;
const maxScanEntries = 5000;
const maxRelativeBytes = 1000;

function visibleSegment(segment) {
  return !!segment && !segment.startsWith('.') && !/[\\/:\u0000-\u001f]/.test(segment) &&
    Buffer.byteLength(segment) <= 240;
}

function relativeParts(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > maxRelativeBytes) {
    throw Error('请使用任务目录内的相对路径');
  }
  const parts = value.split('/');
  if (!parts.every(visibleSegment)) throw Error('请使用任务目录内的相对路径');
  return parts;
}

function sameIdentity(a, b) { return a.dev === b.dev && a.ino === b.ino; }

function officeName(name) {
  if (typeof name !== 'string' || !name || /^\./.test(name) || /[\\/:\u0000-\u001f]/.test(name) ||
      Buffer.byteLength(name) > 240 || !extensions.has(path.extname(name).toLowerCase())) {
    throw Error('请使用任务目录内的办公文件名');
  }
  return name;
}

async function openWorkspace(directory, signal, identity, { includeSubdirectories = false } = {}) {
  const initial = await fs.lstat(directory);
  if (!initial.isDirectory() || await fs.realpath(directory) !== directory ||
      (identity && (identity.dev !== initial.dev || identity.ino !== initial.ino))) {
    throw Error('任务目录已移动，请重新选择');
  }

  async function check() {
    signal.throwIfAborted();
    const current = await fs.lstat(directory);
    if (!current.isDirectory() || current.dev !== initial.dev || current.ino !== initial.ino ||
        await fs.realpath(directory) !== directory) throw Error('任务目录已移动，请重新选择');
    signal.throwIfAborted();
  }

  function folderParts(parts) {
    if (parts.length && includeSubdirectories !== true) throw Error('当前任务未授权读取任务目录内的子目录');
    if (parts.length > maxDepth) throw Error('办公任务最多读取 8 层子目录');
    return parts;
  }

  async function snapshot(parts) {
    await check();
    const chain = [];
    let location = directory;
    for (const part of parts) {
      signal.throwIfAborted();
      location = path.join(location, part);
      const stat = await fs.lstat(location);
      if (!stat.isDirectory() || await fs.realpath(location) !== location) {
        throw Error('请选择任务目录内的普通子目录，不支持符号链接');
      }
      chain.push({ location, stat });
    }
    return { location, chain };
  }

  async function recheck(chain) {
    await check();
    for (const { location, stat } of chain) {
      const current = await fs.lstat(location);
      if (!current.isDirectory() || !sameIdentity(current, stat) || await fs.realpath(location) !== location) {
        throw Error('子目录已移动，请重新选择');
      }
    }
    signal.throwIfAborted();
  }

  return {
    async list(offset = 0, subdirectory) {
      const base = subdirectory === undefined ? [] : folderParts(relativeParts(subdirectory));
      const files = [];
      let scanned = 0;
      let truncated = false;
      const queue = [base];
      for (let index = 0; index < queue.length && scanned < maxScanEntries; index++) {
        const parts = queue[index];
        try {
          const { location, chain } = await snapshot(parts);
          const candidates = [];
          const folders = [];
          const entries = await fs.opendir(location);
          for await (const entry of entries) {
            signal.throwIfAborted();
            if (++scanned > maxScanEntries) { truncated = true; break; }
            if (!visibleSegment(entry.name)) continue;
            const child = [...parts, entry.name];
            const relative = child.join('/');
            if (Buffer.byteLength(relative) > maxRelativeBytes) continue;
            if (entry.isFile() && extensions.has(path.extname(entry.name).toLowerCase())) candidates.push(relative);
            if (entry.isDirectory() && includeSubdirectories === true) {
              if (child.length <= maxDepth) folders.push(child);
              else truncated = true;
            }
          }
          await recheck(chain);
          files.push(...candidates);
          queue.push(...folders);
          if (scanned >= maxScanEntries && index + 1 < queue.length) truncated = true;
        } catch (error) {
          if (!index || signal.aborted) throw error;
          // Re-check the root before returning anything if a descendant became inaccessible.
          await check();
          truncated = true;
        }
      }
      await check();
      files.sort();
      const end = offset + 80;
      return { files: files.slice(offset, end), total: files.length, nextOffset: end < files.length ? end : null,
        ...(truncated ? { truncated: true } : {}) };
    },
    async read(name) {
      const parts = relativeParts(name);
      const basename = officeName(parts.pop());
      const { location: parent, chain } = await snapshot(folderParts(parts));
      const location = path.join(parent, basename);
      const expected = await fs.lstat(location);
      if (!expected.isFile() || expected.nlink !== 1 || await fs.realpath(location) !== location) {
        throw Error('请选择任务目录内的普通独立文件');
      }
      await recheck(chain);
      const file = await fs.open(location, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        await recheck(chain);
        const stat = await file.stat();
        if (!stat.isFile() || stat.nlink !== 1 || !sameIdentity(stat, expected)) {
          throw Error('文件已移动，或不是任务目录内的普通独立文件');
        }
        if (stat.size > maxFileBytes) throw Error('单个办公文件大小上限为 32 MiB');
        const bytes = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < bytes.length) {
          signal.throwIfAborted();
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        const after = await file.stat();
        if (offset !== bytes.length || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs) {
          throw Error('文件在读取期间发生变化，请保存后重试');
        }
        await recheck(chain);
        const current = await fs.lstat(location);
        if (!current.isFile() || current.nlink !== 1 || !sameIdentity(current, stat) ||
            await fs.realpath(location) !== location) throw Error('文件已移动，请重试');
        signal.throwIfAborted();
        return bytes;
      } finally {
        await file.close();
      }
    },
    async save(name, bytes) {
      const target = path.join(directory, officeName(name));
      if (bytes.length > maxFileBytes) throw Error('单个成品文件大小上限为 32 MiB');
      await check();
      const temp = path.join(directory, '.zifang-' + randomUUID() + '.tmp');
      try {
        await fs.writeFile(temp, bytes, { flag: 'wx', mode: 0o600, signal });
        await check();
        // Publish the fully written file without replacing an existing destination.
        await fs.link(temp, target);
        return name;
      } finally {
        await fs.unlink(temp).catch(() => {});
      }
    },
  };
}

module.exports = { openWorkspace, officeName, extensions };

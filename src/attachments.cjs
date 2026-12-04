'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { officeName, openWorkspace } = require('./office/workspace.cjs');

const maximum = 12;

async function storageRoot(storage) {
  await fs.mkdir(storage, { recursive: true, mode: 0o700 });
  return fs.realpath(storage);
}

async function managedDirectory(storage, session) {
  if (session.workspaceKind !== 'attachments' || path.dirname(session.workspace) !== storage ||
      await fs.realpath(session.workspace) !== session.workspace) throw Error('找不到附件的本地目录');
  return session.workspace;
}

function selectedNames(paths, existing = 0) {
  if (!paths.length || paths.length + existing > maximum) {
    throw Error('每个会话最多添加 12 个办公文件');
  }
  const names = paths.map(file => officeName(path.basename(file)));
  if (new Set(names.map(name => name.normalize('NFC').toLowerCase())).size !== names.length) {
    throw Error('所选文件有同名项，请改名后分别添加');
  }
  return names;
}

async function copyFiles(directory, paths, names, written, files) {
  const signal = AbortSignal.timeout(60000);
  const destination = await openWorkspace(directory, signal);
  for (const [index, source] of paths.entries()) {
    const sourceDirectory = await fs.realpath(path.dirname(source));
    const reader = await openWorkspace(sourceDirectory, signal);
    const name = names[index];
    try {
      const bytes = await reader.read(name);
      written.push(await destination.save(name, bytes));
      if (files) files.push({ name, sha256: createHash('sha256').update(bytes).digest('hex') });
    } catch (error) {
      if (error.code === 'EEXIST') throw Error('此任务已有同名文件，请改名后添加');
      throw error;
    }
  }
}

async function addFiles(runtime, storage, sessionId, paths, { projectId } = {}) {
  const current = sessionId ? runtime.session(sessionId) : null;
  const reusable = current?.mode === 'task' && !current.archived &&
    (!current.workspace || current.workspaceKind === 'attachments') ? current : null;
  if (reusable) runtime.editableTask(reusable);
  const names = selectedNames(paths, reusable?.attachments?.length);
  const root = await storageRoot(storage);
  const existing = Boolean(reusable?.workspace);
  const directory = existing ? await managedDirectory(root, reusable) : await fs.mkdtemp(path.join(root, 'task-'));
  const written = [];
  try {
    await copyFiles(directory, paths, names, written);
    return runtime.attachFiles(reusable?.id, directory, written, projectId);
  } catch (error) {
    // These names were exclusively created by this transaction.
    await Promise.allSettled(written.map(name => fs.unlink(path.join(directory, name))));
    if (!existing) await fs.rmdir(directory).catch(() => {});
    throw error;
  }
}

async function stageReplayFiles(storage, paths) {
  const names = selectedNames(paths);
  const directory = await fs.mkdtemp(path.join(await storageRoot(storage), 'office-'));
  const files = [];
  try {
    const { dev, ino } = await fs.lstat(directory);
    await copyFiles(directory, paths, names, [], files);
    return { directory, files, identity: { dev, ino } };
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

async function detachFile(runtime, storage, sessionId, file) {
  const session = runtime.session(sessionId);
  runtime.editableTask(session);
  if (!session.attachments?.includes(file)) throw Error('找不到附件');
  const directory = await managedDirectory(await storageRoot(storage), session);
  const source = path.join(directory, officeName(file));
  const temporary = path.join(directory, '.zifang-detach-' + randomUUID());
  const moved = await fs.rename(source, temporary).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  let next;
  try {
    next = runtime.detachFile(sessionId, file);
  } catch (error) {
    if (moved) await fs.rename(temporary, source);
    throw error;
  }
  if (moved) await fs.unlink(temporary).catch(() => {});
  return next;
}

module.exports = { addFiles, detachFile, selectedNames, stageReplayFiles };

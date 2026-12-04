'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const methods = [
  'getState', 'createSession', 'selectSession', 'updateSession', 'deleteSession',
  'sendMessage', 'stop', 'approve', 'chooseWorkspace', 'addAttachments', 'removeAttachment',
  'saveSettings', 'exportDocx', 'revealArtifact', 'copyText', 'openLink',
  'imageRoute', 'startImage', 'previewImage',
  'importReplay', 'replayIndex', 'replayThread', 'replayPreview', 'startReplay', 'stopReplay', 'saveReplay',
  'migrationIndex', 'selectMigrationFiles', 'selectMigrationCli', 'discoverMigrationCodex', 'commitMigration',
  'openMigrationItem', 'executeMigrationTool', 'enableMigrationSchedule',
  'updateProject', 'chooseProjectDirectory', 'changeProjectFiles', 'revealProjectFile', 'startProjectSession', 'moveSessionProject',
  'clientSettings', 'updateClientSettings', 'clearClientMemory', 'clearModelKeys',
  'migrationDashboard', 'discoverMigrationSource', 'updateMigrationSync', 'removeMigrationSource', 'refreshMigration',
  'inspectMigrationItem', 'applyMigratedSetting', 'updateMigratedTool', 'reviewMigrationHook',
  'saveModelProfile', 'importModelProfiles', 'removeModelProfile', 'useModelProfile', 'listProfileModels',
  'chooseSettingsFolder', 'changeLocalBridge', 'copyBridgeToken', 'createManagedWorktree',
  'removeManagedWorktree', 'openManagedWorktree', 'revealManagedWorktree',
  'replayBatchPlan', 'startReplayBatch', 'revealReplayBatch', 'startOfficeReplay', 'revealOfficeReplay',
  'hasLocalResearch', 'startResearch', 'startResearchReplay',
  'computerStatus', 'openComputerPrivacy', 'startComputer', 'startTask',
];
const api = Object.fromEntries(methods.map(name => [name, args => ipcRenderer.invoke('zifang:' + name, args)]));
api.onEvent = callback => {
  const listener = (_, event) => callback(event);
  ipcRenderer.on('zifang:event', listener);
  return () => ipcRenderer.removeListener('zifang:event', listener);
};
contextBridge.exposeInMainWorld('zifang', api);

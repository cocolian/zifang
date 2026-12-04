'use strict';
const fs=require('node:fs');const path=require('node:path');const {randomUUID}=require('node:crypto');const {Harness}=require('./harness.cjs');const {EmbeddedEngine}=require('./embedded-engine.cjs');
const { defaultSettings, modelSettings } = require('./model-settings.cjs');
const { planResearch } = require('./research.cjs');

const titles = {chat:'新对话',task:'新任务',computer:'新电脑操作',image:'新图片',research:'新检索'};

function newSession(mode) {
  if (!Object.hasOwn(titles, mode)) throw Error('模式无效');
  return { id: randomUUID(), title: titles[mode], mode, workspace: '', messages: [], events: [],
    approval: null, status: 'idle', updatedAt: Date.now() };
}

class Runtime{
 #legacySettings;
 #savingSettings = false;
 #settingsError = '';
 #settingsPersisted = false;
 constructor({ file, settingsStore, preferences, resolveModel, findProject = () => undefined, importedSkills = () => [], emit = () => {}, fetcher = fetch }) {
  this.file = file;
  this.imageDirectory = path.join(path.dirname(file), 'images');
  this.settingsStore = settingsStore;
  this.emit = emit;
  this.preferences = preferences;
  this.resolveModel = resolveModel;
  this.findProject = findProject;
  this.importedSkills = importedSkills;
  this.harness = new Harness({ fetcher, engine: new EmbeddedEngine() });
  this.engineStatus = { ready: false, taskEnabled: false };
  this.taskVerified = false;
  this.runs = new Map();
  const { settings, ...sessions } = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : {};
  this.state = { sessions: [], activeSessionId: null, ...sessions, settings: { ...defaultSettings } };
  if (settings) {
   try {
    this.#legacySettings = modelSettings(settings);
    if (!settingsStore) this.state.settings = this.#legacySettings;
   } catch {
    this.#settingsError = '旧模型配置无效，请重新设置';
   }
  }
  for (const session of this.state.sessions) {
   if (['running', 'waiting', 'stopping'].includes(session.status)) {
    session.status = 'interrupted';
    session.events.push({ text: '上次执行被中断；不会自动重试或重复写入。' });
   }
   session.approval = null;
  }
 }
 public() {
  return structuredClone({ ...this.state, tools: this.preferences?.state.preferences.tools || {}, engine: this.engineStatus, settings: {
   ...this.state.settings, hasApiKey: this.harness.hasApiKey, hasImageApiKey: this.harness.hasImageApiKey,
   persisted: this.#settingsPersisted, storageError: this.#settingsError, taskVerified: this.taskVerified,
  } });
 }
 async restoreSettings() {
  if (!this.settingsStore) return;
  const legacy = this.#legacySettings;
  try {
   const stored = await this.settingsStore.load();
   if (stored) {
    const next = modelSettings(stored.settings);
    this.harness.configure(next, stored.credentials);
    this.state.settings = next;
    this.#settingsPersisted = true;
    if (stored.shouldReEncrypt) await this.settingsStore.save(next, stored.credentials).catch(() => {});
   } else if (legacy && (legacy.model || legacy.image || legacy.baseUrl !== defaultSettings.baseUrl)) {
    await this.settingsStore.save(legacy, {});
    this.state.settings = legacy;
    this.#settingsPersisted = true;
   }
   if (stored) this.#settingsError = '';
   if (legacy) this.removeLegacySettings();
  } catch {
   this.#settingsError = '无法读取或迁移加密配置。解锁登录钥匙串后重新打开子房，或重新填写模型配置。';
  }
 }
 async initializeEngine(directory){try{this.engineStatus={ready:true,...await this.harness.initializeEngine(directory)};}catch(e){this.engineStatus={ready:false,taskEnabled:false,error:e.message};}this.taskVerified=this.engineStatus.taskEnabled;return this.public();}
 persist() {
  const { settings, ...history } = this.state;
  if (this.#legacySettings) history.settings = this.#legacySettings;
  fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
  const temporary = this.file + '.' + randomUUID() + '.tmp';
  try {
   fs.writeFileSync(temporary, JSON.stringify(history), { flag: 'wx', mode: 0o600 });
   fs.renameSync(temporary, this.file);
  } finally {
   fs.rmSync(temporary, { force: true });
  }
 }
 removeLegacySettings() {
  this.#legacySettings = undefined;
  try { this.persist(); } catch {
   this.#settingsError = '加密配置已保存，旧会话文件未能更新。请检查本机目录权限。';
  }
 }
 publish() {
  const state = this.public();
  this.emit({ type: 'state', state });
  return state;
 }
 changed() { this.persist(); return this.publish(); }
 session(id){const s=this.state.sessions.find(x=>x.id===id);if(!s)throw Error('找不到会话');return s;}
 createSession({mode}, { modelProfile, select = true, projectId } = {}){
  const session = newSession(mode);
  if (modelProfile) session.modelProfile = modelProfile;
  if (projectId) session.projectId = projectId;
  return this.persistSession(null, session, select ? session.id : this.state.activeSessionId);
 }
 moveSessionProject({ id, projectId }) {
  const previous = this.session(id);
  if (previous.archived || this.runs.has(id)) throw Error('请先恢复或停止此会话');
  if (projectId !== null && !this.findProject(projectId)) throw Error('找不到项目');
  const next = { ...previous, projectId: projectId || undefined };
  return this.persistSession(previous, next, this.state.activeSessionId);
 }
 openImported({ id, title, projectId, messages = [] }, select = true) {
  const existing = id && this.state.sessions.find(session => session.importedId === id && !session.archived);
  if (existing) {
   const activeId = select ? existing.id : this.state.activeSessionId;
   if (!existing.messages.length && messages.length) {
    const session = { ...existing, messages: messages.map(message => ({ id: randomUUID(), role: message.role, text: message.text })) };
    return { sessionId: existing.id, state: this.persistSession(existing, session, activeId) };
   }
   return { sessionId: existing.id, state: select ? this.selectSession({ id: existing.id }) : this.public() };
  }
  const session = newSession('chat');
  session.title = title.slice(0, 120);
  session.titled = true;
  if (id) session.importedId = id;
  if (projectId) session.projectId = projectId;
  session.messages = messages.map(message => ({ id: randomUUID(), role: message.role, text: message.text }));
  return { sessionId: session.id, state: this.persistSession(null, session, select ? session.id : this.state.activeSessionId) };
 }
 selectSession({id}){this.session(id);this.state.activeSessionId=id;return this.changed();}
 updateSession({ id, title, pinned, archived }) {
  const session = this.session(id);
  if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.trim().length > 120)) {
    throw Error('会话名称须为 1–120 字符');
  }
  if ((pinned !== undefined && typeof pinned !== 'boolean') || (archived !== undefined && typeof archived !== 'boolean')) {
    throw Error('会话选项无效');
  }
  if (archived && this.runs.has(id)) throw Error('请先停止此会话');
  if (title !== undefined) {
    session.title = title.trim();
    session.titled = true;
  }
  if (pinned !== undefined) session.pinned = pinned;
  if (archived !== undefined) session.archived = archived;
  if (archived && this.state.activeSessionId === id) this.selectRecent();
  return this.changed();
 }
 selectRecent() {
  this.state.activeSessionId = this.state.sessions.find(session => !session.archived)?.id ?? null;
 }
 deleteSession({ id }) {
  this.session(id);
  if (this.runs.has(id)) throw Error('请先停止此会话');
  this.state.sessions = this.state.sessions.filter(session => session.id !== id);
  if (this.state.activeSessionId === id) this.selectRecent();
  return this.changed();
 }
 saveSettings(input) {
  if (this.runs.size || this.#savingSettings) throw Error('请先等待当前任务或模型设置保存完成');
  const next = modelSettings(input, this.state.settings);
  if (!this.settingsStore) {
   this.harness.configure(next, input);
   this.state.settings = next;
   return this.publish();
  }
  if (this.#settingsError && !this.#settingsPersisted && !next.model && !next.image) {
   throw Error('请重新填写模型名称再保存');
  }
  this.#savingSettings = true;
  return this.saveEncryptedSettings(next, input).finally(() => { this.#savingSettings = false; });
 }
 async saveEncryptedSettings(next, input) {
  await this.harness.configure(next, input, async credentials => {
   try { await this.settingsStore.save(next, credentials); }
   catch { throw Error('无法保存加密配置，请检查登录钥匙串与应用数据目录'); }
  });
  this.state.settings = next;
  this.#settingsPersisted = true;
  this.#settingsError = '';
  if (this.#legacySettings) this.removeLegacySettings();
  return this.publish();
 }
 editableTask(session) {
  if (session.mode !== 'task' || session.archived || this.runs.has(session.id)) throw Error('当前会话不可更改资料');
 }
 setWorkspace(id, dir, projectId) {
  const previous = id ? this.session(id) : null;
  if (previous) this.editableTask(previous);
  const directory = fs.realpathSync(dir);
  if (!fs.statSync(directory).isDirectory()) throw Error('请选择文件夹');
  const session = { ...(previous ?? newSession('task')), workspace: directory };
  if (projectId) session.projectId = projectId;
  delete session.workspaceKind;
  delete session.attachments;
  return this.persistSession(previous, session, previous ? this.state.activeSessionId : session.id);
 }
 persistSession(previous, session, activeSessionId) {
  const state = this.state;
  const sessions = previous ? state.sessions.map(item => item === previous ? session : item) : [session, ...state.sessions];
  this.state = { ...state, sessions, activeSessionId };
  try {
    return this.changed();
  } catch (error) {
    this.state = state;
    throw error;
  }
 }
 attachFiles(id, directory, files, projectId) {
  const previous = id ? this.session(id) : null;
  if (previous) {
    this.editableTask(previous);
    if (previous.workspace && (previous.workspaceKind !== 'attachments' || previous.workspace !== directory)) {
      throw Error('任务资料在复制期间发生变化');
    }
  }
  const session = { ...(previous ?? newSession('task')), workspace: directory, workspaceKind: 'attachments',
    attachments: [...(previous?.attachments ?? []), ...files], updatedAt: Date.now() };
  if (projectId) session.projectId = projectId;
  return this.persistSession(previous, session, session.id);
 }
 detachFile(id, file) {
  const previous = this.session(id);
  this.editableTask(previous);
  if (previous.workspaceKind !== 'attachments' || !previous.attachments?.includes(file)) throw Error('找不到附件');
  const session = { ...previous, attachments: previous.attachments.filter(name => name !== file) };
  return this.persistSession(previous, session, this.state.activeSessionId);
 }
 enabled(name) { return this.preferences?.enabled(name) !== false; }

 modelFor(session) {
  if (!session.modelProfile) return { harness: this.harness, settings: this.state.settings, modelRef: this.state.settings };
  const profile = this.resolveModel?.(session.modelProfile);
  if (!profile) throw Error('此会话使用的模型配置已移除');
  const { apiKey, ...settings } = profile;
  const harness = new Harness({ fetcher: this.harness.fetch });
  harness.configure(settings, { apiKey });
  return { harness, settings, modelRef: profile };
 }

 executionPreferences(session) {
  const preferences = this.preferences?.context();
  const instructions = this.findProject(session?.projectId)?.projectOptions?.instructions;
  const personal = instructions ? { ...preferences, instructions } : preferences;
  return { personal, allowedTools: { ...this.preferences?.state.preferences.tools },
    importedSkills: this.importedSkills() };
 }

 validateTurn(s,text,task){
  if(this.#savingSettings)throw Error('请先等待模型设置保存完成');
  if(s.archived)throw Error('请先恢复此会话');
  if(this.runs.has(s.id))throw Error('该会话正在执行');
  if(typeof text!=='string'||!text.trim()||text.length>40000)throw Error('请输入 1–40000 字符');
  const model = this.modelFor(s);
  const extra = this.executionPreferences(s);
  const { research } = model.harness.prepareTurn({ mode: s.mode, messages: [...s.messages, { role: 'user', text }],
   config: model.settings, task, ...extra });
  return { ...model, ...extra, research: !!research, researchPlan: research };
 }
 sendMessage({sessionId,text}){
  const s=this.session(sessionId);
  if(s.mode==='computer')throw Error('请通过电脑操作入口确认本次授权');
  if(s.mode==='image')throw Error('请通过图片入口开始任务');
  if(s.mode==='research')throw Error('请通过联网检索入口开始');
  return this.startTurn(s,text,this.validateTurn(s,text));
 }
 prepareTask({sessionId,text,includeSubdirectories=false}){
  const s=this.session(sessionId);
  if(s.mode!=='task'||!s.workspace)throw Error('请先为办公任务选择目录');
  const stat=fs.lstatSync(s.workspace);
  if(!stat.isDirectory()||fs.realpathSync(s.workspace)!==s.workspace)throw Error('任务目录已移动，请重新选择');
  const materialCount = s.attachments?.length ?? 0;
  const task={directory:s.workspace,identity:{dev:stat.dev,ino:stat.ino},hasMaterials:materialCount > 0,materialCount,
   includeSubdirectories:includeSubdirectories===true && s.workspaceKind!=='attachments'};
  const execution = this.validateTurn(s,text,task);
  return { task, execution, research: execution.researchPlan, settings: execution.settings, text, messageCount: s.messages.length };
 }
 startTask(input,approval){
  const current=this.prepareTask(input);
  if(approval?.execution?.modelRef!==current.execution.modelRef||approval.text!==current.text||approval.messageCount!==current.messageCount||
     approval.task.directory!==current.task.directory||approval.task.identity.dev!==current.task.identity.dev||
     approval.task.identity.ino!==current.task.identity.ino||approval.task.materialCount!==current.task.materialCount||
     approval.task.includeSubdirectories!==current.task.includeSubdirectories)throw Error('办公任务授权已失效，请重新确认');
  return this.startTurn(this.session(input.sessionId),input.text,{ ...current.execution, task: current.task });
 }
 prepareComputer({sessionId,text}){
  if (!this.enabled('computer')) throw Error('电脑操作已在工具设置中关闭');
  const s=this.session(sessionId);
  if(s.mode!=='computer')throw Error('当前会话不是电脑操作');
  if([...this.runs.values()].some(run=>run.desktop))throw Error('已有电脑操作在运行');
  this.validateTurn(s,text);
  return this.state.settings;
 }
 startComputer(input,desktop,settings){
  if(this.prepareComputer(input)!==settings||!desktop)throw Error('电脑操作授权已失效');
  const session = this.session(input.sessionId);
  return this.startTurn(session,input.text,{desktop, ...this.executionPreferences(session)});
 }
 prepareImage({ sessionId, text }) {
  if (!this.enabled('image')) throw Error('图片生成已在工具设置中关闭');
  const session = this.session(sessionId);
  if (session.mode !== 'image' || session.archived || this.runs.has(sessionId) || this.#savingSettings) {
   throw Error('当前会话不能生成图片');
  }
  if (typeof text !== 'string' || !text.trim() || text.length > 32000) throw Error('请输入 1–32000 字符的图片描述');
  const settings = this.state.settings;
  return { settings, plan: this.harness.prepareImage({ text, config: settings }), text, messageCount: session.messages.length };
 }
 startImage(input, approval) {
  const current = this.prepareImage(input);
  if (approval?.settings !== current.settings || approval.text !== current.text ||
      approval.messageCount !== current.messageCount) throw Error('图片设置或输入已更改，请重新开始');
  return this.startTurn(this.session(input.sessionId), input.text);
 }
 prepareResearch({ sessionId, text }) {
  if (!this.enabled('research')) throw Error('联网检索已在工具设置中关闭');
  const session = this.session(sessionId);
  if (session.mode !== 'research' || session.archived || this.runs.has(sessionId) || this.#savingSettings) {
   throw Error('当前会话不能开始联网检索');
  }
  if (typeof text !== 'string' || !text.trim() || text.length > 40000) throw Error('请输入 1–40000 字符');
  return { plan: planResearch(text), text, messageCount: session.messages.length };
 }
 startResearch(input, approval) {
  const current = this.prepareResearch(input);
  if (approval?.text !== current.text || approval.messageCount !== current.messageCount) {
   throw Error('检索输入已更改，请重新开始');
  }
  return this.startTurn(this.session(input.sessionId), input.text);
 }
 imageLocation(artifact) {
  if (artifact?.kind !== 'image' || typeof artifact.id !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(artifact.id)) throw Error('找不到生成的图片');
  return path.join(this.imageDirectory, '子房图片-' + artifact.id + '.png');
 }
 async saveImage(session, bytes, signal) {
  const id = randomUUID();
  const image = { id, name: '子房图片-' + id + '.png', kind: 'image' };
  await fs.promises.mkdir(this.imageDirectory, { recursive: true, mode: 0o700 });
  const location = this.imageLocation(image);
  const temporary = location + '.tmp';
  try {
   await fs.promises.writeFile(temporary, bytes, { flag: 'wx', mode: 0o600, signal });
   signal.throwIfAborted();
   await fs.promises.rename(temporary, location);
   (session.artifacts ??= []).push(image);
  } finally {
   await fs.promises.unlink(temporary).catch(() => {});
  }
 }
 startTurn(s,text,context={}){
  if (!s.messages.length && !s.titled) s.title=text.replace(/\s+/g,' ').trim().slice(0,48);
  s.updatedAt = Date.now();
  s.messages.push({id:randomUUID(),role:'user',text});
  const answer={id:randomUUID(),role:'assistant',text:''};
  s.messages.push(answer);
  s.status='running';
  const run={controller:new AbortController(),answer,image:s.mode==='image',research:s.mode==='research',...context};
  this.runs.set(s.id,run);
  this.changed();
  run.done=this.execute(s,run).catch(error=>{
   s.status=run.controller.signal.aborted?'interrupted':'error';
   s.events.push({text:run.controller.signal.aborted?'本次操作已停止。':error.message});
  }).finally(()=>{
   this.runs.delete(s.id);
   s.approval=null;
   this.changed();
   this.emit({ type: 'turn-finished', sessionId: s.id, status: s.status });
  });
  return this.public();
 }
 async execute(s,run){
 const report=text=>{s.events.push({text,messageId:run.answer.id});this.changed();};
 const artifact=name=>{
  (s.artifacts??=[]).push({id:randomUUID(),name,directory:run.task.directory});
  report('已生成 '+name);
 };
 for await(const event of (run.harness || this.harness).run({
  mode:s.mode,messages:s.messages.filter(m=>m.id!==run.answer.id),config:run.settings || this.state.settings,
  personal: run.personal, allowedTools: run.allowedTools, importedSkills: run.importedSkills,
  signal:run.controller.signal,desktop:run.desktop,task:run.task,report,artifact,
 })){
  if(event.type==='text')run.answer.text+=event.text;
  if(event.type==='usage')s.usage=event.usage;
  if(event.type==='image'){
   await this.saveImage(s,event.bytes,run.controller.signal);
   report('已保存图片');
   continue;
  }
  if(event.type==='research')run.answer.evidence=event.evidence;
  this.changed();
 }
 run.controller.signal.throwIfAborted();
 s.status='completed';
 try { this.preferences?.remember(s.messages.at(-2)?.text, s.mode); } catch { /* A local preference failure does not invalidate a completed reply. */ }
 }
 async stop({sessionId}){const s=this.session(sessionId),r=this.runs.get(sessionId);if(!r)return this.public();s.status='stopping';const state=this.changed();r.controller.abort();return state;}
 async approve(){throw Error('审批已失效：办公任务在开始前确认目录授权');}
}
module.exports={Runtime};

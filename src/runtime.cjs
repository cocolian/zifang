'use strict';
const fs=require('node:fs');const path=require('node:path');const {randomUUID}=require('node:crypto');const {Harness}=require('./harness.cjs');const {EmbeddedEngine}=require('./embedded-engine.cjs');
class Runtime{
 constructor({file,emit=()=>{},fetcher=fetch}){this.file=file;this.emit=emit;this.harness=new Harness({fetcher,engine:new EmbeddedEngine()});this.engineStatus={ready:false,taskEnabled:false};this.taskVerified=false;this.runs=new Map();this.state={sessions:[],activeSessionId:null,settings:{baseUrl:'https://api.openai.com/v1',model:''}};if(fs.existsSync(file)){this.state=JSON.parse(fs.readFileSync(file));for(const s of this.state.sessions){if(['running','waiting','stopping'].includes(s.status)){s.status='interrupted';s.events.push({text:'上次执行被中断；不会自动重试或重复写入。'});}s.approval=null;}}}
 public(){return structuredClone({...this.state,engine:this.engineStatus,settings:{...this.state.settings,hasApiKey:this.harness.hasApiKey,taskVerified:this.taskVerified}});}
 async initializeEngine(directory){try{this.engineStatus={ready:true,...await this.harness.initializeEngine(directory)};}catch(e){this.engineStatus={ready:false,taskEnabled:false,error:e.message};}return this.public();}
 changed(){fs.mkdirSync(path.dirname(this.file),{recursive:true,mode:0o700});const tmp=this.file+'.tmp';fs.writeFileSync(tmp,JSON.stringify(this.state),{mode:0o600});fs.renameSync(tmp,this.file);this.emit({type:'state',state:this.public()});return this.public();}
 session(id){const s=this.state.sessions.find(x=>x.id===id);if(!s)throw Error('找不到会话');return s;}
 createSession({mode}){if(!['chat','task'].includes(mode))throw Error('模式无效');const s={id:randomUUID(),title:mode==='chat'?'新对话':'新任务',mode,workspace:'',messages:[],events:[],approval:null,status:'idle'};this.state.sessions.unshift(s);this.state.activeSessionId=s.id;return this.changed();}
 selectSession({id}){this.session(id);this.state.activeSessionId=id;return this.changed();}
 saveSettings(v){
 if(this.runs.size)throw Error('请先停止正在执行的任务再修改设置');
 const provider=v.provider??this.state.settings.provider??'custom';if(!['deepseek','custom'].includes(provider))throw Error('未知模型预设');
 const u=new URL(provider==='deepseek'?'https://api.deepseek.com':v.baseUrl||this.state.settings.baseUrl);
 if(u.protocol!=='https:'&&!(u.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(u.hostname)))throw Error('模型地址必须 HTTPS 或本机 HTTP');
 if(u.username||u.password||u.search||u.hash)throw Error('请勿将密钥放入地址');
 const baseUrl=u.href.replace(/\/$/,'');
 const next={provider,baseUrl,model:provider==='deepseek'?'deepseek-flash':String(v.model??this.state.settings.model).slice(0,200)};
 this.harness.configure(next,v);
 this.state.settings=next;return this.changed();
 }
 setWorkspace(id,dir){const s=this.session(id);if(s.mode!=='task'||this.runs.has(id))throw Error('当前会话不可更改目录');s.workspace=fs.realpathSync(dir);if(!fs.statSync(s.workspace).isDirectory())throw Error('请选择文件夹');return this.changed();}
 sendMessage({sessionId,text}){const s=this.session(sessionId);if(this.runs.has(s.id))throw Error('该会话正在执行');if(typeof text!=='string'||!text.trim()||text.length>40000)throw Error('请输入 1–40000 字符');this.harness.prepare({mode:s.mode,messages:[...s.messages,{role:'user',text}],config:this.state.settings});s.title=s.messages.length?s.title:text.slice(0,28);s.messages.push({id:randomUUID(),role:'user',text});const answer={id:randomUUID(),role:'assistant',text:''};s.messages.push(answer);s.status='running';const run={controller:new AbortController(),answer};this.runs.set(s.id,run);this.changed();this.execute(s,run).catch(e=>{s.status=run.controller.signal.aborted?'interrupted':'error';s.events.push({text:e.message});}).finally(()=>{this.runs.delete(s.id);s.approval=null;this.changed();});return this.public();}
 async execute(s,run){
 for await(const event of this.harness.run({mode:s.mode,messages:s.messages.filter(m=>m.id!==run.answer.id),config:this.state.settings,signal:run.controller.signal})){
  if(event.type==='text')run.answer.text+=event.text;
  if(event.type==='usage')s.usage=event.usage;
  this.changed();
 }
 s.status='completed';
 }
 async stop({sessionId}){const s=this.session(sessionId),r=this.runs.get(sessionId);if(!r)return this.public();s.status='stopping';this.changed();r.controller.abort();s.status='interrupted';return this.changed();}
 async approve(){throw Error('审批已失效：真实任务尚未开放');}
}
module.exports={Runtime};

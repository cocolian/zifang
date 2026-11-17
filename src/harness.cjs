'use strict';
const {sse}=require('./opencode.cjs');
const CHAT_SYSTEM='你是子房，一位中文优先的个人办公助手。当前为纯聊天模式，只能依据用户消息和对话历史回答。没有文件、Shell、浏览器或其他工具能力；不得声称已执行操作。遇到资料不足时说明不确定性。';
// The Harness owns prompt policy, role history, provider credentials and execution gates.
class Harness {
 #credential=null;
 constructor({fetcher=fetch,engine=null}={}){this.fetch=fetcher;this.engine=engine;}
 async initializeEngine(directory){if(!this.engine)throw Error('未配置进程内引擎');const status=await this.engine.open({directory});const session=await this.engine.createSession(directory);return {...status,sessionID:session.id,taskEnabled:false};}
 async close(){this.#credential=null;await this.engine?.close();}
 get hasApiKey(){return !!this.#credential;}
 configure(config,input={}){
  const identity=JSON.stringify([config.provider??'custom',config.baseUrl]);
  if(this.#credential?.identity!==identity||input.clearApiKey===true)this.#credential=null;
  if(typeof input.apiKey==='string'&&input.apiKey.trim())this.#credential={identity,value:input.apiKey.trim()};
 }
 prepare({mode,messages,config}){
  if(mode==='task')throw Error('安全门禁：进程内 OpenCode 隔离与文件执行尚未验收，真实任务关闭');
  if(mode!=='chat')throw Error('未知执行模式');
  const endpoint=new URL(config.baseUrl);if(endpoint.username||endpoint.password||endpoint.search||endpoint.hash||!(endpoint.protocol==='https:'||(endpoint.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname))))throw Error('模型地址必须 HTTPS 或本机 HTTP，且不能包含凭据、查询或片段');
  if(!config.model)throw Error('请先设置模型名称');
  if(config.provider==='deepseek'&&!this.hasApiKey)throw Error('请在模型与设置中输入本次 DeepSeek API Key');
  if(config.provider==='deepseek'&&(config.baseUrl!=='https://api.deepseek.com'||config.model!=='deepseek-flash'))throw Error('DeepSeek 官方预设不允许更改目的地');
  const history=messages.filter(m=>['user','assistant'].includes(m.role)&&typeof m.text==='string'&&m.text).map(m=>({role:m.role,content:m.text}));
  if(!history.length||history.at(-1).role!=='user')throw Error('消息历史必须以用户输入结束');
  const identity=JSON.stringify([config.provider??'custom',config.baseUrl]);
  const credential=this.#credential?.identity===identity?this.#credential.value:null;
  return {url:config.baseUrl+'/chat/completions',headers:{'content-type':'application/json',...(credential?{authorization:'Bearer '+credential}:{})},body:{model:config.model,stream:true,...(config.provider==='deepseek'?{thinking:{type:'disabled'}}:{}),messages:[{role:'system',content:CHAT_SYSTEM},...history]}};
 }
 async *run(input){
  const request=this.prepare(input);
  if(input.signal.aborted)throw Error('已中止');
  const r=await this.fetch(request.url,{method:'POST',headers:request.headers,body:JSON.stringify(request.body),signal:input.signal,redirect:'error'});
  if(!r.ok)throw Error(`模型服务 HTTP ${r.status}`);
  if(!r.headers.get('content-type')?.includes('text/event-stream'))throw Error('模型服务未返回 SSE 流');
  let finished=false;
  for await(const chunk of sse(r.body)){
   if(input.signal.aborted)throw Error('已中止');
   if(chunk.error)throw Error('模型服务返回错误');
   if(chunk.choices?.[0]?.finish_reason)finished=true;
   const text=chunk.choices?.[0]?.delta?.content;if(text)yield {type:'text',text};
   if(chunk.usage)yield {type:'usage',usage:chunk.usage};
  }
  if(!finished)throw Error('模型流提前断开，回复可能不完整');
 }
}
module.exports={Harness,CHAT_SYSTEM};

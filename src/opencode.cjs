'use strict';
const POLICY=[{action:'*',resource:'*',effect:'deny'},...['read','glob','grep'].map(action=>({action,resource:'*',effect:'ask'})),{action:'shell',resource:'*',effect:'deny'},{action:'external_directory',resource:'*',effect:'deny'},{action:'subagent',resource:'*',effect:'deny'},{action:'edit',resource:'*',effect:'deny'}];
function localURL(value){const u=new URL(value);if(u.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(u.hostname)||u.username||u.password)throw Error('OpenCode 仅接受本机 HTTP 地址');return u.origin;}
async function* sse(body){const decoder=new TextDecoder();let buf='';for await(const b of body){buf+=decoder.decode(b,{stream:true}).replace(/\r\n/g,'\n');let n;while((n=buf.indexOf('\n\n'))>=0){const block=buf.slice(0,n);buf=buf.slice(n+2);const raw=block.split('\n').filter(x=>x.startsWith('data:')).map(x=>x.slice(5).trimStart()).join('\n');if(raw&&raw!=='[DONE]'){let v=JSON.parse(raw);if(typeof v==='string')v=JSON.parse(v);yield v;}}}}
class OpenCodeAdapter{
 constructor(url,fetcher=fetch,password=process.env.ZIFANG_OPENCODE_PASSWORD){
   this.url=localURL(url);this.fetch=fetcher;
   this.auth=password?{authorization:'Basic '+Buffer.from('opencode:'+password).toString('base64')}:{};
 }
 async request(route,body,signal){const r=await this.fetch(this.url+route,{method:body===undefined?'GET':'POST',headers:{'content-type':'application/json',...this.auth},redirect:'error',body:body===undefined?undefined:JSON.stringify(body),signal:signal||AbortSignal.timeout(15000)});if(!r.ok)throw Error(`OpenCode HTTP ${r.status}`);if(r.status===204)return null;let j=await r.json();return j.data??j;}
 async create(workspace){const session=await this.request('/api/session',{title:'子房办公任务',location:{directory:workspace},permissions:POLICY});if(!session.id||JSON.stringify(session.permissions)!==JSON.stringify(POLICY))throw Error('OpenCode 未回传要求的严格权限，已阻止执行');return session.id;}
 async prompt(id,text){return this.request(`/api/session/${encodeURIComponent(id)}/prompt`,{text});}
 async interrupt(id){return this.request(`/api/session/${encodeURIComponent(id)}/interrupt?resume=false`,{});}
 async approve(id,requestID,approved){return this.request(`/api/session/${encodeURIComponent(id)}/permission/${encodeURIComponent(requestID)}/reply`,{decision:approved?'once':'reject'});}
 async stream(signal,onEvent,onReady){const r=await this.fetch(this.url+'/api/event',{signal,headers:{accept:'text/event-stream',...this.auth},redirect:'error'});if(!r.ok)throw Error(`OpenCode 事件连接 HTTP ${r.status}`);onReady();for await(const e of sse(r.body))onEvent(e);if(!signal.aborted)throw Error('事件连接中断，任务状态未知，请先停止任务');}
}
module.exports={POLICY,localURL,sse,OpenCodeAdapter};

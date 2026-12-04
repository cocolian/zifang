'use strict';
// No child_process, HTTP listener or network-client fallback: the official SDK owns an in-memory router.
const OPENCODE_VERSION='2.3.0';
const denyAll={action:'*',resource:'*',effect:'deny'};
async function openEmbeddedHost({directory,content,plugins=[],fetcher}){
  const {OpenCode}=await import('@opencode/sdk');
  const {Global}=await import('@opencode/util/global');
  const {Config}=await import('@opencode/core/config');
  const {InstructionDiscovery}=await import('@opencode/core/instruction-discovery');
  const path=require('node:path');
  const roots=Object.fromEntries(['home','data','cache','config','state','tmp','bin','log','repos'].map(k=>[k,path.join(directory,k)]));
  return OpenCode.create({
   database:{path:':memory:'},models:{fetch:false},fs:{filewatcher:false,fff:false},
   config:{directory:roots.config,project:false,claude:false,content},
   plugins,fetch:fetcher,
  },{overrides:[
   Global.node.replace(Global.layerWith(roots)),
   Config.node.replace(Config.configured({project:false,global:false,system:false,claude:false,content})),
   InstructionDiscovery.node.replace(InstructionDiscovery.configured({project:false,global:false})),
  ]});
}
class EmbeddedEngine {
 #host=null;
 async open({directory}){
  if(this.#host)throw Error('嵌入宿主已打开');
  const content=JSON.stringify({permissions:[denyAll],plugins:[],mcp:{servers:{}}});
  this.#host=await openEmbeddedHost({directory,content,fetcher:async()=>{throw Error('嵌入验证禁止外部网络');}});
  return {pid:process.pid,version:OPENCODE_VERSION,transport:'in-process'};
 }
 async createSession(directory){
  if(!this.#host)throw Error('嵌入宿主尚未打开');
  return this.#host.sessions.create({location:{directory},permissions:[denyAll]});
 }
 async close(){const host=this.#host;this.#host=null;await host?.close();}
}
module.exports={EmbeddedEngine,OPENCODE_VERSION,openEmbeddedHost,denyAll};

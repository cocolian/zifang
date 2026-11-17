'use strict';
// Run this only with isolated HOME/XDG state. No keys, prompts, tools, or user workspace.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const directory=fs.mkdtempSync(path.join(os.tmpdir(),'zifang-embedded-'));
for(const name of ['HOME','XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_CACHE_HOME','XDG_STATE_HOME'])process.env[name]=path.join(directory,name);
for(const name of Object.keys(process.env))if(/API_KEY|TOKEN|PASSWORD|OPENCODE_CONFIG|ANTHROPIC|OPENAI|DEEPSEEK/i.test(name))delete process.env[name];
const net=require('node:net'),cp=require('node:child_process');let listeners=0,children=0;
net.Server.prototype.listen=function(){listeners++;throw Error('Probe forbids listener');};
for(const name of ['spawn','exec','execFile','fork','spawnSync','execSync','execFileSync'])cp[name]=()=>{children++;throw Error('Probe forbids child process');};
require('node:module').syncBuiltinESMExports();
(async()=>{const {EmbeddedEngine}=require('../src/embedded-engine.cjs');const engine=new EmbeddedEngine();const pid=process.pid;const watchdog=setTimeout(()=>{console.error('embedded probe timed out');process.exit(2);},30000);try{
 const result=await engine.open({directory});const session=await engine.createSession(directory);
 if(!session.id||process.pid!==pid||listeners||children)throw Error('In-process verification failed');
 console.log(JSON.stringify({ok:true,...result,sessionID:session.id,listeners,children,node:process.versions.node,electron:process.versions.electron??null}));
 }catch(e){console.error(JSON.stringify({ok:false,pid,node:process.versions.node,electron:process.versions.electron??null,listeners,children,error:e.stack}));process.exitCode=1;}finally{await engine.close();clearTimeout(watchdog);}})();

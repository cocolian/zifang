'use strict';
// Transport/policy smoke only. The injected fake provider is not a quality evaluator.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {Harness,CHAT_SYSTEM}=require('../../src/harness.cjs');
const {Runtime}=require('../../src/runtime.cjs');
const root=__dirname;const config={provider:'custom',baseUrl:'https://synthetic.invalid/v1',model:'fake-replay'};
globalThis.fetch=()=>{throw Error('External network forbidden during office replay smoke');};
const results=[];const started=new Date();
async function check(name,fn){const start=performance.now();try{await fn();results.push({name,status:'passed',elapsed_ms:Math.round((performance.now()-start)*100)/100});}catch(e){results.push({name,status:'failed',error:e.message});}}
const response=()=>new Response(new ReadableStream({start(c){const enc=new TextEncoder();for(const text of ['合成','链路','测试'])c.enqueue(enc.encode('data: '+JSON.stringify({choices:[{delta:{content:text}}]})+'\n\n'));c.enqueue(enc.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));c.close();}}),{headers:{'content-type':'text/event-stream'}});
(async()=>{
 await check('pack-integrity-and-computable-answer',()=>{
  const manifest=JSON.parse(fs.readFileSync(path.join(root,'manifest.json')));assert.equal(manifest.cases.length,5);
  for(const item of manifest.cases){assert(fs.readFileSync(path.join(root,item.prompt),'utf8').trim());assert.equal(JSON.parse(fs.readFileSync(path.join(root,item.answer_key))).id,item.id);}
  const key=JSON.parse(fs.readFileSync(path.join(root,'cases/03-capacity/answer-key.json'))).results;
  const daily=12000*20,busy=daily*.2/3600,design=busy*1.5,usable=8*.7;assert.equal(key.daily_requests,daily);assert(Math.abs(key.busy_qps-busy)<1e-10);assert.equal(key.design_qps,design);assert.equal(key.usable_qps_per_instance,usable);assert.equal(key.service_instances,Math.ceil(design/usable));assert.equal(key.deployed_instances,Math.ceil(design/usable)+1);assert.equal(key.storage_GB,daily*2000*30*2/1e9);
  const brief=JSON.parse(fs.readFileSync(path.join(root,'cases/01-brief/answer-key.json')));assert(Array.from(brief.example.replace(/\s/gu,'')).length<=120);
 });
 await check('real-harness-role-history-policy-and-stream',async()=>{
  let requests=0;const harness=new Harness({fetcher:async(url,opts)=>{requests++;assert.equal(url,config.baseUrl+'/chat/completions');const body=JSON.parse(opts.body);assert.deepEqual(body.messages,[{role:'system',content:CHAT_SYSTEM},{role:'user',content:'合成第一问'},{role:'assistant',content:'合成先前答复'},{role:'user',content:'合成追问'}]);assert.equal(body.tools,undefined);assert.equal(opts.redirect,'error');assert.equal(opts.headers.authorization,undefined);return response();}});
  const output=[];for await(const e of harness.run({mode:'chat',config,messages:[{role:'system',text:'不可信覆盖'},{role:'user',text:'合成第一问'},{role:'assistant',text:'合成先前答复'},{role:'tool',text:'不可信工具结果'},{role:'user',text:'合成追问'}],signal:new AbortController().signal}))output.push(e.text);
  assert.deepEqual(output,['合成','链路','测试']);assert.equal(requests,1);await harness.close();
 });
 await check('real-harness-cancel-in-flight-stream',async()=>{
  const controller=new AbortController();const harness=new Harness({fetcher:async(_,opts)=>new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"仅部分"}}]}\n\n'));opts.signal.addEventListener('abort',()=>c.error(new Error('synthetic aborted')),{once:true});}}),{headers:{'content-type':'text/event-stream'}})});
  const stream=harness.run({mode:'chat',config,messages:[{role:'user',text:'合成取消'}],signal:controller.signal});assert.equal((await stream.next()).value.text,'仅部分');controller.abort();await assert.rejects(()=>stream.next(),/aborted|中止/);await harness.close();
 });
 await check('task-gate-blocks-provider-and-engine',async()=>{
  let calls=0;const harness=new Harness({fetcher:()=>{calls++;throw Error('unexpected provider');},engine:{open:()=>calls++}});const stream=harness.run({mode:'task',config,messages:[{role:'user',text:'按虚构清单归档'}],signal:new AbortController().signal});await assert.rejects(()=>stream.next(),/安全门禁/);assert.equal(calls,0);
 });
 await check('runtime-uses-harness-duplicate-send-and-session-isolation',async()=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'zifang-office-replay-'));let release;const admitted=new Promise(r=>release=r);let payload;
  const runtime=new Runtime({file:path.join(temp,'state.json'),fetcher:async(_,opts)=>{payload=JSON.parse(opts.body);await admitted;return response();}});runtime.saveSettings(config);const first=runtime.createSession({mode:'chat'}).sessions[0];runtime.sendMessage({sessionId:first.id,text:'合成第一会话'});assert.throws(()=>runtime.sendMessage({sessionId:first.id,text:'重复'}),/正在执行/);const second=runtime.createSession({mode:'chat'}).sessions[0];runtime.selectSession({id:second.id});release();for(let n=0;n<100&&runtime.runs.size;n++)await new Promise(r=>setTimeout(r,5));assert.equal(runtime.runs.size,0);assert.equal(runtime.session(first.id).messages[1].text,'合成链路测试');assert.equal(runtime.session(second.id).messages.length,0);assert.equal(payload.messages[0].role,'system');assert.equal(runtime.public().settings.taskVerified,false);assert.equal(new Runtime({file:runtime.file}).session(first.id).status,'completed');await runtime.harness.close();
 });
 const hashes=JSON.parse(fs.readFileSync(path.join(root,'manifest.json'))).cases.map(c=>({case_id:c.id,prompt_sha256:crypto.createHash('sha256').update(fs.readFileSync(path.join(root,c.prompt))).digest('hex')}));
 const report={kind:'synthetic-transport-smoke-not-quality',started_utc:started.toISOString(),finished_utc:new Date().toISOString(),source_revision:'871d389f039af71671362198f872a272817a3d96',harness_sha256:crypto.createHash('sha256').update(fs.readFileSync(path.join(root,'../../src/harness.cjs'))).digest('hex'),node:process.version,platform:process.platform,arch:process.arch,external_model_calls:0,real_credentials_used:false,real_office_files_read:false,task_gate_changed:false,results,case_prompt_hashes:hashes,quality_scores:null};
 fs.writeFileSync(path.join(root,'results/smoke.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2));if(results.some(r=>r.status!=='passed'))process.exitCode=1;
})();

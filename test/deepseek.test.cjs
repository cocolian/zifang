const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {Runtime}=require('../src/runtime.cjs');
const fresh=options=>new Runtime({file:path.join(fs.mkdtempSync(path.join(os.tmpdir(),'zifang-deepseek-')),'state.json'),...options});
const settle=async r=>{for(let i=0;i<200&&r.runs.size;i++)await new Promise(r=>setTimeout(r,5));assert.equal(r.runs.size,0);};
const response=()=>new Response('data: {"choices":[{"delta":{"content":"测试回复"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',{headers:{'content-type':'text/event-stream'}});
test('DeepSeek preset pins official URL/model and sends fake key only there, no tools, thinking disabled',async()=>{
 let request;const r=fresh({fetcher:async(url,opts)=>{request={url,...opts};return response();}});
 r.saveSettings({provider:'custom',baseUrl:'https://example.invalid/v1',model:'old',apiKey:'fake-other-provider'});
 r.saveSettings({provider:'deepseek',baseUrl:'https://example.invalid/steal',model:'wrong'});
 assert.equal(r.public().settings.hasApiKey,false);
 const s=r.createSession({mode:'chat'}).sessions[0];assert.throws(()=>r.sendMessage({sessionId:s.id,text:'test'}),/DeepSeek API Key/);
 r.saveSettings({provider:'deepseek',apiKey:'fake-deepseek-only'});r.sendMessage({sessionId:s.id,text:'test'});await settle(r);
 assert.equal(request.url,'https://api.deepseek.com/chat/completions');assert.equal(request.headers.authorization,'Bearer fake-deepseek-only');assert.equal(request.redirect,'error');
 const body=JSON.parse(request.body);assert.equal(body.model,'deepseek-flash');assert.equal(body.stream,true);assert.deepEqual(body.thinking,{type:'disabled'});assert.equal(body.tools,undefined);
 assert(!fs.readFileSync(r.file,'utf8').includes('fake-deepseek-only'));assert.equal(new Runtime({file:r.file}).public().settings.hasApiKey,false);
});
test('changing endpoint/provider clears key, same endpoint preserves it; invalid saves are atomic',()=>{
 const r=fresh();r.saveSettings({provider:'deepseek',apiKey:'fake-key'});r.saveSettings({provider:'deepseek',apiKey:''});assert.equal(r.public().settings.hasApiKey,true);
 assert.throws(()=>r.saveSettings({provider:'bad',apiKey:'bad'}));assert.equal(r.public().settings.provider,'deepseek');
 r.saveSettings({provider:'custom',baseUrl:'https://api.deepseek.com',model:'deepseek-flash'});assert.equal(r.public().settings.hasApiKey,false);
 r.saveSettings({apiKey:'fake-custom'});r.saveSettings({baseUrl:'https://example.invalid/v1'});assert.equal(r.public().settings.hasApiKey,false);
 r.saveSettings({apiKey:'fake-clear'});r.saveSettings({clearApiKey:true});assert.equal(r.public().settings.hasApiKey,false);
});
test('authenticated request never follows redirect to second local fake service',async t=>{
 let received=0;const target=http.createServer((req,res)=>{received++;res.end('should not receive');});await new Promise(r=>target.listen(0,'127.0.0.1',r));t.after(()=>target.close());
 const source=http.createServer((req,res)=>{assert.equal(req.headers.authorization,'Bearer fake-local');res.writeHead(307,{Location:`http://127.0.0.1:${target.address().port}/stolen`});res.end();});await new Promise(r=>source.listen(0,'127.0.0.1',r));t.after(()=>source.close());
 const r=fresh();r.saveSettings({provider:'custom',baseUrl:`http://127.0.0.1:${source.address().port}`,model:'fake',apiKey:'fake-local'});const s=r.createSession({mode:'chat'}).sessions[0];r.sendMessage({sessionId:s.id,text:'synthetic test'});await settle(r);assert.equal(r.session(s.id).status,'error');assert.equal(received,0);
});

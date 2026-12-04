'use strict';
const {sse}=require('./opencode.cjs');
const {runComputer}=require('./computer-engine.cjs');
const {runOffice,collectSkills}=require('./office-engine.cjs');
const {CHAT_SYSTEM}=require('./harness-policy.cjs');
const { drawPlan, renderCounted } = require('./images.cjs');
const { prepareImageBrief, executeImage } = require('./image-workflow.cjs');
const { serviceUrl } = require('./model-settings.cjs');
const { planResearch, runResearch } = require('./research.cjs');
const { researchForTurn, researchInstructions, attachCitations } = require('./automatic-research.cjs');

function credentialFor(identity, previous, offered, clear) {
  if (!identity || clear === true) return null;
  const value = typeof offered === 'string' ? offered.trim() : '';
  if (!value) return previous?.identity === identity ? previous : null;
  if (value.length > 4096 || !/^[\x21-\x7e]+$/.test(value)) throw Error('API Key 格式无效');
  return { identity, value };
}

// The Harness owns prompt policy, role history, provider credentials and execution gates.
class Harness {
 #credential=null;
 #imageCredential=null;
 constructor({fetcher=fetch,engine=null,readResearch=runResearch}={}){
  this.fetch=fetcher;this.engine=engine;this.readResearch=readResearch;
 }
 async initializeEngine(directory){
  if(!this.engine)throw Error('未配置进程内引擎');
  const skills=await collectSkills();
  const status=await this.engine.open({directory});
  const session=await this.engine.createSession(directory);
  return {...status,sessionID:session.id,taskEnabled:true,skills:skills.map(({name,description})=>({name,description}))};
 }
 async close(){this.#credential=null;this.#imageCredential=null;await this.engine?.close();}
 get hasApiKey(){return !!this.#credential;}
 get hasImageApiKey(){return !!this.#imageCredential;}
 configure(config,input={},persist){
  const identity=JSON.stringify([config.provider??'custom',config.baseUrl]);
  const credential = credentialFor(identity, this.#credential, input.apiKey, input.clearApiKey);
  const imageCredential = credentialFor(config.image?.baseUrl, this.#imageCredential, input.imageApiKey, input.clearImageApiKey);
  const activate = () => {
    this.#credential = credential;
    this.#imageCredential = imageCredential;
  };
  if (!persist) return activate();
  return persist({ apiKey: credential?.value, imageApiKey: imageCredential?.value }).then(activate);
 }
 prepareImage({text, config}){
  const drawing = drawPlan(text);
  if (drawing) return { drawing };
  if (!config.image?.model) throw Error('请在「模型与设置 → 图片生成」配置图片模型');
  const baseUrl = serviceUrl(config.image.baseUrl);
  const key = this.#imageCredential?.identity === baseUrl ? this.#imageCredential.value : undefined;
  if (new URL(baseUrl).hostname === 'api.openai.com' && !key) throw Error('请为 OpenAI 图片服务填写图片 API Key');
  return { model: config.image.model, reviewModel: config.image.reviewModel, baseUrl, brief: prepareImageBrief(text) };
 }
 prepare({mode,messages,config,task,personal}){
  if(mode==='task'&&!task?.directory)throw Error('安全门禁：请从任务入口选择目录并确认授权');
  if(!['chat','task','computer'].includes(mode))throw Error('未知执行模式');
  const endpoint=new URL(config.baseUrl);if(endpoint.username||endpoint.password||endpoint.search||endpoint.hash||!(endpoint.protocol==='https:'||(endpoint.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname))))throw Error('模型地址必须 HTTPS 或本机 HTTP，且不能包含凭据、查询或片段');
  if(!config.model)throw Error('请先设置模型名称');
  if(config.provider==='deepseek'&&!this.hasApiKey)throw Error('请在模型与设置中输入本次 DeepSeek API Key');
  if(config.provider==='deepseek'&&(config.baseUrl!=='https://api.deepseek.com'||config.model!=='deepseek-flash'))throw Error('DeepSeek 官方预设不允许更改目的地');
  const history=messages.filter(m=>['user','assistant'].includes(m.role)&&typeof m.text==='string'&&m.text).map(m=>({role:m.role,content:m.text}));
  if(!history.length||history.at(-1).role!=='user')throw Error('消息历史必须以用户输入结束');
  const identity=JSON.stringify([config.provider??'custom',config.baseUrl]);
  const credential=this.#credential?.identity===identity?this.#credential.value:null;
  const preference = personal ? '\n\n用户偏好，仅在与能力和权限要求一致时使用：\n' + JSON.stringify(personal) : '';
  const prompt = mode === 'chat' ? [{role:'system',content:CHAT_SYSTEM + preference},...history] : history;
  return {url:config.baseUrl+'/chat/completions',headers:{'content-type':'application/json',...(credential?{authorization:'Bearer '+credential}:{})},body:{model:config.model,stream:true,...(config.provider==='deepseek'?{thinking:{type:'disabled'}}:{}),messages:prompt}};
 }
 prepareTurn(input) {
  if (input.mode === 'task' && !input.task?.directory) throw Error('安全门禁：请从任务入口选择目录并确认授权');
  const latest = input.messages.at(-1);
  const research = input.allowedTools?.research !== false && latest?.role === 'user' ? researchForTurn({ ...input, text: latest.text }) : null;
  return { research, request: research?.local ? null : this.prepare(input) };
 }
 async *run(input){
  if (input.mode === 'research') {
   const prompt = input.messages.at(-1)?.text;
   const { answer, ...evidence } = await this.readResearch({ plan: planResearch(prompt), prompt, signal: input.signal });
   input.signal.throwIfAborted();
   yield { type: 'research', evidence };
   yield { type: 'text', text: answer };
   return;
  }
  if (input.mode === 'image') {
   const prompt = input.messages.at(-1)?.text;
   if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 32000) throw Error('请输入 1–32000 字符的图片描述');
   input.signal.throwIfAborted();
   const plan = this.prepareImage({ text: prompt, config: input.config });
   const execution = { signal: input.signal, report: input.report };
   if (plan.drawing) {
    input.report?.('本机计数绘图 · ' + plan.drawing.motif);
    const bytes = await renderCounted(plan.drawing, execution);
    input.signal.throwIfAborted();
    yield { type: 'image', bytes };
    yield { type: 'text', text: '已生成含 ' + plan.drawing.count + ' 个' + plan.drawing.motif + '的 PNG。' };
    return;
   }
   const { bytes, reviewed } = await executeImage({
    ...plan, ...execution, fetcher: this.fetch,
    key: this.#imageCredential?.identity === plan.baseUrl ? this.#imageCredential.value : undefined,
   });
   input.signal.throwIfAborted();
   yield { type: 'image', bytes };
   yield { type: 'text', text: reviewed ? '已生成 PNG，画面通过模型验收。' : '已生成 PNG。画面要求待核对。' };
   return;
  }
  const { request, research } = this.prepareTurn(input);
  if (input.signal.aborted) throw Error('已中止');
  let evidence;
  if (research) {
   input.report?.('正在核对公开官方原文');
   evidence = await this.readResearch({
    plan: research.plan, prompt: research.local ? input.messages.at(-1).text : '',
    signal: input.signal, officialOnly: true,
   });
   input.signal.throwIfAborted();
   const { answer, ...sources } = evidence;
   yield { type: 'research', evidence: { ...sources, automatic: true, local: research.local } };
   if (research.local) {
    yield { type: 'text', text: answer };
    return;
   }
  }
  const instructions = evidence ? researchInstructions(evidence) : '';
  if (input.mode === 'task') {
   const text = await runOffice({
    ...input.task, request, research: instructions, personal: input.personal,
    allowedTools: input.allowedTools, importedSkills: input.importedSkills,
    fetcher: this.fetch, signal: input.signal, report: input.report, artifact: input.artifact,
   });
   yield { type: 'text', text: evidence ? attachCitations(text, evidence) : text };
   return;
  }
  if (input.mode === 'computer') {
   if (!input.desktop) throw Error('电脑操作需要客户端授权');
   const text = await runComputer({
    desktop:input.desktop,request,fetcher:this.fetch,signal:input.signal,report:input.report,
   });
   yield {type:'text',text};
   return;
  }
  if (evidence) request.body.messages[0].content += '\n\n' + instructions;
  const r=await this.fetch(request.url,{method:'POST',headers:request.headers,body:JSON.stringify(request.body),signal:input.signal,redirect:'error'});
  if(!r.ok)throw Error(`模型服务 HTTP ${r.status}`);
  if(!r.headers.get('content-type')?.includes('text/event-stream'))throw Error('模型服务未返回 SSE 流');
  let reason;
  let hasText = false;
  let withEvidence = '';
  for await (const chunk of sse(r.body)) {
   if (input.signal.aborted) throw Error('已中止');
   if (chunk.error) throw Error('模型服务返回错误');
   const choice = chunk.choices?.[0];
   if (choice?.finish_reason) reason = choice.finish_reason;
   const text = choice?.delta?.content;
   if (typeof text === 'string' && text) {
    hasText ||= Boolean(text.trim());
    if (evidence) {
     withEvidence += text;
     if (withEvidence.length > 500000) throw Error('带出处的回复超过长度上限');
    }
    else yield { type: 'text', text };
   }
   if (chunk.usage) yield { type: 'usage', usage: chunk.usage };
  }
  input.signal.throwIfAborted();
  if (!reason) throw Error('模型流提前断开，回复可能不完整');
  if (reason === 'length') throw Error('模型达到输出长度上限，回复不完整');
  if (reason === 'content_filter') throw Error('模型服务提前结束回复，内容不完整');
  if (reason !== 'stop') throw Error('模型未正常结束回复');
  if (!hasText) throw Error('模型未返回文字');
  if (evidence) yield { type: 'text', text: attachCitations(withEvidence, evidence) };
 }
}
module.exports={Harness,CHAT_SYSTEM};

'use strict';
const $ = (id) => document.getElementById(id);
const bridge = window.zifang;
const preview = !bridge;
let state = {sessions: [], settings: {}, activeSessionId: null};
let mode = 'chat';
let sending = false;
const presets = {
 chat: [['✧','把想法讲清楚','一起整理零散的思路','帮我把一个想法整理成清晰的表达。'],['▤','推敲一段文字','更自然，也更准确','我想请你帮忙润色一段文字。'],['◎','换个角度思考','比较选择，找到关键','我有几个方案，想一起比较它们的优缺点。'],['↗','学习一个新概念','从直觉到理解','用简单的语言解释什么是 AI Agent。']],
 task: [['▤','从资料到汇报','检索材料，准备有依据的初稿','请根据工作目录中的材料，整理一份带来源的汇报初稿。'],['▦','整理项目资料','先列清单，再确认下一步','请只读检查工作目录，列出文件清单和内容概览。'],['◎','核对关键事实','发现日期、金额和版本差异','请检查材料中的关键日期和金额，标明冲突与来源。'],['↗','规划一项工作','拆解步骤，明确交付物','请先分析资料，提出工作计划，等待我确认后再执行。']]
};
function active() { return state.sessions.find(s => s.id === state.activeSessionId); }
function busy(s=active()) { return !!s && ['running','stopping','pending','waiting','awaiting_approval','waiting_approval','approving'].includes(s.status); }
function apply(next) { if (!next) return; state=next; const s=active(); if(s) mode=s.mode; render(); }
function notice(text) { $('notice').textContent=text; $('notice').classList.toggle('hidden',!text); }
function fail(error) { notice(error?.message || String(error)); }
function el(tag,cls,text) {const n=document.createElement(tag); if(cls)n.className=cls; if(text!==undefined)n.textContent=text;return n;}
function render() {
 const s=active();const task=mode==='task';
 $('navChat').classList.toggle('selected',!task);$('navTask').classList.toggle('selected',task);
 $('modeTitle').textContent=task?'任务':'聊天';$('sessionTitle').textContent=s?.title||'新会话';
 $('engineBadge').textContent=preview?'界面预览 · 未连接引擎':task?(state.settings.taskVerified?'OpenCode V2':(state.engine?.ready?'OpenCode 内嵌 · 任务未开放':'任务引擎待验证')):'无工具对话';
 $('engineStatus').textContent=preview?'预览模式 · 不会执行任务':'本地工作空间';
 $('workspaceBar').classList.toggle('hidden',!task);$('workspaceLabel').textContent=s?.workspace||'请选择任务工作目录';
 $('chooseWorkspace').disabled=busy();
 $('composerHint').textContent=task?'▦ 任务模式 · 操作前核对授权':'◌ 聊天模式 · 不读取本地文件';
 $('prompt').placeholder=task?'描述目标，把具体工作交给子房…':'和子房聊聊…';
 $('send').classList.toggle('hidden',busy());$('stop').classList.toggle('hidden',!busy());$('send').disabled=sending;
 $('greeting').textContent=task?'把下一件事，交给子房。':'今天，想一起思考什么？';
 $('greetingDesc').textContent=task?'选择工作目录，明确目标，让每一步都有迹可循。':'整理思路、推敲表达，或从一个问题开始。';
 const sessions=state.sessions.filter(x=>x.mode===mode);$('historyCount').textContent=String(sessions.length);
 $('history').replaceChildren();
 if(!sessions.length)$('history').append(el('p','empty','还没有会话，从这里开始'));
 for(const item of sessions) {const b=el('button',item.id===s?.id?'active':'',item.title||'新会话');b.title=item.title||'新会话';b.onclick=()=>invoke('selectSession',{id:item.id});$('history').append(b);}
 $('suggestions').replaceChildren();for(const [icon,title,desc,text] of presets[mode]) {const b=el('button','suggestion');b.type='button';b.append(el('span','icon',icon));const t=el('div');t.append(el('strong','',title),el('small','',desc));b.append(t);b.onclick=()=>{$('prompt').value=text;$('prompt').focus();};$('suggestions').append(b);}
 const messages=s?.messages||[];$('welcome').classList.toggle('hidden',messages.length>0);$('messages').replaceChildren();
 for(const m of messages){const n=el('article',`message ${m.role}`);if(m.role!=='user')n.append(el('span','role',m.role==='error'?'执行提示':'子房'));n.append(document.createTextNode(m.text||''));$('messages').append(n);}
 if(busy()&&!s?.approval){const p=el('div','message assistant');p.append(el('span','role','子房 · 正在处理'));$('messages').append(p);}
 const events=s?.events||[]; if(['error','interrupted'].includes(s?.status) && events.length) {const last=events.at(-1);const error=typeof last==='string'?last:last.text||last.message||last.type||'执行失败，请检查设置';$('messages').append(el('div','message error',error));} const approval=s?.approval;$('activity').replaceChildren();$('activity').classList.toggle('hidden',!task||(!events.length&&!approval));
 if(task&&(events.length||approval)){$('activity').append(el('div','activity-title',approval?'等待你的确认':'执行记录'));for(const ev of events.slice(-5))$('activity').append(el('div','',typeof ev==='string'?ev:ev.text||ev.message||ev.type||JSON.stringify(ev)));if(approval){const box=el('div','approval');box.append(el('div','',approval.description||approval.message||approval.title||'引擎请求执行操作，请核对以下内容。'));box.append(el('div','',approval.tool||approval.permission||approval.action||''));if(approval.patterns||approval.resources)box.append(el('div','',JSON.stringify(approval.patterns||approval.resources)));for(const [approved,label] of [[false,'拒绝'],[true,'仅本次允许']]){const b=el('button',approved?'allow':'',label);b.onclick=()=>invoke('approve',{sessionId:s.id,approvalId:approval.id,approved});box.append(b);}$('activity').append(box);}}
 if(task&&s?.status==='completed'&&bridge?.exportDocx){const b=el('button','','导出 Word 初稿');b.onclick=()=>invoke('exportDocx',{sessionId:s.id});$('messages').append(b);}
 if(busy())$('content').scrollTop=$('content').scrollHeight;
}
async function invoke(name,arg){try{if(!bridge)return await demo(name,arg);const result=await bridge[name](arg);if(result?.sessions)apply(result);return result;}catch(e){fail(e);return null;}}
async function newSession(requestedMode=mode){$('prompt').value='';return invoke('createSession',{mode:requestedMode});}
async function changeMode(next){if(next===mode)return;const match=state.sessions.find(s=>s.mode===next);mode=next;if(match)await invoke('selectSession',{id:match.id});else await newSession(next);}
$('navChat').onclick=()=>changeMode('chat');$('navTask').onclick=()=>changeMode('task');$('newSession').onclick=()=>newSession();
$('chooseWorkspace').onclick=async()=>{if(!active())await newSession();await invoke('chooseWorkspace',{sessionId:active()?.id});};
$('composer').onsubmit=async(event)=>{event.preventDefault();if(sending||busy())return;const text=$('prompt').value.trim();if(!text)return;sending=true;render();try{if(!active())await newSession();const s=active();if(!s)return;if(s.mode==='task'&&!s.workspace){notice('请先选择任务工作目录。聊天模式无需目录。');return;}$('prompt').value='';const result=await invoke('sendMessage',{sessionId:s.id,text});if(!result)$('prompt').value=text;}finally{sending=false;render();}};
$('stop').onclick=()=>invoke('stop',{sessionId:active()?.id});
$('prompt').addEventListener('keydown',event=>{if(event.key==='Enter'&&!event.shiftKey&&!event.isComposing){event.preventDefault();$('composer').requestSubmit();}});
$('prompt').addEventListener('input',()=>{$('prompt').style.height='auto';$('prompt').style.height=Math.min($('prompt').scrollHeight,180)+'px';});
function openSettings(){const f=$('settingsForm');f.elements.provider.value=state.settings.provider||'custom';for(const key of ['baseUrl','model'])f.elements[key].value=state.settings[key]||'';f.elements.apiKey.value='';updateProviderFields();$('settingsError').textContent='';$('settingsDialog').showModal();}
function updateProviderFields(){const f=$('settingsForm');const ds=f.elements.provider.value==='deepseek';if(ds){f.elements.baseUrl.value='https://api.deepseek.com';f.elements.model.value='deepseek-flash';}f.elements.baseUrl.readOnly=ds;f.elements.model.readOnly=ds;$('providerHint').textContent=ds?'官方接收地址：https://api.deepseek.com · deepseek-flash · 已关闭深度思考 · 不调用工具。密钥仅在内存，切换服务会清除。':'自定义服务将接收聊天内容。密钥仅在内存，切换预设或地址会清除旧密钥。';}
$('modelProvider').onchange=()=>{const f=$('settingsForm');f.elements.apiKey.value='';if(f.elements.provider.value==='custom'){f.elements.baseUrl.value='';f.elements.model.value='';}updateProviderFields();};
function closeSettings(){$('settingsForm').elements.apiKey.value='';$('settingsDialog').close();}
$('settingsButton').onclick=openSettings;$('closeSettings').onclick=closeSettings;$('cancelSettings').onclick=closeSettings;
$('settingsDialog').addEventListener('cancel',()=>{$('settingsForm').elements.apiKey.value='';});
$('settingsForm').onsubmit=async(e)=>{e.preventDefault();if(preview){$('settingsError').textContent='这是界面预览，不能保存密钥或连接服务。';return;}const f=e.target;const values=Object.fromEntries(['provider','baseUrl','model','apiKey'].map(k=>[k,f.elements[k].value.trim()]));try{apply(await bridge.saveSettings(values));closeSettings();notice(state.settings.hasApiKey?'设置已保存，密钥仅在当前进程内存中。':'设置已保存；请为当前服务输入 API Key（本机无密钥服务除外）。');}catch(err){$('settingsError').textContent=err.message;}};
window.addEventListener('keydown',e=>{if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='n'){e.preventDefault();newSession();}if((e.metaKey||e.ctrlKey)&&e.key===','){e.preventDefault();openSettings();}});
async function demo(name,arg){if(name==='createSession'){const s={id:crypto.randomUUID(),mode:arg.mode,title:'新会话',workspace:null,messages:[],events:[],status:'idle'};state.sessions.unshift(s);state.activeSessionId=s.id;}else if(name==='selectSession')state.activeSessionId=arg.id;else if(name==='chooseWorkspace'){notice('浏览器仅提供界面预览。请在桌面客户端选择本地目录，预览不会读取文件。');return;}else if(name==='sendMessage'){const s=active();s.title=arg.text.slice(0,20);s.messages.push({id:crypto.randomUUID(),role:'user',text:arg.text},{id:crypto.randomUUID(),role:'assistant',text:'这是子房的界面预览，尚未连接模型。此处不会生成真实答案，也不会读取或修改任何文件。请在桌面客户端配置模型后开始。'});s.status='idle';}apply({...state});return state;}
(async()=>{if(bridge){try{apply(await bridge.getState());bridge.onEvent(event=>{if(event.type==='state')apply(event.state);else if(event.type==='error')fail(event.message);});}catch(err){fail(err);render();}}else{notice('界面预览：未连接模型与 OpenCode，不会执行任务或访问本地文件。');await newSession();}})();

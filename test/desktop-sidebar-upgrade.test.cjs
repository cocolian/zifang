'use strict';
const assert = require('node:assert/strict');
const test=require('node:test'),path=require('node:path'),os=require('node:os'),fs=require('node:fs/promises');
const {createHash}=require('node:crypto');
const root=process.env.ZIFANG_TEST_ROOT || path.resolve(__dirname,'..');
const {Migration,catalogEntries}=require(path.join(root,'src/migration.cjs'));
const {sidebarEntries}=require(path.join(root,'src/codex-import.cjs'));
const {readDesktopSidebar}=require(path.join(root,'src/desktop-sidebar.cjs'));
const id=n=>'01234567-89ab-4000-8000-'+String(n).padStart(12,'0');
const home=path.join(os.tmpdir(),'codex-source');
const cwd=path.join(os.tmpdir(),'old-workspace');
const stable=(...args)=>createHash('sha256').update(JSON.stringify(args)).digest('hex').slice(0,24);
const makeExport=(threadId,name)=>({thread:{id:threadId,name,cwd,turns:[{status:'completed',items:[
  {type:'userMessage',content:[{type:'text',text:'synthetic question'}]},
  {type:'agentMessage',phase:'final_answer',text:'preserve this export'}]}]}});
test('upgrade old catalog, import exact project assignment twice, and preserve old bodies after restart',async t=>{
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'zifang-import-upgrade-'));
  t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
  const file=path.join(tmp,'catalog.json'), old=new Migration(file);
  const oldProjects=catalogEntries({projects:[{cwd}]},{source:'本机 Codex'});
  const oldProject=oldProjects[0].id;
  const exportRows=catalogEntries(makeExport(id(11),'旧标题'));
  const oldId=stable('task','本机 Codex',id(11));
  const archivedOld={...exportRows.find(i=>i.kind==='task'),id:oldId,source:'本机 Codex',projectId:oldProject};
  const originalZifang={id:'native',kind:'task',title:'子房原任务',messages:[{role:'user',text:'native kept'}]};
  await fs.writeFile(file,JSON.stringify({schema:'zifang-migration/v1',items:[...oldProjects,archivedOld,originalZifang]}));
  await old.load();
  const state={'sidebar-project-thread-orders':{[id(2)]:{threadIds:[id(11),id(12)]}},'projectless-thread-ids':[id(13)]};
  const pages=[[{id:id(11),name:'同名任务',cwd,projectId:id(2),recencyAt:5}],[
    {id:id(12),name:'同名任务',cwd,projectId:id(2),recencyAt:100},{id:id(13),name:'无项目',cwd,projectId:id(2)}]];
  let fail=false;
  const call=async(m,p)=>{
    if(m==='account/read')return null;
    if(m==='project/list')return {data:[{id:id(2),name:'原始项目 B',roots:[{path:cwd}]}]};
    if(p.cursor&&fail)throw Error('second page unavailable');
    return p.cursor?{data:pages[1]}:{data:pages[0],nextCursor:'two'};
  };
  const perform=async migration=>{
    const layout=await readDesktopSidebar(call,()=>Promise.resolve(state),home);
    const draft=migration.preview(sidebarEntries(layout));
    await migration.commit({draftId:draft.id,ids:draft.entries.map(i=>i.id)});
  };
  await perform(old);
  await perform(old);
  const fresh=new Migration(file); await fresh.load();
  const rows=fresh.index();
  const canonical=rows.find(x=>x.kind==='project'&&x.desktopSidebar);
  assert.equal(canonical.title,'原始项目 B');
  assert.notEqual(canonical.id,oldProject);
  const group=rows.filter(x=>x.projectId===canonical.id).sort((a,b)=>a.desktopTaskOrder-b.desktopTaskOrder);
  assert.deepEqual(group.map(x=>[x.title,x.sourceThreadId]),[['同名任务',id(11)],['同名任务',id(12)]]);
  assert.equal(rows.filter(x=>x.sourceThreadId===id(11)).length,1);
  assert.equal(rows.find(x=>x.sourceThreadId===id(13)).projectId,'');
  assert.equal(fresh.item(group[0].id).messages.at(-1).text,'preserve this export');
  assert.deepEqual(fresh.item(originalZifang.id),originalZifang);
  fail=true;
  const before=await fs.readFile(file,'utf8');
  await assert.rejects(perform(fresh),/second page unavailable/);
  assert.equal(await fs.readFile(file,'utf8'),before);
  const draft=fresh.preview(exportRows);
  await fresh.commit({draftId:draft.id,ids:draft.entries.filter(i=>i.kind==='task').map(i=>i.id)});
  assert.equal(fresh.item(group[0].id).projectId,canonical.id);
  assert.equal(fresh.item(group[0].id).title,'同名任务');
});

test('renderer hides only stale folder rows and expands ordered tasks without merging equal titles', async()=>{
  const vm=require('node:vm');
  const node=(tag,label='')=>({tag,textContent:label,children:[],hidden:false,attributes:{},isConnected:true,
    append(...args){this.children.push(...args)}, replaceChildren(){this.children=[]},
    querySelector(name){return this.children.find(x=>x.tag===name)},
    setAttribute(key,value){this.attributes[key]=value}});
  const byId=new Map();
  const getElementById=id=>{if(!byId.has(id))byId.set(id,node(id));return byId.get(id)};
  const projects=[
    {id:'old',kind:'project',source:'本机 Codex',title:'旧路径分组',cwd:'/tmp/work'},
    {id:'lower',kind:'project',title:'原始项目 C',desktopSidebar:true,desktopProjectOrder:1},
    {id:'group',kind:'project',title:'原始项目 B',desktopSidebar:true,desktopProjectOrder:0},
  ];
  const members=Array.from({length:6},(_,i)=>({id:'t'+i,kind:'task',title:i<2?'同名任务':'序号 '+(i+1),
    projectId:'group',desktopSidebar:true,desktopTaskOrder:i})).reverse();
  const opened=[];
  const state={window:{openZifangProject:id=>opened.push(id),zifang:{migrationIndex:async()=>[...projects,...members,{id:'unassigned',kind:'task',title:'无项目'}],
    onEvent(){}}},document:{getElementById,createElement:node},
    run:fn=>fn,el:(tag,_class,label)=>node(tag,label),icon:()=>node('svg')};
  vm.runInNewContext(await fs.readFile(path.join(root,'renderer/migration.js'),'utf8'),state);
  await new Promise(resolve=>setImmediate(resolve));
  const sidebar=getElementById('migrationSidebar');
  const groups=sidebar.children.filter(x=>x.tag==='details');
  assert.deepEqual(groups.map(g=>g.children[0].title),['原始项目 B','原始项目 C']);
  groups[0].children[0].children[1].onclick({preventDefault(){},stopPropagation(){}});
  assert.deepEqual(opened,['group']);
  assert.equal(groups[0].open,true);
  assert.equal(groups[1].open,false);
  const children=groups[0].children[1];
  assert.deepEqual(children.children.filter(x=>x.tag==='button').map(x=>x.title),
    ['同名任务','同名任务','序号 3','序号 4','序号 5','展开显示']);
  const toggle=children.children.at(-1), remainder=children.children.at(-2);
  assert.equal(remainder.hidden,true);
  toggle.onclick();
  assert.equal(remainder.hidden,false);
  assert.deepEqual(remainder.children.map(x=>x.title),['序号 6']);
  assert.ok(state.window.zifangIndexedThreads().some(item => item.title === '无项目'));
  state.window.updateZifangSidebarSessions([{ id: 'local-chat', mode: 'chat', title: '子房内新建会话',
    projectId: 'group', importedId: 't0' }], 'local-chat');
  const updatedGroup = sidebar.children.find(x => x.tag === 'details');
  const taskButtons = updatedGroup.children[1].children.filter(x => x.tag === 'button');
  assert.equal(taskButtons[0].title, '子房内新建会话');
  assert.equal(taskButtons[0].attributes['aria-current'], 'true');
  assert.equal(taskButtons.filter(x => x.title === '同名任务').length, 1);
});

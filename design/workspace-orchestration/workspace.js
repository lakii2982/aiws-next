'use strict';
const $ = id => document.getElementById(id);
function el(tag, className, text) {
  const node=document.createElement(tag);
  if (className) node.className=className;
  if (text != null) node.textContent=text;
  return node;
}
const models={brief:window.briefTask,venues:window.parallelTask};
const prefix='aiws-live-flow-v1:';
function read(key,fallback) {
  try { const item=localStorage.getItem(key); return item===null ? fallback : JSON.parse(item); }
  catch { return fallback; }
}
function write(key,value) {
  try { localStorage.setItem(key,JSON.stringify(value)); } catch { /* The open page still works in memory. */ }
}
const old=read('aiws-workspace-orchestration-demo-v2',null);
const defaults=AGENT_PRESETS.filter(item=>['codex','antigravity','kimi'].includes(item.id));
let agents=read(prefix+'agents',old && old.agents || defaults);
if (!Array.isArray(agents)) agents=defaults.slice();
const tasks={}, selection={}, timers=new Map();
const restoredBrief=old && Number.isInteger(old.stage) && old.stage>=0 && old.stage<=5 && Array.isArray(old.history);
for (const [id,model] of Object.entries(models)) {
  let task=read(prefix+id,null);
  if (!task || !Array.isArray(task.history)) {
    if (id==='brief' && restoredBrief) {
      const {stage,outcome,waiting,revisionAgent,history}=old;
      task={stage,outcome,waiting,revisionAgent,history};
    } else task=model.initial(agents);
    write(prefix+id,task);
  }
  tasks[id]=task;
}
function knownTask(id) { return Object.hasOwn(models,id); }
function routeId() { return location.hash.slice(1); }
function sessionTask() {
  try { return sessionStorage.getItem(prefix+'view'); } catch { return null; }
}
let currentId=knownTask(routeId()) ? routeId() : knownTask(sessionTask()) ? sessionTask() : restoredBrief ? 'brief' : 'venues';
let panel='plan';
let settings=routeId()==='settings';
function findAgent(id) { return agents.find(agent=>agent.id===id); }
function tasksUsing(agentId) {
  return Object.keys(models).filter(id=>models[id].project(tasks[id],agents).inFlightAgents.includes(agentId)).map(id=>models[id].title);
}
function saveAgents() { write(prefix+'agents',agents); }
function showNotice(message) { $('notice').textContent=message||''; $('notice').hidden=!message; }
function project(id=currentId) { return models[id].project(tasks[id],agents); }
function navigate(view) {
  const next=view==='settings' ? 'settings' : knownTask(view) ? view : currentId;
  if (next===routeId()) return;
  location.hash=next;
  changeRoute();
}
function announce(message) { $('liveAnnouncement').textContent=message; }

for (const [id,model] of Object.entries(models)) {
  const button=el('button','navLink');
  button.type='button'; button.dataset.task=id;
  const icon=el('span','navSignal'); icon.setAttribute('aria-hidden','true');
  button.append(icon,document.createTextNode(model.title),el('span','navState')); button.onclick=()=>navigate(id); $('taskLinks').append(button);
}
function updateTaskLink(id) {
  const link=$('taskLinks').querySelector('[data-task="'+id+'"]');
  const plan=project(id), blocked=plan.nodes.some(node=>node.status==='blocked');
  const finished=plan.nodes.every(node=>['done','returned'].includes(node.status));
  const label=blocked?'待派工':finished?'已验收':plan.status;
  link.dataset.signal=blocked?'blocked':finished?'done':'running';
  link.title=models[id].title+' · '+label;
  link.querySelector('.navState').textContent=label;
}
function changeRoute() {
  const next=routeId();
  settings=next==='settings';
  if (knownTask(next)) {
    if (currentId!==next) panel='plan';
    currentId=next;
    try { sessionStorage.setItem(prefix+'view',currentId); } catch { /* Optional UI preference. */ }
  }
  showNotice(''); refresh();
}
window.addEventListener('hashchange',()=>{
  if (routeId()!==(settings?'settings':currentId)) changeRoute();
});
$('openSettingsBtn').onclick=()=>navigate('settings');
function setTab(name) { panel=name; refresh(); }
for (const button of document.querySelectorAll('[data-tab]')) button.onclick=()=>setTab(button.dataset.tab);
function stop(id) {
  clearInterval(timers.get(id)); timers.delete(id);
}
function applyEvent(id,action) {
  // Re-read before applying a reported event so a stale tab cannot replay an old step.
  const latest=read(prefix+id,tasks[id]);
  if (Array.isArray(latest?.history)) tasks[id]=latest;
  const newestAgents=read(prefix+'agents',agents);
  if (Array.isArray(newestAgents)) agents=newestAgents;
  if (!project(id).actions.some(item=>item.id===action)) {refresh(); return;}
  if (action==='settings') {stop(id); navigate('settings');return;}
  models[id].apply(tasks[id],action,agents);
  write(prefix+id,tasks[id]);
  if (!autoAction(project(id))) stop(id);
  if (id===currentId) announce(tasks[id].history.at(-1)?.text||'计划已更新');
  if (settings || id===currentId) refresh(); else updateTaskLink(id);
}
function autoAction(plan) {
  // Playback follows simulated progress; a blocked assignment needs an operator's choice.
  return plan.actions.find(action=>!['settings','start-kimi','start-draft'].includes(action.id) && !action.id.startsWith('assign:'));
}
$('playDemo').onclick=()=>{
  const id=currentId;
  if (timers.has(id)) {stop(id); refresh();return;}
  const next=autoAction(project(id));
  if (!next) return;
  timers.set(id,setInterval(()=>{
    const following=autoAction(project(id));
    if (following) applyEvent(id,following.id); else {stop(id); refresh();}
  },2800));
  applyEvent(id,next.id);
};
$('resetDemo').onclick=()=>{
  stop(currentId); tasks[currentId]=models[currentId].initial(agents); selection[currentId]=null;
  write(prefix+currentId,tasks[currentId]); panel='plan'; showNotice('已重新开始此任务的演示。'); refresh();
};
window.addEventListener('storage',event=>{
  if (event.key===prefix+'agents') {
    const value=read(event.key,agents);
    if (Array.isArray(value)) agents=value;
  } else if (event.key && event.key.startsWith(prefix) && knownTask(event.key.slice(prefix.length))) {
    const id=event.key.slice(prefix.length);
    const value=read(event.key,null);
    if (value && Array.isArray(value.history)) tasks[id]=value;
    if (!autoAction(project(id))) stop(id);
    if (id===currentId) announce(tasks[id].history.at(-1)?.text);
    if (id!==currentId && !settings) {updateTaskLink(id);return;}
  } else return;
  refresh();
});
function detail(node,plan) {
  if (!node) { $('nodeDetail').replaceChildren(); return; }
  const head=el('div','detailHead');
  head.append(el('h3','',node.title),el('span','','节点详情'));
  head.firstChild.id='detailTitle';
  const facts=el('dl','nodeFacts');
  const inputs=plan.edges.filter(edge=>edge.to===node.id && edge.kind!=='superseded').map(edge=>plan.nodes.find(item=>item.id===edge.from).title);
  const started=!['queued','blocked'].includes(node.status);
  const fields=[['计划执行者',node.agent],['实际执行者',started?node.agent:'尚未启动'],['实际连接',started?node.protocol:'尚无实际连接'],['前置节点',inputs.join('、')||'无'],['状态',node.label],['后续节点',plan.edges.filter(edge=>edge.from===node.id && edge.kind!=='superseded').map(edge=>plan.nodes.find(item=>item.id===edge.to).title).join('、')||'无'],['依据',node.evidence],['产物',node.output]];
  for (const [key,value] of fields) {const line=el('div');line.append(el('dt','',key),el('dd','',value));facts.append(line);}
  $('nodeDetail').replaceChildren(head,facts);
}
function refresh() {
  $('workView').hidden=settings; $('settingsView').hidden=!settings;
  $('crumbPage').textContent=settings?'设置':'我的任务';
  document.title=(settings?'本地代理设置':models[currentId].title)+' · AI Workspace';
  for (const button of document.querySelectorAll('[data-task],#openSettingsBtn')) {
    const current=settings?button.id==='openSettingsBtn':button.dataset.task===currentId;
    if (current) button.setAttribute('aria-current','page'); else button.removeAttribute('aria-current');
  }
  for(const id of Object.keys(models)) updateTaskLink(id);
  renderSettings();
  if (settings) return;
  const plan=project();
  $('workTitle').textContent=models[currentId].title; $('taskDescription').textContent=models[currentId].description;
  $('taskStatus').textContent=plan.status;
  for(const button of document.querySelectorAll('[data-tab]')) button.setAttribute('aria-pressed',String(button.dataset.tab===panel));
  for(const key of ['plan','history','files']) $(key+'Pane').hidden=key!==panel;
  if (panel==='history') {
    $('planHistory').replaceChildren(...tasks[currentId].history.map(entry=>{const item=el('li'); item.append(el('time','',entry.time),document.createTextNode('　'+entry.text));return item;}));
    return;
  }
  if (panel==='files') {
    $('versionEvidence').replaceChildren(...plan.files.map(file=>{const item=el('div','fileVersion');item.append(el('strong','',file.title),el('p','tip',file.detail));return item;}));
    if (!plan.files.length) $('versionEvidence').append(el('p','tip','等待代理提交第一版草稿。'));
    return;
  }
  $('planVersion').textContent='计划 v'+plan.version;
  const finished=plan.nodes.filter(node=>['done','returned'].includes(node.status)).length;
  $('planSummary').textContent=plan.nodes.length+' 个节点 · '+finished+' 已处理';
  const focused=plan.nodes.find(node=>node.id===selection[currentId]) || plan.nodes.find(node=>node.status==='running') || plan.nodes.at(-1);
  window.renderTaskFlow({taskId:currentId,nodes:plan.nodes,edges:plan.edges,selectedId:focused.id,onSelect(node) {
    selection[currentId]=node.id; detail(node,plan);
  }});
  detail(focused,plan);
  const play=$('playDemo'); play.setAttribute('aria-pressed',String(timers.has(currentId)));
  play.textContent=timers.has(currentId)?'暂停演示':'播放演示';
  play.disabled=!timers.has(currentId) && !autoAction(plan);
  const buttons=plan.actions.map(action=>{
    const button=el('button','',action.label);button.type='button';button.dataset.action=action.id;
    const id=currentId;button.onclick=()=>{stop(id);applyEvent(id,action.id);};return button;
  });
  const blocked=plan.nodes.some(node=>node.status==='blocked');
  if (!buttons.length || (blocked && !plan.actions.some(action=>action.id==='settings' || action.id==='start-kimi' || action.id==='start-draft' || action.id.startsWith('assign:')))) {
    const button=el('button','',blocked?'打开代理设置':'查看验收版本');
    button.type='button';button.onclick=()=>blocked?navigate('settings'):setTab('files');buttons.push(button);
  }
  $('taskActions').replaceChildren(...buttons);
}
changeRoute();

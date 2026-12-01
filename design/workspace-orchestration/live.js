(() => {
  const $=id=>document.getElementById(id);
  const token=location.hash.slice(1);
  let task=null,selected,previous='',settings=false,busy=false;
  const el=(tag,text)=>{const n=document.createElement(tag);n.textContent=text;return n;};
  async function request(path,body,raw=false) {
    const response=await fetch(path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
    if(!response.ok) throw new Error('请求失败 ('+response.status+')');
    return raw?response.blob():response.json();
  }
  function details(n) {
    const area=$('detail');area.replaceChildren();if(!n)return;
    const facts=el('dl','');
    for(const [key,value] of [['步骤说明',n.description],['计划代理',n.plannedAgent||n.agent],['实际代理',n.actualAgent],['执行来源',n.source],['当前状态',n.label||n.status],['运行编号',n.runId],['实际协议',n.protocol],['最近更新',n.updatedAt ? new Date(n.updatedAt).toLocaleTimeString() : undefined],['依据',n.evidence],['产物',n.output]]) {
      if(value) facts.append(el('dt',key),el('dd',value));
    }
    area.append(el('h2',n.title),facts);
  }
  async function pool() {
    const rows=await request('/api/agents');
    $('agents').replaceChildren(...rows.map(a=>{
      const row=el('div',''),button=el('button',a.enabled?'移除':'添加');
      button.disabled=!a.available&&!a.enabled;
      button.onclick=async()=>{button.disabled=true;try{await request('/api/agents',{id:a.id,enabled:!a.enabled});await pool()}catch(e){$('status').textContent=e.message;button.disabled=false}};
      row.append(el('b',a.name),el('span',a.protocol+(a.available?'':' · 当前不可用')),button);return row;
    }));
  }
  $('settings').onclick=async()=>{
    settings=!settings;$('task').hidden=settings;$('pool').hidden=!settings;$('settings').textContent=settings?'返回任务图':'本地代理设置';
    if(settings){try{await pool()}catch(e){$('status').textContent=e.message}}else{previous='';void refresh()}
  };
  function draw() {
    $('title').textContent=task.title;document.title=task.title+' · AI Workspace';
    $('identity').textContent=task.version ? task.jid+' · 计划 v'+task.version : task.jid;
    $('settings').hidden=!task.settings;
    const n=task.nodes.find(n=>n.id===selected)||task.nodes.find(n=>n.status==='running')||task.nodes[0];
    if(n){window.renderTaskFlow({taskId:task.jid,nodes:task.nodes.map(node=>({...node,liveState:node.label})),edges:task.edges,selectedId:n.id,onSelect:node=>{selected=node.id;details(node)}})}
    else $('flowViewport').textContent='工作区正在等待第一份计划。';
    details(n);
    $('history').replaceChildren(...(task.history||[]).map(h=>el('li',h)));
    $('files').replaceChildren();
    if(task.files?.length) {
      const area=$('files'), delivered=task.files.some(file=>file.delivered);
      area.append(el('h2',delivered?'交付文件':'任务文件'));
      const previous=el('details','');
      previous.append(el('summary','历次工作稿'));
      for(const file of task.files) {
        const button=el('button',file.name);
        button.onclick=async()=>{
          try {
            const blob=await request('/api/file',{ref:file.ref,sha256:file.sha256},true);
            const url=URL.createObjectURL(blob), link=document.createElement('a');
            link.href=url;link.download=file.name;link.click();
            setTimeout(()=>URL.revokeObjectURL(url),5000);
          } catch(error) { $('status').textContent=error.message; }
        };
        (delivered&&!file.delivered?previous:area).append(button);
      }
      if(previous.childElementCount>1) area.append(previous);
    }
  }
  async function refresh() {
    if(busy||settings)return;busy=true;
    try{const next=await request('/api/task');const text=JSON.stringify(next);task=next;
      $('status').textContent=task.status+' · '+task.nodes.length+' 个节点';
      if(previous!==text){previous=text;draw()}
    }catch(e){$('status').textContent='等待与本地主控同步 · '+e.message}finally{busy=false}
  }
  void refresh();setInterval(refresh,1600);
})();

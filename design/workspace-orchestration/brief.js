// The prototype runs only in the browser. Each action represents one reported event.
window.briefTask = (() => {
  const lead = 'Super-Agent';
  const statuses = {done:'已完成', running:'执行中', queued:'待执行', blocked:'待改派', returned:'已退回'};
  const plannedEditor = {id:'antigravity', name:'Antigravity', protocol:'ACP'};
  const timestamp = () => new Date().toLocaleTimeString('zh-CN', {hour:'2-digit', minute:'2-digit'});
  const event = text => ({time:timestamp(), text});
  const enabled = (agents,id) => agents.some(agent => agent.id === id);

  function initial(agents) {
    const waiting = !enabled(agents,'codex');
    return {stage:0, waiting, outcome:null, history:[
      event('DSH 资料助手核对了两份会议纪要和一份事项表。'),
      event(waiting ? '等待可用的 Codex 起草。' : 'Codex 开始起草行动清单和一页简报。')
    ]};
  }

  function project(task, agents) {
    const {stage, waiting} = task;
    const revision = task.outcome === 'revision';
    const editor = task.revisionAgent || plannedEditor;
    const version = revision ? 'v2' : 'v1';
    const nodes = [], edges = [], files = [], actions = [];
    function node(id,title,agent,source,protocol,status,evidence,output,kind) {
      nodes.push({id,title,agent,source,status,label:statuses[status],kind,
        protocol:['queued','blocked'].includes(status) ? '' : protocol, evidence,output});
    }
    function edge(from,to,label,kind) { edges.push({from,to,label,kind}); }
    function action(id,label) { actions.push({id,label}); }

    node('source','整理会议材料','DSH 资料助手','DSH 子代理','宿主会话','done',
      '纪要 A、纪要 B 和上周事项表均已登记出处。','输入材料清单');
    node('draft','起草行动表与简报','Codex','本地代理','exec',
      stage === 0 ? (waiting ? 'blocked':'running') : 'done',
      '把重复事项合并，负责人或时间有疑问时保留原文。',stage === 0 ? '尚未提交' : revision ? '行动表与简报 v1 · 初稿已退回' : '行动表与简报 v1');
    if (revision) nodes.at(-1).label='已完成 · 初稿退回';
    node('inspection','检查初稿',lead,'任务负责人','工作区',
      revision ? 'returned' : stage === 0 ? 'queued' : stage === 1 ? 'running' : 'done',
      revision ? '初稿漏掉纪要 A 第 3 段的设备清册，已退回 v1。' : '逐项比较原会议事项和初稿，决定是否需要修订。',
      revision ? '退回理由和原稿 v1' : stage > 1 ? '初稿检查通过' : '待作决定','decision');
    if (revision && stage>2) nodes.at(-1).label='已退回 · 修订已提交';
    edge('source','draft');
    edge('draft','inspection');
    if (revision) {
      node('revision','补写设备清册',editor.name,'本地代理',editor.protocol,
        stage > 2 ? 'done' : waiting ? 'blocked' : 'running',
        '按纪要 A 第 3 段补录事项，未知负责人和日期列入待确认。',stage > 2 ? '行动表与简报 v2' : '等待修订稿');
      edge('inspection','revision','退回修订','revision');
      edge('revision','review','修订稿 v2','revision');
      edge('inspection','review','原路径已替代','superseded');
    } else {
      edge('inspection','review',stage > 1 ? '初稿通过' : '初稿合格时');
    }
    node('review','核对事实与来源','DSH 复核助手','DSH 子代理','宿主会话',
      stage < 3 ? 'queued' : stage === 3 ? 'running' : 'done',
      '逐条读回行动表和简报，核对出处、负责人和日期。',stage >= 4 ? '事实核对记录 '+version : '等待核对结果');
    node('accept','最终验收',lead,'任务负责人','工作区',
      stage < 4 ? 'queued' : stage === 4 ? 'running' : 'done',
      '按同一版本检查两份交付物与核对记录。',stage === 5 ? '已验收 '+version : '等待验收决定','accept');
    edge('review','accept');

    if (stage === 0 && waiting) {
      if (enabled(agents,'codex')) action('start-draft','启动 Codex 起草');
      else action('settings','去设置添加 Codex');
    } else if (stage === 0) action('submit','提交 Codex 草稿');
    else if (stage === 1) {
      action('return','退回并追加修订');
      action('pass','初稿合格，送事实复核');
    } else if (stage === 2 && waiting) {
      if (!enabled(agents,'antigravity')) action('settings','去设置添加 Antigravity');
      for (const agent of agents) action('assign:'+agent.id,agent.id === 'antigravity' ? '启动 Antigravity 修订' : '改派给 '+agent.name);
    } else if (stage === 2) action('revise','提交 '+editor.name+' 修订稿');
    else if (stage === 3) action('review','完成 DSH 事实复核');
    else if (stage === 4) action('accept','Super-Agent 验收通过');

    if (stage > 0) files.push({title:'v1 · Codex 初稿',detail:revision ? '已退回。纪要 A 第 3 段的设备清册漏录。' :
      stage === 5 ? 'Super-Agent 已验收。' : '含行动清单.xlsx 和事项简报.docx。'});
    if (revision && stage >= 3) files.push({title:'v2 · '+editor.name+' 修订稿',detail:stage === 5 ? 'Super-Agent 已验收修订稿。' : '已补录设备清册，保留原稿和对应出处。'});
    const status = [waiting ? '等待执行者' : '正在起草','检查初稿',waiting ? '等待改派' : '正在修订','事实复核中','等待最终验收','已验收'][stage];
    const localNode = nodes.find(item=>item.source==='本地代理' && item.status==='running');
    return {nodes,edges,actions,files,status,version:revision ? (editor.id===plannedEditor.id ? 2 : 3) : 1,
      inFlightAgents:localNode ? [localNode.id === 'draft' ? 'codex' : editor.id] : []};
  }

  function apply(task,id,agents) {
    if (!project(task,agents).actions.some(action=>action.id===id) || id==='settings') return;
    let text;
    if (id==='start-draft') {task.waiting=false; text='Codex 开始起草。';}
    if (id==='submit') {task.stage=1; text='Codex 提交初稿 v1，Super-Agent 开始检查。';}
    if (id==='pass') {task.stage=3; task.outcome='direct'; text='初稿通过检查，DSH 复核助手开始核对 v1。';}
    if (id==='return') {
      task.stage=2; task.outcome='revision'; task.waiting=!enabled(agents,'antigravity');
      text='Super-Agent 退回 v1：漏录设备清册。AI Workspace 追加 Antigravity 修订，后续复核改为等待 v2。';
      if (task.waiting) text+=' Antigravity 当前不可用，等待改派。';
    }
    if (id.startsWith('assign:')) {
      const {id:agentId,name,protocol} = agents.find(agent=>agent.id===id.slice(7));
      task.revisionAgent={id:agentId,name,protocol}; task.waiting=false;
      text=agentId===plannedEditor.id ? name+' 开始修订。' : '原定 Antigravity 不可用，修订步骤改派给 '+name+'，其他依赖照旧。';
    }
    if (id==='revise') {task.stage=3; text=(task.revisionAgent || plannedEditor).name+' 提交修订稿 v2，DSH 开始复核新版。';}
    if (id==='review') {task.stage=4; text='DSH 完成事实核对，材料转交 Super-Agent 验收。';}
    if (id==='accept') {task.stage=5; text='Super-Agent 验收通过 '+(task.outcome==='revision'?'v2':'v1')+'，文件已准备交付。';}
    if (text) task.history.push(event(text));
  }
  return {title:'项目周会简报',description:'对照两份会议纪要和上周事项表，制作行动清单与一页简报。',initial,project,apply};
})();

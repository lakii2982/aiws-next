/*
 * 第二个独立任务样例：场地比选摘要。
 * 宿主保存 task 对象，传入当前可用的本地 agents，然后只负责按 project()
 * 返回的数据画图及把 action 交给 apply()。本文件不读写 DOM 和 localStorage。
 */
(function () {
  'use strict';

  function hasAgent(agents, id) {
    return Array.isArray(agents) && agents.some(function (agent) {
      return agent && agent.id === id && agent.enabled !== false && agent.removed !== true && agent.available !== false;
    });
  }

  function time() {
    return new Date().toLocaleTimeString('zh-CN', {
      hour: '2-digit', minute: '2-digit', hour12: false
    });
  }

  function addHistory(task, text) {
    task.history = Array.isArray(task.history) ? task.history : [];
    task.history.push({ time: time(), text: text });
  }

  function node(id, title, agent, source, protocol, status, label, evidence, output, kind) {
    return {
      id: id,
      title: title,
      agent: agent,
      source: source,
      protocol: protocol,
      status: status,
      label: label,
      evidence: evidence,
      output: output,
      kind: kind || 'work'
    };
  }

  function initial(agents) {
    var kimiAvailable = hasAgent(agents, 'kimi');
    return {
      kind: 'venue-comparison',
      kimiStarted: kimiAvailable,
      kimiDone: false,
      dshDone: false,
      summaryDone: false,
      accepted: false,
      history: [
        { time: '10:02', text: 'AI Workspace 已登记三处场地资料、预算表和活动人数。' },
        {
          time: '10:03',
          text: kimiAvailable
            ? 'Kimi 与 DSH 两条核对支路已同时开始。'
            : 'DSH 已开始核对。Kimi 尚未配置，费用核对等待改派。'
        }
      ]
    };
  }

  function project(task, agents) {
    task = task || initial(agents);
    var kimiAvailable = hasAgent(agents, 'kimi');
    var kimiRunning = task.kimiStarted && !task.kimiDone;
    var kimiStatus = task.kimiDone ? 'done' : (kimiRunning ? 'running' : 'blocked');
    var dshStatus = task.dshDone ? 'done' : 'running';
    var bothDone = task.kimiDone && task.dshDone;
    var summaryStatus = task.summaryDone ? 'done' : (bothDone ? 'running' : 'queued');
    var acceptanceStatus = task.accepted ? 'done' : (task.summaryDone ? 'running' : 'queued');
    var actions = [];

    if (!task.kimiStarted && kimiAvailable) {
      actions.push({ id: 'start-kimi', label: '启动 Kimi 费用核对' });
    }
    if (kimiRunning) actions.push({ id: 'finish-kimi', label: '完成 Kimi 费用核对' });
    if (!task.dshDone) actions.push({ id: 'finish-dsh', label: '完成 DSH 条件核对' });
    if (bothDone && !task.summaryDone) actions.push({ id: 'finish-summary', label: '完成比选摘要' });
    if (task.summaryDone && !task.accepted) actions.push({ id: 'accept', label: 'Super-Agent 验收通过' });

    const progress = bothDone ? '正在汇总' : !task.kimiStarted ? (kimiAvailable ? '等待启动费用核对' : '等待费用核对代理') : task.dshDone ? '费用核对中' : task.kimiDone ? '条件核对中' : '并行核对中';
    return {
      version: 1,
      status: task.accepted ? '已验收' : task.summaryDone ? '等待最终验收' : progress,
      nodes: [
        node(
          'materials', '整理比选输入', 'AI Workspace', '工作区资料', '内部记录', 'done', '已完成',
          '三处场地报价、容量说明、活动人数和预算上限。', '比选输入清单 · v1', 'input'
        ),
        node(
          'cost', '核对报价与预算口径', 'Kimi', '本地代理', kimiRunning || task.kimiDone ? 'ACP' : '尚无实际连接', kimiStatus,
          task.kimiDone ? '已完成' : (kimiRunning ? '执行中' : (kimiAvailable ? '可启动' : '待配置')),
          task.kimiDone ? '三份报价的税率、餐标和超时费已逐项标明。' : (kimiRunning ? '核对报价单与预算表。' : (kimiAvailable ? 'Kimi 已恢复可用，等待显式启动。' : 'Kimi 不在可用名单中，尚未派工。')),
          task.kimiDone ? '费用核对表 · v1' : '等待费用核对', 'work'
        ),
        node(
          'constraint', '核对容量、交通与档期', 'DSH 资料助手', 'DSH 子代理', '宿主会话', dshStatus,
          task.dshDone ? '已完成' : '执行中',
          task.dshDone ? '容量、地铁距离和可用日期均已标明出处。' : '从说明资料抽取容量、交通和档期。',
          task.dshDone ? '条件核对表 · v1' : '等待条件核对', 'work'
        ),
        node(
          'summary', '汇合证据并形成比选摘要', 'DSH 汇总助手', 'DSH 子代理', summaryStatus === 'queued' ? '尚无实际连接' : '宿主会话', summaryStatus,
          task.summaryDone ? '已完成' : (bothDone ? '执行中' : '等待两条核对完成'),
          bothDone ? 'AI Workspace 已确认两条结论齐备，DSH 只汇总已完成的结果。' : 'AI Workspace 等待两条独立支路均提交可读结果。',
          task.summaryDone ? '场地比选摘要 · v1' : '等待汇总', 'join'
        ),
        node(
          'accept', '核对交付版本并验收', 'Super-Agent', '验收流程', acceptanceStatus === 'queued' ? '尚无实际连接' : '工作区记录', acceptanceStatus,
          task.accepted ? '已验收' : (task.summaryDone ? '待验收' : '等待摘要'),
          task.summaryDone ? '核对摘要是否同时覆盖预算与场地条件。' : '等待可验收的摘要版本。',
          task.accepted ? '验收记录 · v1' : '等待验收', 'accept'
        )
      ],
      edges: [
        { from: 'materials', to: 'cost', label: '报价与预算' },
        { from: 'materials', to: 'constraint', label: '场地资料' },
        { from: 'cost', to: 'summary', label: '费用结论' },
        { from: 'constraint', to: 'summary', label: '条件结论' },
        { from: 'summary', to: 'accept', label: '受检版本' }
      ],
      files: (function () {
        var files = [{ title: '比选输入清单 · v1', detail: '三处场地资料、预算表和活动人数已登记。' }];
        if (task.kimiDone) files.push({ title: '费用核对表 · v1', detail: 'Kimi 已标明报价口径。' });
        if (task.dshDone) files.push({ title: '条件核对表 · v1', detail: 'DSH 已标明容量、交通和档期。' });
        if (task.summaryDone) files.push({
          title: '场地比选摘要 · v1',
          detail: task.accepted ? '已验收。预算、容量、交通与档期都有来源。' : '等待 Super-Agent 验收。'
        });
        return files;
      }()),
      actions: actions,
      inFlightAgents: kimiRunning ? ['kimi'] : []
    };
  }

  function apply(task, action, agents) {
    if (!task || !action) return task;
    var projection = project(task, agents);
    var permitted = projection.actions.some(function (item) { return item.id === action; });
    if (!permitted) return task;

    if (action === 'start-kimi') {
      task.kimiStarted = true;
      addHistory(task, 'Kimi 经 ACP 开始费用核对。');
    } else if (action === 'finish-kimi') {
      task.kimiDone = true;
        addHistory(task, task.dshDone
          ? 'Kimi 已提交费用核对表，两条核对结果已齐备，可进入汇总。'
          : 'Kimi 已提交费用核对表，等待 DSH 条件核对。');
    } else if (action === 'finish-dsh') {
      task.dshDone = true;
      addHistory(task, task.kimiDone
        ? 'DSH 子代理已提交条件核对表，两条核对结果已齐备，可进入汇总。'
        : 'DSH 子代理已提交容量、交通和档期核对表，等待 Kimi 费用核对。');
    } else if (action === 'finish-summary') {
      task.summaryDone = true;
      addHistory(task, 'DSH 汇总助手已将两条核对结果汇合为场地比选摘要 v1。');
    } else if (action === 'accept') {
      task.accepted = true;
      addHistory(task, 'Super-Agent 已验收场地比选摘要 v1。');
    }
    return task;
  }

  window.parallelTask = {
    title: '场地比选摘要',
    description: '把费用核对与场地条件核对并行完成，再汇合为可验收的比选摘要。',
    initial: initial,
    project: project,
    apply: apply
  };
}());

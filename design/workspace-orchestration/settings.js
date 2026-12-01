const AGENT_PRESETS = [
  { id: "antigravity", name: "Antigravity", protocol: "ACP" },
  { id: "kimi", name: "Kimi", protocol: "ACP" },
  { id: "opencode", name: "OpenCode", protocol: "ACP" },
  { id: "dsh-cli", name: "DeepSeek Harness", protocol: "ACP" },
  { id: "codex", name: "Codex", protocol: "exec" },
  { id: "custom-acp", name: "自定义 ACP", protocol: "ACP", custom: true },
];

function settingProtocolCopy(protocol) {
  return protocol === "ACP"
    ? "ACP 优先。通过受支持的协议会话派发和回收状态。"
    : "exec 例外。本机当前适配器使用 codex exec。";
}

function settingAgentMeta(agent) {
  if (tasksUsing(agent.id).length > 0) {
    return "正在执行：" + tasksUsing(agent.id).join("、") + "。";
  }
  return agent.command || (agent.protocol==="exec" ? "本地命令行适配器" : "优先使用 ACP 会话");
}

function settingPreset() {
  return AGENT_PRESETS.find((preset) => preset.id === $("agentPreset").value);
}

function settingOpenForm(open) {
  const form = $("addForm");
  form.hidden = !open;
  $("addOpen").hidden = open;
  if (open) {
    $("agentPreset").focus();
  }
}

function settingSetPresetFields() {
  const preset = settingPreset();
  const isCustom = Boolean(preset && preset.custom);
  $("customFields").hidden = !isCustom;
  $("agentName").required = isCustom;
  $("agentCommand").required = isCustom;
  $("agentName").value = isCustom ? "" : (preset ? preset.name : "");
  $("agentCommand").value = "";
  $("agentPreference").textContent = preset
    ? settingProtocolCopy(preset.protocol)
    : "请选择一个代理类型。";
}

function settingCustomId(name) {
  const normalized = name.trim().normalize("NFKC").toLocaleLowerCase();
  return normalized ? "custom-acp-" + normalized : "";
}

function settingAddAgent(event) {
  event.preventDefault();
  const preset = settingPreset();
  if (!preset) {
    showNotice("请选择一个本地代理类型。");
    return;
  }

  const name = preset.custom ? $("agentName").value.trim() : preset.name;
  const command = preset.custom ? $("agentCommand").value.trim() : "";
  const id = preset.custom ? settingCustomId(name) : preset.id;
  if (!name || (preset.custom && !command) || !id) {
    showNotice("请填写自定义 ACP 的名称和可执行文件。输入只用于模拟，不会被执行。");
    return;
  }
  if (findAgent(id)) {
    showNotice(`${name} 已在可用代理名单中。无需重复添加。`);
    return;
  }

  if (preset.custom && (!command.startsWith("/") || /[\n\r]/.test(command))) {
    showNotice("请输入可执行文件的绝对路径。");
    return;
  }
  if (agents.some(agent=>agent.name.normalize("NFKC").toLocaleLowerCase()===name.normalize("NFKC").toLocaleLowerCase())) {
    showNotice("这个显示名称已被使用。");
    return;
  }
  agents.push({id, name, protocol:preset.protocol, ...(preset.custom ? {command} : {})});
  settingOpenForm(false);
  saveAgents();
  showNotice(`已添加 ${name}。这里只保存原型设置，未执行任何命令。`);
  refresh();
}

function settingRemoveAgent(agent) {
  const position = agents.findIndex((candidate) => candidate.id === agent.id);
  if (position < 0) {
    showNotice("该代理已不在可用名单中。");
    return;
  }
  agents.splice(position, 1);
  const continuing = tasksUsing(agent.id).length > 0
    ? "已有运行仍可在原任务中查看。"
    : "不会影响历史记录。";
  saveAgents();
  showNotice(`已移除 ${agent.name}，后续步骤将重新选择代理。${continuing}`);
  refresh();
}

function renderSettings() {
  const rows = $("agentRows");
  rows.replaceChildren();

  for (const agent of agents) {
    const row = el("div", "agentRow");
    const identity = el("div", "agentIdentity");
    const symbol = el("span", "agentSymbol", agent.protocol === "ACP" ? "◇" : "›_");
    symbol.setAttribute("aria-hidden", "true");
    const copy = el("div", "agentCopy");
    copy.append(
      el("div", "agentName", agent.name),
      el("div", "agentMeta", settingAgentMeta(agent)),
    );
    identity.append(symbol, copy);
    row.append(identity, el("span", "protocolPill", agent.protocol));

    const remove = el("button", "subtleButton", "移除");
    remove.type = "button";
    remove.setAttribute("aria-label", `移除 ${agent.name}`);
    remove.addEventListener("click", () => settingRemoveAgent(agent));
    row.append(remove);
    rows.append(row);
  }

  if (!agents.length) {
    rows.append(el("p", "agentMeta", "暂无可用于未来派单的本地代理。历史运行不会受影响。"));
  }

  const select = $("agentPreset");
  if (!select.options.length) {
    for (const preset of AGENT_PRESETS) {
      const option = document.createElement("option");
      option.value = preset.id;
      option.textContent = preset.name;
      select.append(option);
    }
  }
  $("addForm").onsubmit = settingAddAgent;
  $("agentPreset").onchange = settingSetPresetFields;
  $("addOpen").onclick = () => {
    const candidate = AGENT_PRESETS.find(item => item.custom || !findAgent(item.id));
    select.value = candidate.id;
    settingSetPresetFields();
    settingOpenForm(true);
  };
  $("addCancel").onclick = () => settingOpenForm(false);
}

window.__ModuleLoader__.load({
	id: "aiws-next",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let react_jsx_runtime = require("react/jsx-runtime");
		//#region src/office-client/contract.ts
		function normalizeWorkTags(tags) {
			return [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))];
		}
		//#endregion
		//#region src/office-client/presentation.tsx
		const statuses = {
			"awaiting-authorization": "等待授权",
			active: "执行已授权",
			paused: "已暂停",
			stopped: "已停止",
			"awaiting-plan": "等待制定计划",
			"waiting-material": "等待材料",
			waiting: "等待前置步骤",
			"waiting-dependency": "等待前置步骤",
			"waiting-authorization": "等待授权",
			"waiting-agent": "等待代理",
			queued: "等待启动",
			pending: "待处理",
			planned: "已计划",
			ready: "可启动",
			blocked: "待处理阻塞",
			"start-unknown": "启动状态未确认",
			"launch-unconfirmed": "启动状态未确认",
			"start-unconfirmed": "启动状态未确认",
			claimed: "已认领，待提交",
			starting: "正在启动",
			submitting: "等待入口受理",
			accepted: "已受理",
			running: "执行中",
			reconciling: "正在对账",
			"not-started": "确认尚未启动",
			conflicting: "运行证据待核实",
			unknown: "状态待核实",
			failed: "失败",
			rejected: "已拒绝",
			canceled: "已取消",
			cancelled: "已取消",
			interrupted: "已中断",
			done: "已完成",
			completed: "已完成",
			succeeded: "已完成",
			success: "已完成",
			"draft-delivered": "初稿已交付",
			superseded: "已替代",
			historical: "历史步骤",
			removed: "已撤下",
			withdrawn: "已撤下",
			skipped: "已跳过",
			received: "已接收",
			available: "可用",
			mentioned: "已登记引用",
			missing: "缺少材料",
			invalid: "材料不可用",
			unavailable: "材料不可用",
			prepared: "待呈现",
			presenting: "正在呈现",
			delivered: "已交付",
			presented: "已交付",
			verified: "已核验",
			passed: "通过",
			pass: "通过",
			"needs-changes": "需修改",
			revise: "需修改",
			"missing-material": "缺材料"
		};
		const roles = {
			prepare: "准备",
			produce: "制作",
			check: "确定性检查",
			review: "独立复核",
			revise: "修订",
			revision: "修订"
		};
		const sources = {
			attachment: "对话附件",
			path: "本地文件",
			"local-path": "本地文件",
			project: "项目资料",
			"project-file": "项目资料"
		};
		const capabilities = {
			prepare: "准备",
			produce: "制作",
			review: "独立复核",
			revise: "修订",
			file: "文件处理",
			code: "编程",
			text: "文本处理",
			spreadsheet: "表格处理"
		};
		const statusLabel = (state) => statuses[state] ?? state;
		const roleLabel = (role) => roles[role] ?? role;
		const capabilityLabel = (capability) => capabilities[capability] ?? capability;
		const protocolLabel = (protocol) => ({
			acp: "ACP",
			cli: "官方 CLI",
			dsh: "DSH",
			"native-cli": "官方 CLI"
		})[protocol.toLowerCase()] ?? protocol;
		function formatTime(timestamp) {
			const date = new Date(timestamp);
			return Number.isFinite(date.valueOf()) ? date.toLocaleString() : timestamp;
		}
		function OpenFileButton({ file, openFile }) {
			const operation = (0, react.useRef)();
			const [busy, setBusy] = (0, react.useState)(false);
			const [error, setError] = (0, react.useState)();
			(0, react.useEffect)(() => () => {
				operation.current?.abort();
			}, []);
			async function open() {
				if (operation.current) return;
				const request = new AbortController();
				operation.current = request;
				setBusy(true);
				setError(void 0);
				try {
					const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12e3)]);
					if (!await openFile(file.id, signal)) throw new Error("无法在本机打开此文件。");
					signal.throwIfAborted();
				} catch (failure) {
					if (!request.signal.aborted) setError(failure instanceof Error ? failure.message : "无法在本机打开此文件。");
				} finally {
					if (!request.signal.aborted) setBusy(false);
					operation.current = void 0;
				}
			}
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
				type: "button",
				className: "aiws-office-button",
				disabled: busy,
				"aria-label": `打开文件 ${file.name}`,
				onClick: () => {
					open();
				},
				children: busy ? "正在打开…" : "打开文件"
			}), error && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
				role: "alert",
				children: error
			})] });
		}
		function FileList({ files, openFile }) {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ul", {
				className: "aiws-office-records",
				children: files.map((file) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("li", { children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: file.name }),
					file.version && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["版本 ", /* @__PURE__ */ (0, react_jsx_runtime.jsx)("code", { children: file.version })] }),
					file.sha256 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["SHA-256 ", /* @__PURE__ */ (0, react_jsx_runtime.jsx)("code", { children: file.sha256 })] }),
					file.path && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["位置 ", /* @__PURE__ */ (0, react_jsx_runtime.jsx)("code", { children: file.path })] }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(OpenFileButton, {
						file,
						openFile
					})] })
				] }, file.id))
			});
		}
		function CoverageDetails({ covered, evidence, pending }) {
			const facts = [
				{
					label: "覆盖范围",
					values: covered
				},
				{
					label: "来源证据",
					values: evidence
				},
				{
					label: "待核",
					values: pending
				}
			].filter((fact) => fact.values.length > 0);
			if (!facts.length) return null;
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("dl", {
				className: "aiws-office-facts aiws-office-coverage",
				children: facts.map(({ label, values }) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("dt", { children: label }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("dd", { children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ul", { children: values.map((value, index) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("li", { children: value }, index)) }) })] }, label))
			});
		}
		function MaterialList({ materials }) {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ul", {
				className: "aiws-office-records",
				children: materials.map((material, index) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("li", { children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: material.name }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [
						sources[material.source] ?? material.source,
						" · ",
						statusLabel(material.state),
						material.superseded && " · 历史版本"
					] }),
					material.version && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["版本 ", /* @__PURE__ */ (0, react_jsx_runtime.jsx)("code", { children: material.version })] }),
					material.reference && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["来源 ", /* @__PURE__ */ (0, react_jsx_runtime.jsx)("code", { children: material.reference })] }),
					material.reason && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: material.reason })
				] }, `${material.id}/${index}`))
			});
		}
		//#endregion
		//#region src/office-client/rpc.ts
		var OfficeRpcError = class extends Error {
			code;
			constructor(code, message) {
				super(message);
				this.code = code;
			}
		};
		async function call(rpc, method, args, signal) {
			const result = await rpc.call("/api", `aiwsOffice/${method}`, { args }, signal);
			if (!result.ok) throw new OfficeRpcError(result.error.code, result.error.message);
			return result.value;
		}
		const officeRpc = {
			snapshot: (rpc, sessionId, signal, fresh = false) => call(rpc, "snapshot", fresh ? {
				sessionId,
				fresh
			} : { sessionId }, signal),
			listAgents: (rpc, signal) => call(rpc, "listAgents", {}, signal),
			setAgent: (rpc, id, enabled, signal) => call(rpc, "setAgent", {
				id,
				enabled
			}, signal),
			setAgentTags: (rpc, id, tags, signal) => call(rpc, "setAgentTags", {
				id,
				tags
			}, signal),
			probeAgent: (rpc, id, signal) => call(rpc, "probeAgent", { id }, signal),
			openFile: (rpc, sessionId, id, signal) => call(rpc, "openFile", {
				sessionId,
				id
			}, signal)
		};
		//#endregion
		//#region src/office-client/office.css?raw
		var office_default = ".aiws-office {\n  --office-line: color-mix(in srgb, currentColor 16%, transparent);\n  --office-fill: color-mix(in srgb, currentColor 3.5%, transparent);\n  --office-muted: color-mix(in srgb, currentColor 70%, transparent);\n  --office-accent: light-dark(#3159a8, #99b6ff);\n  --office-success: light-dark(#166846, #86d5a8);\n  --office-attention: light-dark(#9a4825, #ffb28a);\n  box-sizing: border-box;\n  color: inherit;\n  font: inherit;\n  font-size: 13px;\n  line-height: 1.55;\n  max-width: 100%;\n  min-width: 0;\n  overflow-wrap: anywhere;\n}\n.aiws-office *, .aiws-office *::before, .aiws-office *::after { box-sizing: inherit; }\n.aiws-office-flow { height: 100%; overflow: auto; padding: 22px clamp(14px, 3.4vw, 38px) 32px; }\n.aiws-office-settings { padding: 20px 12px 28px; }\n.aiws-office h2, .aiws-office h3, .aiws-office p { margin: 0; }\n.aiws-office h2 { font-size: 19px; font-weight: 650; line-height: 1.4; }\n.aiws-office h3 { font-size: 14px; font-weight: 650; line-height: 1.4; }\n.aiws-office p + p { margin-block-start: 3px; }\n.aiws-office ul, .aiws-office ol, .aiws-office dl { margin-block: 0; }\n.aiws-office summary { cursor: pointer; font-weight: 600; }\n.aiws-office code { font-size: .92em; }\n.aiws-office > details {\n  margin-block-start: 13px;\n  padding: 10px 13px;\n  border: 1px solid var(--office-line);\n  border-radius: 8px;\n}\n.aiws-office-toolbar { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; }\n.aiws-office-toolbar > div { min-width: 0; }\n.aiws-office-toolbar h2 + p, .aiws-office-toolbar h3 + p { margin-block-start: 4px; }\n.aiws-office-muted { color: var(--office-muted); }\n.aiws-office > .aiws-office-muted { margin-block-start: 12px; }\n.aiws-office-button {\n  border: 1px solid var(--office-line);\n  border-radius: 7px;\n  background: var(--office-fill);\n  color: inherit;\n  cursor: pointer;\n  flex-shrink: 0;\n  font: inherit;\n  line-height: 1.35;\n  padding: 6px 10px;\n}\n.aiws-office-button:hover:not(:disabled) { background: color-mix(in srgb, currentColor 10%, transparent); }\n.aiws-office-button:disabled { cursor: default; opacity: .55; }\n.aiws-office :focus-visible { outline: 2px solid var(--office-accent); outline-offset: 2px; }\n.aiws-office .aiws-office-notice {\n  background: var(--office-fill);\n  border-inline-start: 2px solid var(--office-line);\n  margin-block: 12px;\n  padding: 8px 12px;\n}\n.aiws-office-task-facts {\n  display: flex;\n  flex-wrap: wrap;\n  gap: 6px 16px;\n  margin-block: 12px;\n  color: var(--office-muted);\n}\n.aiws-office-task-facts strong { color: inherit; }\n.aiws-office-view-switch { display: flex; flex-wrap: wrap; gap: 6px; margin-block: 12px; }\n.aiws-office-view-switch button[aria-pressed=\"true\"] {\n  border-color: var(--office-accent);\n  color: var(--office-accent);\n  font-weight: 650;\n}\n.aiws-office-work-results { display: grid; gap: 10px; }\n.aiws-office-work-result { border: 1px solid var(--office-line); border-radius: 9px; padding: 12px 14px; }\n.aiws-office-work-result > header { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 10px; }\n.aiws-office-priority { color: var(--office-accent); font-weight: 650; }\n.aiws-office-work-result > :not(header) { margin-block-start: 8px; }\n.aiws-office-work-label { font-weight: 600; }\n.aiws-office-work-version > :not(:first-child) { margin-block-start: 8px; }\n.aiws-office-version-choice { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 10px; }\n.aiws-office-version-choice select { flex-shrink: 1; max-width: 100%; min-width: 0; }\n.aiws-office .aiws-office-coverage { display: grid; gap: 4px; }\n.aiws-office-coverage > div { display: grid; gap: 0 12px; grid-template-columns: 6em minmax(0, 1fr); }\n.aiws-office-coverage ul, .aiws-office-work-pending ul { padding-inline-start: 16px; }\n.aiws-office-viewport {\n  border: 1px solid var(--office-line);\n  border-radius: 9px;\n}\n.aiws-office-zoom {\n  display: flex;\n  justify-content: flex-end;\n  align-items: center;\n  gap: 2px;\n  padding: 5px 8px;\n  border-block-end: 1px solid var(--office-line);\n}\n.aiws-office-zoom button, .aiws-office-archive > button {\n  border: 0;\n  border-radius: 5px;\n  background: transparent;\n  color: inherit;\n  cursor: pointer;\n  font: inherit;\n  font-variant-numeric: tabular-nums;\n  padding: 4px 8px;\n}\n.aiws-office-zoom button:is(:first-child, :nth-child(3)) { font-size: 18px; line-height: 20px; width: 30px; }\n.aiws-office-zoom button:nth-child(2) { min-width: 56px; }\n.aiws-office-zoom button:last-child { margin-inline-start: 6px; }\n.aiws-office-zoom button:disabled { opacity: .4; cursor: default; }\n.aiws-office-zoom button:hover:enabled, .aiws-office-archive > button:hover { background: var(--office-fill); }\n.aiws-office-zoom button[aria-pressed=\"true\"] { background: var(--office-fill); color: var(--office-accent); }\n.aiws-office-graph-scroll {\n  background: radial-gradient(var(--office-line) 1px, transparent 1px) 0 0 / 18px 18px;\n  overflow: auto;\n}\n.aiws-office-scaled { overflow: clip; margin-inline: auto; }\n.aiws-office-graph { position: relative; transform-origin: top left; }\n.aiws-office-resize {\n  display: grid;\n  place-items: center;\n  height: 18px;\n  border-block-start: 1px solid var(--office-line);\n  cursor: ns-resize;\n  touch-action: none;\n  user-select: none;\n}\n.aiws-office-resize::before {\n  content: '';\n  width: 42px;\n  height: 4px;\n  border-radius: 2px;\n  background: var(--office-line);\n}\n.aiws-office-resize:is(:hover, :active, :focus-visible)::before { background: var(--office-accent); }\n.aiws-office-archive {\n  border: 1px solid var(--office-line);\n  border-radius: 8px;\n  margin-block-start: 13px;\n}\n.aiws-office-archive > button {\n  width: 100%;\n  text-align: start;\n  font-weight: 600;\n  padding: 10px 13px;\n}\n.aiws-office-archive > button::before { content: '▸'; display: inline-block; margin-inline-end: 8px; }\n.aiws-office-archive > button[aria-expanded=\"true\"]::before { transform: rotate(90deg); }\n.aiws-office-archive-cards {\n  display: grid;\n  grid-template-columns: repeat(auto-fill, minmax(min(100%, 200px), 1fr));\n  gap: 10px;\n  padding: 0 12px 12px;\n}\n.aiws-office-archive .aiws-office-detail { margin: 0 12px 12px; }\n.aiws-office-graph .aiws-office-node { position: absolute; }\n.aiws-office-edges { position: absolute; inset: 0; pointer-events: none; color: var(--office-muted); }\n.aiws-office-edges > path { fill: none; stroke: currentColor; stroke-width: 1.4; }\n.aiws-office-edges > path[data-kind=\"checkpoint\"] { stroke: var(--office-accent); stroke-width: 1.8; stroke-dasharray: 2 4; }\n.aiws-office-edges > path[data-kind=\"revision\"] { stroke: var(--office-attention); stroke-dasharray: 6 4; }\n.aiws-office-node {\n  min-width: 0;\n  display: flex;\n  flex-direction: column;\n  align-items: flex-start;\n  justify-content: center;\n  gap: 3px;\n  padding: 8px 12px;\n  border: 1px solid var(--office-line);\n  border-radius: 8px;\n  background: light-dark(#fff, #1b1d21);\n  color: inherit;\n  cursor: pointer;\n  font: inherit;\n  text-align: start;\n  overflow: hidden;\n}\n.aiws-office-node[aria-pressed=\"true\"], .aiws-office-node:hover { border-color: var(--office-accent); }\n.aiws-office-node span { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--office-muted); }\n.aiws-office-node strong {\n  display: -webkit-box;\n  -webkit-box-orient: vertical;\n  -webkit-line-clamp: 2;\n  overflow: hidden;\n  font-size: 14px;\n  line-height: 1.25;\n  margin-block: 2px 4px;\n}\n.aiws-office-node .aiws-office-node-state { font-weight: 650; }\n.aiws-office-node[data-tone=\"progress\"] .aiws-office-node-state { color: var(--office-accent); }\n.aiws-office-node[data-tone=\"success\"] .aiws-office-node-state { color: var(--office-success); }\n.aiws-office-node[data-tone=\"attention\"] .aiws-office-node-state { color: var(--office-attention); }\n.aiws-office-detail { margin-block-start: 14px; border: 1px solid var(--office-line); border-radius: 9px; padding: 12px 14px; }\n.aiws-office-detail details { margin-block-start: 10px; }\n.aiws-office-detail > .aiws-office-facts {\n  display: grid;\n  gap: 4px 14px;\n  grid-template-columns: minmax(86px, max-content) minmax(0, 1fr);\n  margin-block-start: 12px;\n}\n.aiws-office-facts dt { color: var(--office-muted); }\n.aiws-office-facts dd { margin: 0; white-space: pre-wrap; }\n.aiws-office .aiws-office-records { display: grid; gap: 8px; list-style: none; margin-block-start: 8px; padding: 0; }\n.aiws-office-records > li { display: grid; gap: 2px; min-width: 0; padding: 8px 10px; border-radius: 6px; background: var(--office-fill); }\n.aiws-office-records > li > span { white-space: pre-wrap; }\n.aiws-office-review { margin-block-start: 6px; }\n.aiws-office-review ul { padding-inline-start: 18px; }\n.aiws-office-settings-controls { align-items: center; margin-block: 16px 8px; }\n.aiws-office-agent-list { list-style: none; padding: 0; }\n.aiws-office-agent { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; padding: 12px 0; border-block-end: 1px solid var(--office-line); }\n.aiws-office-agent > div { min-width: 0; }\n.aiws-office-agent p { color: var(--office-muted); }\n.aiws-office-agent h3 + p { margin-block-start: 4px; }\n.aiws-office-agent-tags { display: grid; gap: 6px; margin-block-start: 8px; }\n.aiws-office-agent-tags textarea {\n  width: 100%;\n  min-width: 0;\n  resize: vertical;\n  border: 1px solid var(--office-line);\n  border-radius: 7px;\n  background: var(--office-fill);\n  color: inherit;\n  font: inherit;\n  padding: 6px 8px;\n}\n.aiws-office-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }\n.aiws-office-plan-card {\n  margin: 10px 0 4px;\n  border: 1px solid var(--office-line);\n  border-radius: 9px;\n  background: var(--office-fill);\n  overflow: hidden;\n}\n.aiws-office-plan-card > header {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: 12px;\n  padding: 9px 12px;\n  border-block-end: 1px solid var(--office-line);\n}\n.aiws-office-plan-card > header > span { color: var(--office-muted); font-size: 12px; }\n.aiws-office-plan-card > pre {\n  margin: 0;\n  padding: 11px 12px;\n  overflow: auto;\n  white-space: pre-wrap;\n  font: inherit;\n  line-height: 1.55;\n}\n.aiws-office .aiws-office-plan-timeline { list-style: none; margin-block-start: 14px; padding: 0; }\n.aiws-office-plan-event {\n  position: relative;\n  padding-inline-start: 24px;\n}\n.aiws-office-plan-event:not(:last-child) { padding-block-end: 16px; }\n.aiws-office-plan-event:not(:last-child)::after {\n  content: '';\n  position: absolute;\n  inset: 15px auto -5px 6px;\n  width: 1px;\n  background: var(--office-line);\n}\n.aiws-office-plan-marker {\n  position: absolute;\n  inset: 5px auto auto 2px;\n  width: 9px;\n  height: 9px;\n  border: 2px solid var(--office-muted);\n  border-radius: 50%;\n}\n.aiws-office-plan-event:first-child .aiws-office-plan-marker { border-color: var(--office-accent); background: var(--office-accent); }\n.aiws-office-plan-event:first-child strong { color: var(--office-accent); }\n.aiws-office-plan-content { display: grid; gap: 3px; }\n.aiws-office-plan-content > span { white-space: pre-wrap; }\n.aiws-office-plan-content > span:last-child { color: var(--office-muted); }\n@media (max-width: 460px) {\n  .aiws-office-agent { display: grid; }\n  .aiws-office-actions { justify-content: flex-start; }\n}\n";
		//#endregion
		//#region src/office-client/agents.tsx
		const checks = {
			connected: "连接可用",
			unavailable: "连接不可用",
			unverified: "连接待核实"
		};
		function AgentRow({ agent, disabled, change }) {
			const tagsInput = (0, react.useId)();
			const [tagDraft, setTagDraft] = (0, react.useState)();
			const protocol = agent.check?.protocol ?? agent.protocol;
			const eligible = agent.enabled ? "移除" : "添加";
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("li", {
				className: "aiws-office-agent",
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h3", { children: agent.name }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", { children: [
						agent.enabled ? "已启用派工" : "未启用派工",
						" · ",
						agent.available ? "已发现本地入口" : "当前未发现本地入口"
					] }),
					agent.capabilities.length > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", { children: ["适用工作 ", agent.capabilities.map(capabilityLabel).join("、")] }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", { children: ["工作标签 ", agent.workTags?.length ? agent.workTags.join("、") : "未设置"] }),
					protocol ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", { children: ["使用协议 ", protocolLabel(protocol)] }) : agent.preferredProtocol && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", { children: ["优先协议 ", protocolLabel(agent.preferredProtocol)] }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", { children: agent.check ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						checks[agent.check.state],
						" · ",
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("time", {
							dateTime: agent.check.at,
							children: formatTime(agent.check.at)
						}),
						agent.check.version && ` · ${agent.check.version}`
					] }) : "尚无连接检查" }),
					agent.check?.message && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", { children: agent.check.message }),
					tagDraft !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("form", {
						className: "aiws-office-agent-tags",
						onSubmit: async (event) => {
							event.preventDefault();
							if (await change({
								kind: "tags",
								agent,
								tags: normalizeWorkTags(tagDraft.split("\n"))
							})) setTagDraft(void 0);
						},
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("label", {
								htmlFor: tagsInput,
								children: "工作标签（每行一个）"
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("textarea", {
								id: tagsInput,
								rows: 3,
								disabled,
								value: tagDraft,
								onChange: (event) => setTagDraft(event.currentTarget.value)
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								className: "aiws-office-actions",
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									className: "aiws-office-button",
									type: "button",
									disabled,
									onClick: () => setTagDraft(void 0),
									children: "取消"
								}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									className: "aiws-office-button",
									type: "submit",
									disabled,
									"aria-label": `保存 ${agent.name} 的工作标签`,
									children: "保存标签"
								})]
							})
						]
					})
				] }), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					className: "aiws-office-actions",
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							className: "aiws-office-button",
							type: "button",
							disabled: disabled || tagDraft !== void 0,
							"aria-label": `编辑 ${agent.name} 的工作标签`,
							onClick: () => setTagDraft(agent.workTags?.join("\n") ?? ""),
							children: "编辑标签"
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							className: "aiws-office-button",
							type: "button",
							disabled: disabled || !agent.enabled && !agent.available,
							"aria-label": `${eligible} ${agent.name}`,
							onClick: () => {
								change({
									kind: "eligibility",
									agent
								});
							},
							children: eligible
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							className: "aiws-office-button",
							type: "button",
							disabled,
							"aria-label": `检查 ${agent.name} 的连接`,
							onClick: () => {
								change({
									kind: "probe",
									agent
								});
							},
							children: "检查连接"
						})
					]
				})]
			});
		}
		function LocalAgents({ connection, onStartWork }) {
			const state = (0, react.useSyncExternalStore)(connection.state.subscribe, connection.state.getSnapshot);
			const generation = (0, react.useSyncExternalStore)(connection.generation.subscribe, connection.generation.getSnapshot);
			const offline = state === "disconnected" || state === "connecting";
			const local = connection.isLoopback;
			const [agents, setAgents] = (0, react.useState)();
			const [busy, setBusy] = (0, react.useState)(false);
			const [error, setError] = (0, react.useState)();
			const [notice, setNotice] = (0, react.useState)();
			const operation = (0, react.useRef)();
			const load = (0, react.useCallback)(async (change) => {
				if (operation.current || !local || offline) return;
				const request = new AbortController();
				operation.current = request;
				const signal = AbortSignal.any([request.signal, AbortSignal.timeout(change?.kind === "probe" ? 45e3 : 15e3)]);
				setBusy(true);
				setError(void 0);
				setNotice(void 0);
				let acknowledged = false;
				try {
					if (change?.kind === "eligibility") acknowledged = await officeRpc.setAgent(connection.rpc, change.agent.id, !change.agent.enabled, signal);
					if (change?.kind === "tags") acknowledged = await officeRpc.setAgentTags(connection.rpc, change.agent.id, change.tags, signal);
					if (change?.kind === "probe") await officeRpc.probeAgent(connection.rpc, change.agent.id, signal);
					signal.throwIfAborted();
					const next = await officeRpc.listAgents(connection.rpc, signal);
					signal.throwIfAborted();
					setAgents(next);
					if (change) {
						const saved = next.find((agent) => agent.id === change.agent.id);
						if (change.kind === "eligibility") {
							const desired = !change.agent.enabled;
							if (Boolean(saved?.enabled) !== desired) throw new Error("派工资格尚未确认，刷新列表后可再试。");
							setNotice(`${desired ? "已添加" : "已移除"} ${change.agent.name}。`);
						} else if (change.kind === "tags") {
							const current = saved?.workTags ?? [];
							if (current.length !== change.tags.length || current.some((tag, index) => tag !== change.tags[index])) throw new Error("工作标签尚未确认，刷新列表后可再试。");
							setNotice(`已保存 ${change.agent.name} 的工作标签。`);
						} else {
							if (!saved?.check) throw new Error("连接检查结果暂时无法读取。");
							setNotice(`${saved.name} · ${checks[saved.check.state]}`);
						}
					}
					return true;
				} catch (failure) {
					if (request.signal.aborted) return;
					const denied = failure instanceof OfficeRpcError && /denied|forbidden|owner-required/u.test(failure.code);
					if (denied) setAgents(void 0);
					const message = denied ? "请在本机 DSH 桌面使用有管理权限的账号。" : failure instanceof Error ? failure.message : "代理设置暂时不可用。";
					setError(acknowledged ? `设置已提交，回读未确认。${message}` : message);
				} finally {
					if (operation.current === request) {
						operation.current = void 0;
						setBusy(false);
					}
				}
			}, [
				connection,
				local,
				offline
			]);
			(0, react.useEffect)(() => {
				if (offline || !local) setBusy(false);
				else load();
				return () => {
					operation.current?.abort();
					operation.current = void 0;
				};
			}, [
				generation,
				load,
				local,
				offline
			]);
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
				className: "aiws-office aiws-office-settings",
				"aria-label": "本地代理",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("style", { children: office_default }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("header", {
						className: "aiws-office-toolbar",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h2", { children: "本地代理" }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
							className: "aiws-office-muted",
							children: "已启用的代理使用本机 CLI 权限，可访问任务目录以外的文件和已登录服务。"
						})] }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							className: "aiws-office-button",
							type: "button",
							onClick: onStartWork,
							children: "打开工作主控"
						})]
					}),
					!local && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "aiws-office-notice",
						children: "请在本机 DSH 桌面管理代理。"
					}),
					local && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "aiws-office-toolbar aiws-office-settings-controls",
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
								className: "aiws-office-muted",
								children: busy ? "正在更新…" : "已移除代理的运行记录可在原任务查看。"
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								className: "aiws-office-button",
								type: "button",
								disabled: busy || offline,
								onClick: () => {
									load();
								},
								children: "刷新列表"
							})]
						}),
						offline && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
							className: "aiws-office-notice",
							role: "status",
							children: "DSH 连接已断开，恢复后将自动读取设置。"
						}),
						error && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
							className: "aiws-office-notice",
							role: "alert",
							children: error
						}),
						notice && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
							className: "aiws-office-notice",
							role: "status",
							children: notice
						}),
						agents?.length ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ul", {
							className: "aiws-office-agent-list",
							children: agents.map((agent) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(AgentRow, {
								agent,
								disabled: busy || offline,
								change: load
							}, agent.id))
						}) : agents && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
							className: "aiws-office-muted",
							children: "Agent Bridge 暂未返回可接入的代理。"
						})
					] })
				]
			});
		}
		//#endregion
		//#region src/office-client/paste.ts
		function installOfficePaste(doc, isOffice, pathFor) {
			const cardSelector = "[data-composer-card]";
			const editable = "input,textarea,select,[contenteditable]:not([contenteditable=\"false\"])";
			let lastCard = doc.activeElement?.closest(cardSelector) ?? null;
			function focus(event) {
				if (event.target instanceof Element) lastCard = event.target.closest(cardSelector) ?? lastCard;
			}
			function paste(event) {
				const transfer = event.clipboardData;
				if (event.defaultPrevented || !transfer?.files.length) return;
				const target = event.composedPath().find((item) => item instanceof Element);
				if (!target) return;
				let card = target.closest(cardSelector);
				if (target.closest(editable) && !target.closest("[data-composer-input]")) return;
				if (!card) {
					const foreground = [...doc.querySelectorAll("[aria-modal=\"true\"],dialog[open],[role=\"menu\"]")].at(-1);
					const eligible = [...doc.querySelectorAll(cardSelector)].filter((item) => !item.closest("[hidden],[inert]") && (!foreground || foreground.contains(item)) && item.querySelector("input[type=\"file\"]:enabled"));
					card = lastCard && eligible.includes(lastCard) ? lastCard : eligible.find((item) => item.closest("[data-slot=\"main.conversation\"]")) ?? (eligible.length === 1 ? eligible[0] : null);
				}
				const session = card?.closest("[data-conversation-session]")?.getAttribute("data-conversation-session");
				if (!session || !isOffice(session)) return;
				if ([...transfer.items].some((item) => item.kind === "file" && item.webkitGetAsEntry?.()?.isDirectory)) return;
				if (![...transfer.files].some((file) => pathFor(file))) return;
				const upload = new DataTransfer();
				for (const type of transfer.types) if (type !== "Files") upload.setData(type, transfer.getData(type));
				for (const file of transfer.files) upload.items.add(new File([file], file.name, {
					type: file.type,
					lastModified: file.lastModified
				}));
				const forwarded = new ClipboardEvent("paste", {
					clipboardData: upload,
					bubbles: true,
					composed: true,
					cancelable: true
				});
				if (!target.dispatchEvent(forwarded)) {
					event.preventDefault();
					event.stopImmediatePropagation();
				}
			}
			doc.addEventListener("focusin", focus, true);
			doc.addEventListener("paste", paste, true);
			return () => {
				doc.removeEventListener("focusin", focus, true);
				doc.removeEventListener("paste", paste, true);
			};
		}
		//#endregion
		//#region src/office-client/graph.tsx
		const CARD_WIDTH = 210;
		const CARD_HEIGHT = 134;
		const COLUMN = 264;
		const ROW = 151;
		const GUTTER = 14;
		function layout(steps) {
			const byId = new Map(steps.map((step) => [step.id, step]));
			const edges = [];
			for (const step of steps) {
				const predecessors = new Set(step.dependencies);
				for (const dependency of predecessors) if (dependency !== step.retryOf && byId.has(dependency)) edges.push({
					from: dependency,
					to: step.id,
					kind: "dependency"
				});
				for (const checkpoint of new Set(step.checkpointDependencies)) if (checkpoint !== step.retryOf && !predecessors.has(checkpoint) && byId.has(checkpoint)) edges.push({
					from: checkpoint,
					to: step.id,
					kind: "checkpoint"
				});
				if (step.retryOf && byId.has(step.retryOf)) edges.push({
					from: step.retryOf,
					to: step.id,
					kind: "revision"
				});
			}
			const parents = /* @__PURE__ */ new Map();
			for (const edge of edges) parents.set(edge.to, [...parents.get(edge.to) ?? [], edge.from]);
			const depths = /* @__PURE__ */ new Map();
			function depth(id, visiting) {
				const existing = depths.get(id);
				if (existing !== void 0) return existing;
				if (visiting.has(id)) return 0;
				visiting.add(id);
				const rank = Math.max(0, ...(parents.get(id) ?? []).map((parent) => depth(parent, visiting) + 1));
				visiting.delete(id);
				depths.set(id, rank);
				return rank;
			}
			const rows = /* @__PURE__ */ new Map();
			for (const step of steps) depth(step.id, /* @__PURE__ */ new Set());
			const overpasses = edges.filter((edge) => depths.get(edge.to) - depths.get(edge.from) > 1);
			const overhead = overpasses.length * 8;
			return {
				edges,
				points: new Map(steps.map((step) => {
					const column = depths.get(step.id);
					const row = rows.get(column) ?? 0;
					rows.set(column, row + 1);
					return [step.id, {
						x: GUTTER + column * COLUMN,
						y: GUTTER + overhead + row * ROW
					}];
				})),
				width: 28 + Math.max(0, ...depths.values()) * COLUMN + CARD_WIDTH,
				height: 28 + overhead + Math.max(0, ...rows.values()) * ROW - ROW + CARD_HEIGHT,
				overpasses
			};
		}
		function stateTone(state) {
			if ([
				"running",
				"accepted",
				"starting",
				"submitting",
				"claimed"
			].includes(state)) return "progress";
			if (state === "succeeded" || state === "completed" || state === "done") return "success";
			if (/blocked|fail|unknown|unconfirmed|unavailable|conflict/u.test(state)) return "attention";
			return "neutral";
		}
		function displayedState(step, phase) {
			const attempt = step.attempts.at(-1);
			if (step.state === "blocked" && attempt?.state === "unknown") return attempt.runId ? "unknown" : "start-unknown";
			if (step.state === "ready" && phase === "awaiting-authorization") return phase;
			if (step.state === "waiting" && step.inputs.some((input) => input.state && [
				"missing",
				"mentioned",
				"unavailable",
				"invalid"
			].includes(input.state))) return "waiting-material";
			return step.state;
		}
		function configurationLabel(config) {
			const adapter = config.adapter === "dsh" ? "DSH 子代理" : config.adapter === "bridge" ? "本地代理" : void 0;
			return [
				adapter,
				config.agentId !== adapter ? config.agentId : void 0,
				[config.modelProvider, config.model].filter(Boolean).join("/"),
				config.reasoningEffort && `推理强度 ${config.reasoningEffort}`
			].filter(Boolean).join(" · ");
		}
		const confirmedRunStates = /* @__PURE__ */ new Set([
			"running",
			"succeeded",
			"success",
			"completed",
			"done"
		]);
		function hasConfirmedRun(attempt) {
			return Boolean(attempt.startedAt || confirmedRunStates.has(attempt.state));
		}
		function AttemptAgent({ attempt }) {
			if (!attempt.agent) return null;
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
				title: attempt.agent,
				children: [
					hasConfirmedRun(attempt) ? "实际代理" : "受理入口",
					" ",
					attempt.agent,
					attempt.protocol && ` · ${protocolLabel(attempt.protocol)}`
				]
			});
		}
		function Attempt({ attempt, openFile }) {
			const review = attempt.review;
			const actualConfig = attempt.actualConfig;
			const observedConfiguration = actualConfig && (actualConfig.model || actualConfig.reasoningEffort || actualConfig.evidence);
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("li", { children: [
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: statusLabel(attempt.state) }),
				/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [
					"尝试 ",
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("code", { children: attempt.id }),
					attempt.runId && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						" · ",
						hasConfirmedRun(attempt) ? "运行编号" : "入口编号",
						" ",
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("code", { children: attempt.runId })
					] })
				] }),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)(AttemptAgent, { attempt }),
				attempt.selectionReason && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["选派依据 ", attempt.selectionReason] }),
				attempt.routeReason && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["选用备选入口的原因 ", attempt.routeReason] }),
				attempt.requested && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["请求配置 ", configurationLabel(attempt.requested) || "待核实"] }),
				actualConfig && observedConfiguration ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [
						actualConfig.verificationStage === "before_prompt" ? "启动前确认的配置" : "实际配置",
						" ",
						configurationLabel(actualConfig) || "待核实"
					] }),
					actualConfig.evidence && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [
						"配置证据 ",
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("code", { children: actualConfig.evidence }),
						actualConfig.verifiedAt && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [" · ", /* @__PURE__ */ (0, react_jsx_runtime.jsx)("time", {
							dateTime: actualConfig.verifiedAt,
							children: formatTime(actualConfig.verifiedAt)
						})] })
					] }),
					!actualConfig.model && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: "实际模型待核实" }),
					!actualConfig.reasoningEffort && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: "实际推理强度待核实" })
				] }) : attempt.runId && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: "实际配置待核实" }),
				attempt.claimedAt && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["认领于 ", /* @__PURE__ */ (0, react_jsx_runtime.jsx)("time", {
					dateTime: attempt.claimedAt,
					children: formatTime(attempt.claimedAt)
				})] }),
				attempt.submittedAt && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["开始提交于 ", /* @__PURE__ */ (0, react_jsx_runtime.jsx)("time", {
					dateTime: attempt.submittedAt,
					children: formatTime(attempt.submittedAt)
				})] }),
				attempt.acceptedAt && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["受理于 ", /* @__PURE__ */ (0, react_jsx_runtime.jsx)("time", {
					dateTime: attempt.acceptedAt,
					children: formatTime(attempt.acceptedAt)
				})] }),
				attempt.startedAt && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["开始于 ", formatTime(attempt.startedAt)] }),
				attempt.observedAt && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["最近登记的运行回报 ", /* @__PURE__ */ (0, react_jsx_runtime.jsx)("time", {
					dateTime: attempt.observedAt,
					children: formatTime(attempt.observedAt)
				})] }),
				attempt.endedAt && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["结束于 ", formatTime(attempt.endedAt)] }),
				attempt.cancelable !== void 0 && !attempt.endedAt && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: attempt.cancelable ? "运行支持取消" : "运行暂不可取消" }),
				attempt.reason && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: attempt.reason }),
				attempt.summary && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: attempt.summary }),
				attempt.sourceReadIssues?.length ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("details", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("summary", { children: ["来源读取异常 · ", attempt.sourceReadIssues.length] }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ul", {
					className: "aiws-office-records",
					children: attempt.sourceReadIssues.map((issue, index) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("li", { children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("strong", { children: [
							issue.viewId,
							" · 第 ",
							issue.offset + 1,
							" 条起 · ",
							issue.code
						] }),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: issue.message }),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("time", {
								dateTime: issue.at,
								children: formatTime(issue.at)
							}),
							issue.retryAfterMs !== void 0 && ` · ${issue.retryAfterMs / 1e3} 秒后重试`,
							issue.mismatches !== void 0 && ` · ${issue.mismatches} 条状态不符`
						] })
					] }, index))
				})] }) : null,
				!!attempt.troubleshooting?.length && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("details", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("summary", { children: "排障与复算" }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ol", { children: attempt.troubleshooting.map((issue, index) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("li", { children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: issue.error }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", { children: ["处理　", issue.recovery] }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", { children: ["结果影响　", issue.impact] })
				] }, index)) })] }),
				review && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					className: "aiws-office-review",
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("strong", { children: ["复核结论 · ", statusLabel(review.verdict)] }),
						review.version && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", { children: ["受检版本 ", /* @__PURE__ */ (0, react_jsx_runtime.jsx)("code", { children: review.version })] }),
						!!review.coverage?.length && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("details", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("summary", { children: "复核范围与出处" }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ul", { children: review.coverage.map((item, index) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("li", { children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: item.scope }),
							item.findings.map((finding, pos) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", { children: [
								finding.locator,
								" · ",
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("code", { children: finding.versionId })
							] }, pos)),
							item.gaps?.map((gap, pos) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", { children: ["待核　", gap] }, pos))
						] }, index)) })] }),
						review.issues.length > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ul", { children: review.issues.map((issue, index) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("li", { children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: issue.item }),
							issue.evidence && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", { children: ["依据 ", issue.evidence] }),
							issue.action && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", { children: ["处理 ", issue.action] })
						] }, index)) })
					]
				}),
				attempt.files.length > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("details", {
					open: true,
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("summary", { children: "产物" }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(FileList, {
						files: attempt.files,
						openFile
					})]
				}),
				attempt.checkpoints?.length ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("details", {
					open: true,
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("summary", { children: ["检查点 · ", attempt.checkpoints.length] }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ol", {
						className: "aiws-office-records",
						children: attempt.checkpoints.map((point) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("li", { children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: point.summary ?? "已登记检查点" }),
							point.at && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["登记于 ", /* @__PURE__ */ (0, react_jsx_runtime.jsx)("time", {
								dateTime: point.at,
								children: formatTime(point.at)
							})] }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(CoverageDetails, { ...point }),
							point.file && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(FileList, {
								files: [point.file],
								openFile
							})
						] }, point.id))
					})]
				}) : null
			] });
		}
		function StepDetail({ step, task, priority, openFile, onClose }) {
			const name = (id) => task.steps.find((candidate) => candidate.id === id)?.title ?? id;
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("aside", {
				className: "aiws-office-detail",
				"aria-label": `${step.title}详情`,
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("header", {
						className: "aiws-office-toolbar",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h3", { children: step.title }), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", { children: [
							roleLabel(step.role),
							" · ",
							statusLabel(displayedState(step, task.phase)),
							priority && " · 当前优先"
						] })] }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							className: "aiws-office-button",
							type: "button",
							onClick: onClose,
							children: "关闭详情"
						})]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("dl", {
						className: "aiws-office-facts",
						children: [
							step.requestedAgentId && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("dt", { children: "本次点名" }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("dd", { children: step.requestedAgentId === "native" ? "DSH 子代理" : step.requestedAgentId })] }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("dt", { children: "计划代理" }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("dd", { children: step.plannedAgent }),
							step.requested && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("dt", { children: "计划配置" }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("dd", { children: configurationLabel(step.requested) || "待核实" })] }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("dt", { children: "前置步骤" }),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("dd", { children: step.dependencies.map(name).join("、") || "无" }),
							step.checkpointDependencies?.length ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("dt", { children: "检查点依赖" }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("dd", { children: step.checkpointDependencies.map(name).join("、") })] }) : null,
							step.retryOf && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("dt", { children: "返工自" }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("dd", { children: name(step.retryOf) })] }),
							step.supersededBy && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("dt", { children: "后续步骤" }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("dd", { children: name(step.supersededBy) })] }),
							step.reason && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("dt", { children: "等待或调整原因" }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("dd", { children: step.reason })] }),
							step.instruction && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("dt", { children: "工作说明" }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("dd", { children: step.instruction })] })
						]
					}),
					step.inputs.length > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("details", {
						open: true,
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("summary", { children: "输入与版本" }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ul", {
							className: "aiws-office-records",
							children: step.inputs.map((input, index) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("li", { children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: input.name }),
								input.version && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["版本 ", /* @__PURE__ */ (0, react_jsx_runtime.jsx)("code", { children: input.version })] }),
								input.state && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: statusLabel(input.state) })
							] }, index))
						})]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("details", {
						open: true,
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("summary", { children: ["运行记录 · ", step.attempts.length] }), step.attempts.length ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ol", {
							className: "aiws-office-records",
							children: step.attempts.map((attempt) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Attempt, {
								attempt,
								openFile
							}, attempt.id))
						}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", { children: "尚无运行记录。" })]
					})
				]
			});
		}
		function isArchived(step) {
			return step.historical || Boolean(step.supersededBy) || [
				"withdrawn",
				"removed",
				"historical",
				"superseded"
			].includes(step.state);
		}
		const MIN_HEIGHT = 140;
		const MAX_HEIGHT = 2e3;
		const MIN_ZOOM = .25;
		const MAX_ZOOM = 2;
		function GraphViewport({ width, height, children }) {
			const viewport = (0, react.useRef)(null);
			const drag = (0, react.useRef)();
			const [manualHeight, setHeight] = (0, react.useState)();
			const [zoom, setZoom] = (0, react.useState)(1);
			const [size, setSize] = (0, react.useState)({
				width: 0,
				height: 0
			});
			(0, react.useLayoutEffect)(() => {
				const node = viewport.current;
				const measure = () => setSize({
					width: node.clientWidth,
					height: node.clientHeight
				});
				measure();
				if (typeof ResizeObserver === "undefined") return;
				const observer = new ResizeObserver(measure);
				observer.observe(node);
				return () => observer.disconnect();
			}, []);
			const fit = size.width && size.height ? Math.min(1, size.width / width, size.height / height) : 1;
			const scale = zoom === "fit" ? fit : zoom;
			const percent = Math.round(scale * 100);
			const resize = (value) => setHeight(Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, value)));
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "aiws-office-viewport",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "aiws-office-zoom",
						role: "group",
						"aria-label": "流程图缩放",
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								"aria-label": "缩小",
								disabled: scale <= MIN_ZOOM,
								onClick: () => setZoom(Math.max(MIN_ZOOM, scale - .25)),
								children: "−"
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
								type: "button",
								"aria-label": "恢复原始大小",
								title: "恢复至 100%",
								onClick: () => setZoom(1),
								children: [percent || "<1", "%"]
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								"aria-label": "放大",
								disabled: scale >= MAX_ZOOM,
								onClick: () => setZoom(Math.min(MAX_ZOOM, scale + .25)),
								children: "+"
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								"aria-pressed": zoom === "fit",
								onClick: () => setZoom("fit"),
								children: "适应窗口"
							})
						]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						ref: viewport,
						className: "aiws-office-graph-scroll",
						role: "region",
						tabIndex: 0,
						"aria-label": "任务节点与依赖",
						style: { height: manualHeight ?? `min(${height}px, 430px, 52vh)` },
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: "aiws-office-scaled",
							style: {
								width: width * scale,
								height: height * scale
							},
							children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
								className: "aiws-office-graph",
								style: {
									width,
									height,
									transform: `scale(${scale})`
								},
								children
							})
						})
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "aiws-office-resize",
						role: "separator",
						tabIndex: 0,
						"aria-label": "调整流程图高度",
						"aria-valuemin": MIN_HEIGHT,
						"aria-valuemax": MAX_HEIGHT,
						"aria-valuenow": manualHeight ?? size.height,
						title: "上下拖动调整高度，双击恢复",
						onPointerDown: (event) => {
							if (event.button !== 0 || !event.isPrimary) return;
							event.currentTarget.setPointerCapture(event.pointerId);
							drag.current = {
								pointer: event.pointerId,
								y: event.clientY,
								height: viewport.current.offsetHeight
							};
						},
						onPointerMove: (event) => {
							const start = drag.current;
							if (start?.pointer === event.pointerId) resize(start.height + event.clientY - start.y);
						},
						onLostPointerCapture: () => {
							drag.current = void 0;
						},
						onDoubleClick: () => setHeight(void 0),
						onKeyDown: (event) => {
							if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
							event.preventDefault();
							resize(viewport.current.offsetHeight + (event.key === "ArrowDown" ? 32 : -32));
						}
					})
				]
			});
		}
		function TaskGraph({ task, openFile, initialStep }) {
			const marker = (0, react.useId)();
			const [selection, select] = (0, react.useState)(initialStep);
			const [expanded, setExpanded] = (0, react.useState)(() => task.steps.some((step) => step.id === initialStep && isArchived(step)));
			const { current, archived, edges, points, width, height, overpasses } = (0, react.useMemo)(() => {
				const current = task.steps.filter((step) => !isArchived(step));
				return {
					current,
					archived: task.steps.filter(isArchived),
					...layout(current)
				};
			}, [task.steps]);
			const selected = task.steps.find((step) => step.id === selection);
			const preferred = task.workResults?.find((result) => result.priority);
			const priorityStep = preferred?.stepId ?? preferred?.current?.stepId;
			function card(step) {
				const point = points.get(step.id);
				const state = displayedState(step, task.phase);
				const attempt = step.attempts.at(-1);
				const showingAttempt = attempt && (attempt.state === state || confirmedRunStates.has(state) || state === "failed");
				return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
					type: "button",
					className: "aiws-office-node",
					"aria-pressed": step.id === selection,
					"data-tone": stateTone(state),
					style: point && {
						left: point.x,
						top: point.y,
						width: CARD_WIDTH,
						height: CARD_HEIGHT
					},
					onClick: () => select(step.id === selection ? void 0 : step.id),
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
							className: "aiws-office-node-state",
							children: [statusLabel(state), step.id === priorityStep && " · 当前优先"]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", {
							title: step.title,
							children: step.title
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
							title: step.plannedAgent,
							children: ["计划 ", step.plannedAgent]
						}),
						showingAttempt && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(AttemptAgent, { attempt })
					]
				}, step.id);
			}
			const detail = selected && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(StepDetail, {
				step: selected,
				task,
				priority: selected.id === priorityStep,
				openFile,
				onClose: () => select(void 0)
			}, selected.id);
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
				current.length > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(GraphViewport, {
					width,
					height,
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("svg", {
						className: "aiws-office-edges",
						width,
						height,
						"aria-hidden": "true",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("defs", { children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("marker", {
							id: marker,
							viewBox: "0 0 8 8",
							refX: "7",
							refY: "4",
							markerWidth: "8",
							markerHeight: "8",
							orient: "auto",
							children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {
								d: "M1 1 L7 4 L1 7",
								fill: "none",
								stroke: "context-stroke"
							})
						}) }), edges.map((edge) => {
							const from = points.get(edge.from);
							const to = points.get(edge.to);
							const x1 = from.x + CARD_WIDTH;
							const y1 = from.y + CARD_HEIGHT / 2;
							const x2 = to.x - 4;
							const y2 = to.y + CARD_HEIGHT / 2;
							const mid = x1 + (x2 - x1) / 2;
							const lane = overpasses.indexOf(edge);
							const channel = GUTTER + lane * 8;
							const path = lane === -1 ? `M${x1} ${y1} C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}` : `M${x1} ${y1} H${x1 + 12} V${channel} H${x2 - 12} V${y2} H${x2}`;
							return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {
								"data-kind": edge.kind,
								d: path,
								markerEnd: `url(#${marker})`
							}, `${edge.kind}/${edge.from}/${edge.to}`);
						})]
					}), current.map(card)]
				}),
				edges.some((edge) => edge.kind !== "dependency") && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", {
					className: "aiws-office-muted",
					children: [
						"实线为完成依赖。",
						edges.some((edge) => edge.kind === "checkpoint") && "点线为检查点依赖。",
						edges.some((edge) => edge.kind === "revision") && "虚线为返工。"
					]
				}),
				selected && !isArchived(selected) && detail,
				archived.length > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
					className: "aiws-office-archive",
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
						type: "button",
						"aria-expanded": expanded,
						onClick: () => {
							setExpanded(!expanded);
							if (selected && isArchived(selected)) select(void 0);
						},
						children: ["已撤下的任务 · ", archived.length]
					}), expanded && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "aiws-office-archive-cards",
						children: archived.map(card)
					}), selected && isArchived(selected) && detail] })]
				})
			] });
		}
		//#endregion
		//#region src/office-client/task-flow.tsx
		const POLL_MS = 3e3;
		const TIMEOUT_MS = 12e3;
		function readFailure(error) {
			if (error instanceof OfficeRpcError) {
				if (error.code.endsWith("/not-controller")) return {
					clear: true,
					problem: "请在 AI Workspace 工作主控会话中查看任务进度。"
				};
				if (/denied|not-found|forbidden|unauthorized/u.test(error.code)) return {
					clear: true,
					problem: "当前账号无法读取该会话的任务。"
				};
				if (error.code.endsWith("/setup")) return {
					clear: false,
					problem: error.message
				};
			}
			return {
				clear: false,
				problem: "任务暂时无法同步。"
			};
		}
		const presentationStatus = (state) => statusLabel(state === "pending" ? "prepared" : state);
		function useSnapshot(connection, sessionId) {
			const state = (0, react.useSyncExternalStore)(connection.state.subscribe, connection.state.getSnapshot);
			const generation = (0, react.useSyncExternalStore)(connection.generation.subscribe, connection.generation.getSnapshot);
			const [result, setResult] = (0, react.useState)({});
			const [refresh, setRefresh] = (0, react.useState)(0);
			const requestedRefresh = (0, react.useRef)(refresh);
			const offline = state === "disconnected" || state === "connecting";
			(0, react.useEffect)(() => {
				if (offline) return;
				const lifetime = new AbortController();
				let timer;
				const read = async (fresh = false) => {
					const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(fresh ? 3e4 : TIMEOUT_MS)]);
					try {
						const snapshot = await officeRpc.snapshot(connection.rpc, sessionId, signal, fresh);
						if (lifetime.signal.aborted) return;
						signal.throwIfAborted();
						if (snapshot.sessionId !== sessionId) throw new Error("Unexpected session in task snapshot");
						const at = (/* @__PURE__ */ new Date()).toISOString();
						setResult((previous) => {
							if (previous.snapshot?.state === "bound" && snapshot.state === "bound" && previous.snapshot.task.id === snapshot.task.id && previous.snapshot.task.revision > snapshot.task.revision) return previous;
							return {
								snapshot,
								at
							};
						});
					} catch (error) {
						if (lifetime.signal.aborted) return;
						const { clear, problem } = readFailure(error);
						setResult((previous) => clear ? { problem } : {
							...previous,
							problem
						});
					} finally {
						if (!lifetime.signal.aborted) timer = setTimeout(() => {
							read();
						}, POLL_MS);
					}
				};
				read(requestedRefresh.current !== refresh);
				requestedRefresh.current = refresh;
				return () => {
					lifetime.abort();
					clearTimeout(timer);
				};
			}, [
				connection,
				offline,
				generation,
				refresh,
				sessionId
			]);
			return {
				...result,
				problem: offline ? "DSH 连接已断开，恢复后将自动同步。" : result.problem,
				refresh: () => {
					setRefresh((value) => value + 1);
				},
				offline
			};
		}
		function WorkVersion({ version, openFile, inspectStep }) {
			const { stepId } = version;
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				className: "aiws-office-work-version",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(FileList, {
						files: [version.file],
						openFile
					}),
					version.at && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", {
						className: "aiws-office-muted",
						children: ["登记于 ", /* @__PURE__ */ (0, react_jsx_runtime.jsx)("time", {
							dateTime: version.at,
							children: formatTime(version.at)
						})]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)(CoverageDetails, { ...version }),
					version.reason && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", { children: version.reason }),
					stepId && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						className: "aiws-office-button",
						onClick: () => inspectStep(stepId),
						children: "查看制作步骤"
					})
				]
			});
		}
		function WorkResult({ result, openFile, inspectStep }) {
			const title = (0, react.useId)();
			const [selectedId, select] = (0, react.useState)("");
			const history = result.history ?? [];
			const historical = history.find((version) => version.id === selectedId);
			const version = historical ?? result.current;
			const { stepId } = result;
			const openVersion = (id, signal) => {
				if (version?.file.id === id) select(version.id);
				return openFile(id, signal);
			};
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
				className: "aiws-office-work-result",
				"aria-labelledby": title,
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("header", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h3", {
						id: title,
						children: result.title
					}), result.priority && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						className: "aiws-office-priority",
						children: "当前优先"
					})] }),
					result.focus && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", { children: result.focus }),
					history.length > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
						className: "aiws-office-version-choice",
						children: ["工作版本", /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("select", {
							className: "aiws-office-button",
							value: historical?.id ?? "",
							onChange: (event) => select(event.currentTarget.value),
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
								value: "",
								children: result.current ? "当前工作版本" : "暂无当前工作版本"
							}), history.map((previous) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("option", {
								value: previous.id,
								children: [
									"历史 · ",
									previous.at ? `${formatTime(previous.at)} · ` : "",
									previous.file.name,
									" · ",
									previous.id.slice(0, 12)
								]
							}, previous.id))]
						})]
					}),
					version ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [history.length === 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "aiws-office-work-label",
						children: "当前工作版本"
					}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(WorkVersion, {
						version,
						openFile: openVersion,
						inspectStep
					}, version.id)] }) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "aiws-office-muted",
						children: "尚无可打开的当前工作版本。"
					}),
					result.pending?.length ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "aiws-office-work-pending",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: "当前待核" }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ul", { children: result.pending.map((item, index) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("li", { children: item }, index)) })]
					}) : null,
					!version?.stepId && stepId && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						className: "aiws-office-button",
						onClick: () => inspectStep(stepId),
						children: "查看制作步骤"
					})
				]
			});
		}
		function TaskDetails({ task, openFile }) {
			const [chosen, choose] = (0, react.useState)();
			const graphButton = (0, react.useRef)(null);
			const viewId = (0, react.useId)();
			const workResults = task.workResults;
			const view = chosen ?? (workResults ? { kind: "results" } : { kind: "graph" });
			const resultsVisible = workResults !== void 0 && view.kind === "results";
			function inspectStep(stepId) {
				choose({
					kind: "graph",
					stepId
				});
				graphButton.current?.focus();
			}
			const names = new Map(task.steps.map((step) => [step.id, step.title]));
			const planVersions = task.planHistory.filter((plan) => plan.revision !== task.planRevision).sort((left, right) => right.revision - left.revision);
			if (task.planRevision !== void 0) {
				const stepIds = task.steps.filter((step) => !isArchived(step)).map((step) => step.id);
				planVersions.unshift({
					revision: task.planRevision,
					reason: task.planReason,
					stepIds
				});
			}
			const attempts = task.steps.flatMap((step) => step.attempts);
			const progressed = /* @__PURE__ */ new Set([
				"running",
				"succeeded",
				"success",
				"completed",
				"done"
			]);
			const accepted = attempts.filter((attempt) => attempt.runId && !attempt.startedAt && attempt.state === "accepted").length;
			const confirmed = attempts.filter((attempt) => attempt.runId && (attempt.startedAt || progressed.has(attempt.state))).length;
			const unresolved = attempts.some((attempt) => attempt.state === "conflicting" || !attempt.startedAt && (attempt.state === "submitting" || attempt.state === "unknown"));
			const lastReceipt = task.deliveries.at(-1);
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
				/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					className: "aiws-office-task-facts",
					"aria-label": "任务状态",
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: task.projectName ?? task.projectId }) }),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["任务 ", /* @__PURE__ */ (0, react_jsx_runtime.jsx)("code", { children: task.id })] }),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: statusLabel(task.phase) }),
						task.planRevision !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["计划 v", task.planRevision] }),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [
							unresolved ? "已确认运行" : "实际运行",
							" ",
							confirmed,
							" 次"
						] }),
						accepted > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: [
							"已受理待执行 ",
							accepted,
							" 次"
						] }),
						unresolved && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: "有启动状态待核实" })
					]
				}),
				lastReceipt && !resultsVisible && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", {
					className: "aiws-office-notice",
					"aria-label": "最近一条历史回执",
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: "历史回执" }),
						" · ",
						lastReceipt.grade === "draft" ? "初稿" : "正式版",
						" · ",
						presentationStatus(lastReceipt.state),
						lastReceipt.files.length > 0 && ` · ${lastReceipt.files.map((file) => file.name).join("、")}`
					]
				}),
				task.waiting && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
					className: "aiws-office-notice",
					children: task.waiting
				}),
				workResults && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					className: "aiws-office-view-switch",
					role: "group",
					"aria-label": "任务视图",
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						className: "aiws-office-button",
						"aria-pressed": resultsVisible,
						"aria-controls": viewId,
						onClick: () => choose({ kind: "results" }),
						children: "工作成果"
					}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
						ref: graphButton,
						type: "button",
						className: "aiws-office-button",
						"aria-pressed": !resultsVisible,
						"aria-controls": viewId,
						onClick: () => choose({ kind: "graph" }),
						children: "流程图"
					})]
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
					id: viewId,
					children: resultsVisible ? workResults.length ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "aiws-office-work-results",
						children: workResults.map((result) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(WorkResult, {
							result,
							openFile,
							inspectStep
						}, result.key))
					}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "aiws-office-muted",
						children: "尚无可打开的工作版本。"
					}) : task.steps.length ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)(TaskGraph, {
						task,
						openFile,
						initialStep: view.kind === "graph" ? view.stepId : void 0
					}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "aiws-office-muted",
						children: "等待制定计划。"
					})
				}),
				task.materials.length > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("details", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("summary", { children: ["材料与版本 · ", task.materials.length] }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(MaterialList, { materials: task.materials })] }),
				(task.planHistory.length > 0 || task.planReason) && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("details", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("summary", { children: ["计划调整 · ", planVersions.length] }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ol", {
					className: "aiws-office-plan-timeline",
					children: planVersions.map((plan) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("li", {
						className: "aiws-office-plan-event",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
							className: "aiws-office-plan-marker",
							"aria-hidden": "true"
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "aiws-office-plan-content",
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("strong", { children: [
									plan.revision === task.planRevision ? "当前计划" : "计划",
									" v",
									plan.revision
								] }),
								plan.reason && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: plan.reason }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: plan.stepIds.map((id) => names.get(id) ?? id).join("、") || "暂无步骤" })
							]
						})]
					}, plan.revision))
				})] }),
				task.deliveries.length > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("details", {
					open: true,
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("summary", { children: ["交付记录 · ", task.deliveries.length] }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ul", {
						className: "aiws-office-records",
						children: task.deliveries.map((delivery) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("li", { children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("strong", { children: [
								delivery.grade === "draft" ? "初稿" : "正式版",
								" · ",
								presentationStatus(delivery.state)
							] }),
							delivery.at && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: formatTime(delivery.at) }),
							delivery.conversationId && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["原会话 ", /* @__PURE__ */ (0, react_jsx_runtime.jsx)("code", { children: delivery.conversationId })] }),
							delivery.review && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["复核 ", delivery.review.split("、").map(statusLabel).join("、")] }),
							delivery.reason && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: delivery.reason }),
							delivery.pending?.length ? /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", { children: ["待确认 ", delivery.pending.join("；")] }) : null,
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(FileList, {
								files: delivery.files,
								openFile
							})
						] }, delivery.id))
					})]
				})
			] });
		}
		function SessionFlow({ connection, sessionId }) {
			const { snapshot, problem, at, refresh, offline } = useSnapshot(connection, sessionId);
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
				className: "aiws-office aiws-office-flow",
				"aria-label": "任务进度",
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("style", { children: office_default }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("header", {
						className: "aiws-office-toolbar",
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h2", { children: snapshot?.state === "bound" ? snapshot.task.title : "任务进度" }), at && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", {
							className: "aiws-office-muted",
							children: ["最近同步 ", /* @__PURE__ */ (0, react_jsx_runtime.jsx)("time", {
								dateTime: at,
								children: formatTime(at)
							})]
						})] }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							className: "aiws-office-button",
							type: "button",
							onClick: refresh,
							disabled: offline,
							children: "刷新"
						})]
					}),
					problem && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("p", {
						className: "aiws-office-notice",
						role: "status",
						children: [problem, snapshot && " 正在显示上次同步的记录。"]
					}),
					!snapshot && !problem && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "aiws-office-muted",
						role: "status",
						children: "正在读取当前会话的任务…"
					}),
					snapshot?.state === "unbound" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "aiws-office-muted",
						children: "当前会话尚未接单。请在对话中交办，或提供已有任务号继续。"
					}),
					snapshot?.state === "unsupported" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: "aiws-office-muted",
						children: snapshot.message ?? "此会话的历史任务暂时无法显示。"
					}),
					snapshot?.state === "awaiting-project" && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", { children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", { children: snapshot.message ?? "请在对话中确认这项工作的所属项目。" }),
						snapshot.projects.length > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("ul", {
							className: "aiws-office-records",
							children: snapshot.projects.map((project) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("li", { children: [
								project.name,
								" · ",
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("code", { children: project.id })
							] }, project.id))
						}),
						snapshot.materials.length > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("details", {
							open: true,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("summary", { children: "本次材料" }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)(MaterialList, { materials: snapshot.materials })]
						})
					] }),
					snapshot?.state === "bound" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(TaskDetails, {
						task: snapshot.task,
						openFile: (id, signal) => officeRpc.openFile(connection.rpc, sessionId, id, signal)
					}, snapshot.task.id)
				]
			});
		}
		function TaskFlow({ connection, sessionId }) {
			return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(SessionFlow, {
				connection,
				sessionId
			}, sessionId);
		}
		//#endregion
		//#region src/office-client/plan-card.tsx
		function textContent(content) {
			if (!Array.isArray(content)) return void 0;
			const text = content.flatMap((block) => typeof block === "object" && block !== null && block.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n").trim();
			return text === "" ? void 0 : text;
		}
		/** The exact rendered work_plan output, never a later task snapshot. */
		function planSummaryForTurn(calls) {
			for (let index = calls.length - 1; index >= 0; index--) {
				const result = calls[index].root;
				if (!("kind" in result) || result.name !== "work_plan" || result.isError) continue;
				const summary = textContent(result.content);
				if (summary?.trimEnd().endsWith("\n状态 · 已展示计划，等待你的明确放行。")) return summary;
			}
		}
		/** Native transcript card for the plan submitted in this exact completed turn. */
		function OfficePlanCard({ turn, useWorkPlans }) {
			const summary = planSummaryForTurn(useWorkPlans(String(turn.turn)) ?? []);
			if (summary === void 0) return null;
			return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
				className: "aiws-office aiws-office-plan-card",
				"aria-label": "已保存计划",
				"data-aiws-work-plan": true,
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("style", { children: office_default }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("header", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: "已保存计划" }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: "等待授权后执行" })] }),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("pre", { children: summary })
				]
			});
		}
		//#endregion
		//#region src/office-client/index.tsx
		const inject = [
			"slots",
			"connection",
			"uiWorkspace",
			"sessions",
			"uiConversation"
		];
		function apply(ctx) {
			const desktop = globalThis.__DSH_HOST_PATHS__;
			if (desktop) ctx.effect(() => installOfficePaste(document, (id) => ctx.sessions.binding(id)?.session.projections.faceOf("agentPreset").getSnapshot() === "aiws-next-work-controller", (file) => desktop.pathFor(file)));
			ctx.slots.inject("conversation.view", () => ctx.slots.register({
				name: "conversation.view",
				id: "aiws-office-task-flow",
				order: 50,
				label: "任务进度",
				inject: (sessionId) => ({ officeSessionId: sessionId })
			}, ({ officeSessionId }) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(TaskFlow, {
				connection: ctx.connection,
				sessionId: officeSessionId
			})));
			ctx.slots.inject("conversation.chat.turnTail", () => ctx.slots.register({
				name: "conversation.chat.turnTail",
				id: "aiws-office-saved-plan",
				order: 50,
				inject: (sessionId) => {
					const binding = ctx.sessions.binding(sessionId);
					if (binding === void 0) throw new Error(`aiws-office: unknown session "${sessionId}"`);
					const chat = ctx.uiConversation.binding(binding).target("chat");
					return { keyedHooks: { workPlans: (turn) => {
						const snapshot = chat.getSnapshot();
						if (snapshot === void 0) throw new Error("aiws-office: Chat target is unavailable");
						return snapshot.nodes.turnDataSource(Number(turn), "tool-call");
					} } };
				}
			}, OfficePlanCard));
			ctx.slots.inject("settings.section", () => ctx.slots.register({
				name: "settings.section",
				id: "aiws-office-agents",
				order: 90,
				label: "本地代理"
			}, () => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(LocalAgents, {
				connection: ctx.connection,
				onStartWork: () => {
					ctx.uiWorkspace.startSession(void 0, { agentPreset: "aiws-next-work-controller" });
				}
			})));
		}
		//#endregion
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, '..');
const ROOT = process.env.AB_TEST_ROOT || '/tmp/agent-bridge-test';
const MOCK_BIN = path.join(ROOT, 'bin');
const PROJ = path.join(ROOT, 'proj');
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const BRIDGE = path.join(PLUGIN, 'server', 'bridge.mjs');
const baseEnv = {
  ...process.env,
  PATH: `${MOCK_BIN}:${process.env.PATH}`,
  AGENT_BRIDGE_HOME: path.join(ROOT, 'state'),
  AGENT_BRIDGE_WORK: path.join(ROOT, 'work'),
};

function makeClient(env) {
  const child = spawn(process.execPath, [BRIDGE], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let nextId = 1, buf = '';
  child.stdout.on('data', (d) => {
    buf += String(d);
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      const w = pending.get(msg.id); if (w) { pending.delete(msg.id); w(msg); }
    }
  });
  child.stderr.on('data', () => {});
  function rpc(method, params) {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((res, rej) => {
      pending.set(id, res);
      setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('timeout ' + method)); } }, 40000);
    });
  }
  async function tool(name, args = {}) {
    const r = await rpc('tools/call', { name, arguments: args });
    const text = r.result?.content?.[0]?.text ?? '';
    let payload; try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
    return { isError: Boolean(r.result?.isError), payload, text };
  }
  return { child, rpc, tool };
}

let pass = 0, fail = 0;
function check(c, label, detail) {
  if (c) { pass++; console.log(`  PASS  ${label}`); }
  else { fail++; console.log(`  FAIL  ${label}`); if (detail !== undefined) console.log('        ' + JSON.stringify(detail).slice(0, 600)); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let c = makeClient(baseEnv);
try {
  await c.rpc('initialize', {});

  console.log('\n[A] hard failure is reported, not swallowed');
  const failed = await c.tool('delegate_task', { agent: 'codex', prompt: 'do it __FAIL__', cwd: PROJ });
  const failedId = failed.payload.task_id;
  let failedDone;
  for (let i = 0; i < 60; i++) {
    await sleep(300);
    const { payload } = await c.tool('task_status', { task_id: failedId });
    if (!['running','starting'].includes(payload.status)) { failedDone = payload; break; }
  }
  check(failedDone?.status === 'failed', `status is failed (${failedDone?.status})`, failedDone);
  check(failedDone?.exit_code === 3, 'exit code captured', failedDone?.exit_code);
  check(/exited with code 3/.test(failedDone?.error ?? ''), 'error explains exit code', failedDone?.error);
  check(/auth error/.test(failedDone?.stderr_tail ?? ''), 'stderr tail attached', failedDone?.stderr_tail);

  console.log('\n[B] timeout terminates the run');
  const slow = await c.tool('delegate_task', { agent: 'kimi', prompt: 'slow __SLEEP__', cwd: PROJ, timeout_ms: 1500 });
  let slowDone;
  for (let i = 0; i < 40; i++) {
    await sleep(300);
    const { payload } = await c.tool('task_status', { task_id: slow.payload.task_id });
    if (!['running','starting'].includes(payload.status)) { slowDone = payload; break; }
  }
  check(slowDone?.status === 'timeout', `status is timeout (${slowDone?.status})`, slowDone);
  check(/timed out after 1500 ms/.test(slowDone?.error ?? ''), 'timeout message', slowDone?.error);

  console.log('\n[C] orphaned task self-heals');
  const fakeId = 't_20260101000000_abcdef';
  const fakeDir = path.join(ROOT, 'state/tasks', fakeId);
  fs.mkdirSync(fakeDir, { recursive: true });
  fs.writeFileSync(path.join(fakeDir, 'task.json'), JSON.stringify({
    id: fakeId, agent: 'codex', status: 'running', runnerPid: 999999, cwd: PROJ,
    createdAt: new Date().toISOString(), args: [], binPath: '/bin/true',
  }, null, 2));
  const healed = await c.tool('task_status', { task_id: fakeId });
  check(healed.payload.status === 'interrupted', `dead runner -> interrupted (${healed.payload.status})`, healed.payload);

  console.log('\n[D] task survives a bridge restart');
  const nap = await c.tool('delegate_task', { agent: 'codex', prompt: 'nap __NAP__', cwd: PROJ });
  const napId = nap.payload.task_id;
  await sleep(400);
  c.child.kill('SIGTERM');           // simulate the app closing
  await sleep(300);
  const c2 = makeClient(baseEnv);     // new bridge process, same state dir
  await c2.rpc('initialize', {});
  const during = await c2.tool('task_status', { task_id: napId });
  check(during.payload.status === 'running', `still running after restart (${during.payload.status})`, during.payload);
  let napDone;
  for (let i = 0; i < 40; i++) {
    await sleep(300);
    const { payload } = await c2.tool('task_result', { task_id: napId, wait_ms: 2000 });
    if (!payload.still_running) { napDone = payload; break; }
  }
  check(napDone?.status === 'succeeded', `finished after restart (${napDone?.status})`, napDone?.error);
  check(/napped then finished/.test(napDone?.result ?? ''), 'result recovered from disk', napDone?.result);

  console.log('\n[E] strict request claimed concurrently across Bridge processes');
  const concurrent = makeClient(baseEnv);
  try {
    const request_id = 'd'.repeat(64);
    const args = { agent: 'kimi', prompt: 'strict multi-process marker', cwd: PROJ,
      configuration: { version: 1, policy: 'require', request_id, provider: 'mock', model: 'exact', reasoning_effort: 'low' } };
    const replies = await Promise.all([c2.tool('delegate_task', args), concurrent.tool('delegate_task', args)]);
    const taskId = `t_req_${request_id}`;
    check(replies.every(reply => reply.payload.task_id === taskId || reply.payload.status === 'pending')
      && replies.some(reply => reply.payload.task_id === taskId), 'each submission references the sole original reservation', replies);
    const done = await concurrent.tool('task_result', { task_id: taskId, wait_ms: 10000 });
    const log = await concurrent.tool('task_log', { task_id: taskId, stream: 'stdout' });
    check(done.payload.status === 'succeeded' && done.payload.execution_configuration?.verified === true,
      'another Bridge process recovered the configured terminal result', done.payload);
    check((log.payload.text?.match(/"acp":"tool_call"/g) ?? []).length === 1,
      'the strict prompt ran once across two independent servers');
  } finally {
    concurrent.child.kill('SIGTERM');
  }

  console.log('\n[F] older Codex server reports no effective reasoning effort');
  const older = makeClient({ ...baseEnv, SHELL: '/nonexistent', AB_MOCK_CODEX_NO_EFFORT: '1' });
  try {
    await older.rpc('initialize', {});
    const oldCatalog = await older.tool('list_agents');
    const codex = oldCatalog.payload.agents?.find(agent => agent.agent === 'codex');
    check(!oldCatalog.isError && codex?.binary === path.join(MOCK_BIN, 'codex') && codex.available && !codex.exact_configuration,
      'old mock Codex stays available and strict routing is not advertised', codex ?? oldCatalog.payload);
  } finally {
    older.child.kill('SIGTERM');
  }
  c2.child.kill('SIGTERM');

  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
} catch (e) {
  fail++;
  console.log('HARNESS ERROR:', e.stack);
} finally {
  try { c.child.kill('SIGTERM'); } catch {}
  setTimeout(() => process.exit(fail === 0 ? 0 : 1), 300);
}

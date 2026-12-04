import copy
import hashlib
import json
import time
from pathlib import Path
import pytest
from aiws.core import Workspace, Error, load, put_json
from aiws.jobs import Jobs
from aiws.service import Service
from aiws.remote_store import RemoteStore, packed
from aiws.feishu import Feishu
from aiws.maintenance import Maintenance

@pytest.fixture
def remote_workspace(tmp_path,monkeypatch):
    w=Workspace(tmp_path);w.init();p=w.project_create('演进')
    scope=dict(include_company=False,include_professional=False,project_ids=[p['project_id']],topic_ids=[])
    j=Jobs(w).create('任务','交付',scope,['内容可回读'])
    put_json(w.path('.workspace/feishu.json'),dict(schema_version=1,mode='staging',base_token='test',projects_table='projects',jobs_table='jobs'))
    rows={'projects':{},'jobs':{}}
    def read(self,entity,key=None,value=None,limit=20,offset=0,**kwargs):
        result=list(rows[entity].values())
        if key:result=[r for r in result if r.get(key)==value]
        return dict(items=copy.deepcopy(result[offset:offset+limit]),has_more=len(result)>offset+limit)
    def command(self,action,table,args):
        fields=json.loads(args[args.index('--json')+1])
        rid=args[args.index('--record-id')+1] if '--record-id' in args else 'rec'+str(len(rows[table])+1)
        rows[table][rid]={**rows[table].get(rid,{}),'record_id':rid,**fields}
        return dict(ok=True,data={'record':{'record_id_list':[rid]}})
    monkeypatch.setattr(Feishu,'rows',read);monkeypatch.setattr(Feishu,'command',command)
    Maintenance(w).backup()
    Service(tmp_path).call('migrate_feishu',dict(activate=True))
    return tmp_path,p,j,rows

def test_remote_authority_claim_publish_and_rollback(remote_workspace):
    root,p,j,rows=remote_workspace;s=Service(root);jid=j['job_id']
    with pytest.raises(Error,match='Claim'):s.call('checkpoint_job',dict(jid=jid,revision=1,patch={'status':'in_progress'}))
    claim=s.call('claim_job',dict(jid=jid,owner='client-A',revision=1));token=claim['lease']['token']
    with pytest.raises(Error):s.call('claim_job',dict(jid=jid,owner='client-B',revision=2))
    s.call('checkpoint_job',dict(jid=jid,revision=2,lease_token=token,patch={'status':'in_progress'}))
    with pytest.raises(Error):s.call('checkpoint_job',dict(jid=jid,revision=2,lease_token=token,patch={}))
    saved=s.call('write_work_file',dict(jid=jid,project_id=p['project_id'],name='方案.md',content='v1',lease_token=token))
    with pytest.raises(Error):s.call('publish_file',dict(jid=jid,project_id=p['project_id'],source=saved['path'],source_hash=saved['hash'],name='方案.md',lease_token=token))
    published=s.call('publish_file',dict(jid=jid,project_id=p['project_id'],source=saved['path'],source_hash=saved['hash'],name='方案.md',confirm=True,lease_token=token))
    saved2=s.call('write_work_file',dict(jid=jid,project_id=p['project_id'],name='方案.md',content='v2',expected_hash=saved['hash'],lease_token=token))
    s.call('publish_file',dict(jid=jid,project_id=p['project_id'],source=saved2['path'],source_hash=saved2['hash'],name='方案.md',expected_hash=published['hash'],confirm=True,lease_token=token))
    assert list((root/p['path']/'成果'/j['directory_name']/'历史版本').glob('*'))[0].read_text()=='v1'
    # Full authority survives local cached title tampering.
    path=Jobs(s.w).file(jid);cache=json.loads(path.read_text());cache['title']='stale';put_json(path,cache)
    assert Service(root).call('resume_job',dict(jid=jid))['title']=='任务'
    current=Jobs(s.w).get(jid)
    s.call('checkpoint_job',dict(jid=jid,revision=current['revision'],lease_token=token,patch={'status':'review'}))
    current=Jobs(s.w).get(jid)
    with pytest.raises(Error):s.call('checkpoint_job',dict(jid=jid,revision=current['revision'],lease_token=token,patch={'status':'completed'}))
    s.call('checkpoint_job',dict(jid=jid,revision=current['revision'],lease_token=token,patch={'status':'completed','verification':[dict(criterion='内容可回读',path=saved2['path'],hash=saved2['hash'])]}))
    Service(root).call('rollback_feishu',{})
    assert Service(root).call('resume_job',dict(jid=jid))['status']=='completed'

def test_remote_manual_drift_fails_closed(remote_workspace):
    root,p,j,rows=remote_workspace
    row=next(iter(rows['jobs'].values()));row['状态']=['已完成']
    with pytest.raises(Error,match='outside aiws'):Service(root).call('resume_job',dict(jid=j['job_id']))

def test_expired_token_and_session(tmp_path):
    w=Workspace(tmp_path);w.init();p=w.project_create('项目')
    j=Jobs(w).create('任务','目标',dict(include_company=False,include_professional=False,project_ids=[p['project_id']],topic_ids=[]))
    s=Service(tmp_path)
    claimed=s.call('claim_job',dict(jid=j['job_id'],owner='A',revision=1))
    token=claimed['lease']['token'];current=Jobs(w).get(j['job_id']);current['lease']['expires']=time.time()-1
    Jobs(w).persist(current)
    with pytest.raises(Error):s.call('checkpoint_job',dict(jid=j['job_id'],revision=2,patch={},lease_token=token))
    s.call('claim_job',dict(jid=j['job_id'],owner='B',revision=2))
    with pytest.raises(Error):s.call('checkpoint_job',dict(jid=j['job_id'],revision=3,patch={},lease_token=token))
    s.call('bind_session',dict(session_id='tool-B',jid=j['job_id']))
    assert s.call('resume_session',dict(session_id='tool-B'))['revision']==3
    assert s.call('resolve_job',dict(project='项目',query='任务'))['match']=='unique'


def test_two_process_claim_conflict(tmp_path):
    import subprocess,sys
    w=Workspace(tmp_path);w.init();p=w.project_create('并发')
    j=Jobs(w).create('共同任务','目标',dict(include_company=False,include_professional=False,project_ids=[p['project_id']],topic_ids=[]))
    args=[sys.executable,'-m','aiws','--workspace',str(tmp_path),'call','claim_job','--params']
    processes=[subprocess.Popen(args+[json.dumps(dict(jid=j['job_id'],owner=owner,revision=1))],stdout=subprocess.PIPE,text=True) for owner in ('A','B')]
    results=[json.loads(p.communicate()[0]) for p in processes]
    assert sum(r['ok'] for r in results)==1
    assert [r['error']['code'] for r in results if not r['ok']]==['CONFLICT']


def test_create_request_replay(tmp_path):
    w=Workspace(tmp_path);w.init();p=w.project_create('幂等')
    scope=dict(include_company=False,include_professional=False,project_ids=[p['project_id']],topic_ids=[])
    j=Jobs(w).create('任务','目标',scope,request_id='same-request')
    assert Jobs(w).create('任务','目标',scope,request_id='same-request')['job_id']==j['job_id']
    with pytest.raises(Error):Jobs(w).create('另一个任务','目标',scope,request_id='same-request')


def test_ambiguous_remote_write_reconcile(remote_workspace,monkeypatch):
    root,p,j,rows=remote_workspace
    original=Feishu.command
    def commit_then_timeout(self,*args,**kwargs):
        original(self,*args,**kwargs)
        raise Error('REMOTE_UNCERTAIN','Simulated lost response after server commit')
    monkeypatch.setattr(Feishu,'command',commit_then_timeout)
    with pytest.raises(Error):Service(root).call('claim_job',dict(jid=j['job_id'],owner='A',revision=1))
    recovered=Service(root).call('reconcile_remote',{})
    assert recovered['recovered']==[j['job_id']] and not recovered['unresolved']
    assert Service(root).call('resume_job',dict(jid=j['job_id']))['revision']==2
    assert len(rows['jobs'])==1


def test_project_update_hash_and_alias(remote_workspace):
    root,p,j,rows=remote_workspace;s=Service(root)
    original=s.call('get_project',dict(project_id=p['project_id']))
    changed=s.call('update_project',dict(project_id=p['project_id'],expected_hash=original['state_hash'],patch={'aliases':['别名'],'status_note':'独立说明'}))
    assert changed['status_note']=='独立说明'
    with pytest.raises(Error):s.call('update_project',dict(project_id=p['project_id'],expected_hash=original['state_hash'],patch={'status':'paused'}))
    assert Service(root).call('resolve_job',dict(project='别名',query='任务'))['match']=='unique'


def test_datetime_normalization_and_drift(remote_workspace):
    from aiws.remote_store import date_value
    assert date_value(None) is None
    assert date_value('1794534802.487892') == date_value(1794534802.487892)
    assert date_value('2026-11-13T09:20:21.123456+08:00') == '2026-11-13T01:20:21.123+00:00'
    root,p,j,rows=remote_workspace
    row=next(iter(rows['jobs'].values()))
    import datetime as dt
    row['更新时间']=dt.datetime.fromisoformat(row['更新时间']).astimezone(dt.timezone(dt.timedelta(hours=8))).isoformat()
    RemoteStore(Workspace(root)).decode('jobs',row)
    row['更新时间']='2026-01-01T00:00:00+00:00'
    with pytest.raises(Error,match='outside aiws'):RemoteStore(Workspace(root)).decode('jobs',row)


def test_remote_git_context_round_trip(remote_workspace):
    root,p,j,rows=remote_workspace
    from aiws.git_store import GitStore
    GitStore(Workspace(root),p['project_id']).initialize()
    s=Service(root)
    claim=s.call('claim_job',dict(jid=j['job_id'],owner='context',revision=1))
    token=claim['lease']['token']
    saved=s.call('save_work_checkpoint',dict(jid=j['job_id'],revision=2,lease_token=token,
                 context_patch=dict(working_on='第三章',working_files=[])))
    assert saved['context']['checkpoint_commit']
    # New service reads remote authority, not a retained local Python object.
    restored=Service(root).call('resume_job',dict(jid=j['job_id']))
    assert restored['work_context']['task_context']['context']['working_on']=='第三章'
    assert restored['work_context']['task_context']['revision']==3


def test_orchestration_preserved_through_remote_cutover_and_rollback(remote_workspace):
    root, project, job, _ = remote_workspace
    service = Service(root)
    jid = job['job_id']
    service.call('rollback_feishu', {})
    directory = service.w.path(project['path'] + '/工作/' + job['directory_name'])
    plan = dict(jid=jid, title=job['title'], workRoot=str(directory), version=1,
                createdAt=job['updated_at'], updatedAt=job['updated_at'], nodes={}, events=[])
    saved = service.call('save_orchestration', dict(jid=jid, revision=job['revision'], plan=plan))
    service.call('migrate_feishu', dict(activate=True))
    assert Service(root).call('get_orchestration', dict(jid=jid)) == saved

    claim = service.call('claim_job', dict(jid=jid, revision=saved['revision'], owner='NEXT'))
    plan = {**plan, 'version': 2, 'halt': dict(reason='停止', at=plan['updatedAt'])}
    updated = service.call('save_orchestration', dict(jid=jid, revision=claim['revision'],
                                                     plan=plan, lease_token=claim['lease']['token']))
    assert Service(root).call('get_orchestration', dict(jid=jid)) == updated
    service.call('rollback_feishu', {})
    assert Service(root).call('get_orchestration', dict(jid=jid)) == updated


def _orchestration_with_fixed_inputs(root, project, job, version, summary):
    directory = root / project['path'] / '工作' / job['directory_name']
    inputs = []
    for index in range(13):
        source = directory / 'inputs' / f'{index:02}.txt'
        source.parent.mkdir(parents=True, exist_ok=True)
        content = f'原始输入 {index:02}\n'.encode()
        source.write_bytes(content)
        inputs.append(dict(path=str(source), sha256=hashlib.sha256(content).hexdigest(),
                           versionId=hashlib.sha256((source.name + ':first-version').encode()).hexdigest()))
    at = job['updated_at']
    node = dict(id='summary', title='汇总固定输入', source='bridge', plannedAgent='fixture-agent',
                dependencies=[], status='dispatching', attempt=1, artifacts=[], updatedAt=at,
                dispatch=dict(inputs=inputs))
    return dict(jid=job['job_id'], title=job['title'], workRoot=str(directory), version=version,
                createdAt=at, updatedAt=at, nodes={node['id']: node},
                events=[dict(at=at, type='fixture', summary=summary)])


def _graph_at_character_size(root, project, job, version, size):
    plan = _orchestration_with_fixed_inputs(root, project, job, version, '')
    plan['events'][0]['summary'] = 'x' * (size - len(packed(plan)))
    assert len(packed(plan)) == size
    return plan


def _pending_job(root, jid):
    return root / '.workspace' / 'remote-pending' / f'jobs-{jid}.json'


def _assert_local_revision(root, job):
    path = Jobs(Workspace(root)).file(job['job_id'])
    assert load(path) == job
    assert load(path.parent / 'checkpoints' / f"{job['revision']:08}.json") == job
    handoff = (path.parent / 'HANDOFF.md').read_text().split('\n\n')[-1]
    assert json.loads(handoff)['revision'] == job['revision']


def _install_partial_write(monkeypatch, rows, *, delay_repair=False):
    original = Feishu.command
    writes = []
    delayed = {}

    def command(self, action, table, args):
        if table != 'jobs' or '--record-id' not in args:
            pytest.fail('Expected a single-row update on the synthetic jobs table')
        record_id = args[args.index('--record-id') + 1]
        fields = json.loads(args[args.index('--json') + 1])
        writes.append(copy.deepcopy(fields))
        if set(fields) == {'执行数据'}:
            if not delay_repair:
                return original(self, action, table, args)
            delayed.update(fields)
        else:
            rows[table][record_id].update({field: value for field, value in fields.items() if field != '执行数据'})
        return dict(ok=True, data={'record': {'record_id_list': [record_id]}})

    monkeypatch.setattr(Feishu, 'command', command)
    monkeypatch.setattr('aiws.remote_store.time.sleep', lambda _: None)
    return writes, delayed


def _assert_remote_snapshot(root, row, plan):
    logical = RemoteStore(Workspace(root)).decode('jobs', row)
    fingerprint = hashlib.sha256(packed(logical).encode()).hexdigest()
    assert logical['orchestration'] == plan
    assert row['数据指纹'] == fingerprint
    assert json.loads(row['执行数据']) == dict(aiws_job_snapshot=1, job_id=logical['job_id'],
                                                revision=logical['revision'], sha256=fingerprint)
    snapshot = root / '.workspace' / 'manifests' / f'{fingerprint}.json'
    assert json.loads(snapshot.read_bytes()) == logical
    return logical


@pytest.mark.parametrize('legacy_prepared', [False, True])
def test_large_orchestration_restores_thirteen_inputs_after_delayed_body_write(remote_workspace, monkeypatch,
                                                                             legacy_prepared):
    root, project, job, rows = remote_workspace
    service = Service(root)
    jid = job['job_id']
    record_id = next(iter(rows['jobs']))
    initial_body = json.loads(rows['jobs'][record_id]['执行数据'])
    assert initial_body['revision'] == 1 and 'aiws_job_snapshot' not in initial_body
    claim = service.call('claim_job', dict(jid=jid, owner='NEXT', revision=job['revision']))
    request = dict(jid=jid, revision=claim['revision'], lease_token=claim['lease']['token'])
    first_plan = _graph_at_character_size(root, project, job, 1, 102029)
    first = service.call('save_orchestration', {**request, 'plan': first_plan})
    first_row = copy.deepcopy(rows['jobs'][record_id])
    first_logical = _assert_remote_snapshot(root, first_row, first_plan)
    assert 102029 < len(packed(first_logical)) < 104000
    assert Service(root).call('get_orchestration', dict(jid=jid)) == first

    writes, delayed = _install_partial_write(monkeypatch, rows, delay_repair=True)
    second_plan = _graph_at_character_size(root, project, job, 2, 102454)
    second_request = {**request, 'revision': first['revision'], 'plan': second_plan}
    with pytest.raises(Error) as partial:
        service.call('save_orchestration', second_request)
    assert partial.value.code in {'REMOTE_DRIFT', 'REMOTE_UNCERTAIN'}
    pending = _pending_job(root, jid)
    row = rows['jobs'][record_id]
    assert row['版本号'] == first['revision'] + 1
    assert row['执行数据'] == first_row['执行数据']
    assert row['操作ID'] == writes[0]['操作ID'] != first_row['操作ID']
    assert json.loads(Jobs(Workspace(root)).file(jid).read_bytes())['revision'] == first['revision']
    stale_wire = first_row['执行数据']
    if legacy_prepared:
        # The old writer persisted a full inline target and no prior row metadata.
        legacy = json.loads(pending.read_bytes())
        legacy.pop('record_id', None)
        legacy.pop('previous_hash', None)
        desired = root / '.workspace' / 'manifests' / f"{row['数据指纹']}.json"
        legacy['fields']['执行数据'] = packed(json.loads(desired.read_bytes()))
        put_json(pending, legacy)
        stale_wire = packed(first_logical)
        row['执行数据'] = stale_wire
    prepared = pending.read_bytes()
    reconcile = dict(jid=jid, repair_payload=True)
    with pytest.raises(Error) as disabled:
        Service(root).call('reconcile_remote', dict(jid=jid))
    assert disabled.value.code == 'REMOTE_DRIFT'
    assert len(writes) == 1

    with pytest.raises(Error) as stale_readback:
        Service(root).call('reconcile_remote', reconcile)
    assert stale_readback.value.code == 'REMOTE_UNCERTAIN'
    assert pending.read_bytes() == prepared
    assert writes[1:] == [{'执行数据': writes[0]['执行数据']}]
    assert row['执行数据'] == stale_wire

    row.update(delayed)
    operation_id = row['操作ID']
    row['操作ID'] = '0' * 64
    with pytest.raises(Error) as next_write:
        Service(root).call('checkpoint_job', dict(jid=jid, revision=row['版本号'], lease_token=request['lease_token'],
                                                 patch={'status': 'in_progress'}))
    assert next_write.value.code == 'REMOTE_DRIFT'
    assert pending.read_bytes() == prepared and len(writes) == 2
    with pytest.raises(Error) as drifted_after_write:
        Service(root).call('reconcile_remote', reconcile)
    assert drifted_after_write.value.code == 'REMOTE_DRIFT'
    assert pending.read_bytes() == prepared
    assert len(writes) == 2
    row['操作ID'] = operation_id
    assert Service(root).call('reconcile_remote', reconcile) == {'recovered': [jid], 'unresolved': []}
    assert not pending.exists()
    assert Service(root).call('reconcile_remote', reconcile) == {'recovered': [], 'unresolved': []}
    second = Service(root).call('get_orchestration', dict(jid=jid))
    assert second == dict(job_id=jid, revision=first['revision'] + 1, orchestration=second_plan)
    assert Service(root).call('save_orchestration', second_request) == {**second, 'replayed': True}
    assert len(rows['jobs']) == 1 and len(writes) == 2
    second_logical = _assert_remote_snapshot(root, row, second_plan)
    _assert_local_revision(root, RemoteStore(Workspace(root)).hydrate_job(second_logical))
    assert 102454 < len(packed(second_logical)) < 104500
    assert _assert_remote_snapshot(root, first_row, first_plan) == first_logical
    inputs = second['orchestration']['nodes']['summary']['dispatch']['inputs']
    assert inputs == first_plan['nodes']['summary']['dispatch']['inputs']
    assert len({item['versionId'] for item in inputs}) == 13
    for item in inputs:
        source = Path(item['path'])
        assert source.is_relative_to(root)
        assert hashlib.sha256(source.read_bytes()).hexdigest() == item['sha256']


@pytest.mark.parametrize(('interrupted_file', 'recovery'), [
    ('checkpoint', 'reconcile'), ('job', 'replay'), ('handoff', 'next-write'),
])
def test_verified_remote_write_keeps_pending_until_local_revision_is_complete(
        remote_workspace, monkeypatch, interrupted_file, recovery):
    from aiws import jobs as jobs_module

    root, project, job, rows = remote_workspace
    jid = job['job_id']
    service = Service(root)
    claim = service.call('claim_job', dict(jid=jid, owner='NEXT', revision=job['revision']))
    revision = claim['revision'] + 1
    plan = _graph_at_character_size(root, project, job, 1, 102029)
    request = dict(jid=jid, revision=claim['revision'], plan=plan, lease_token=claim['lease']['token'])
    path = Jobs(Workspace(root)).file(jid)
    checkpoint = path.parent / 'checkpoints' / f'{revision:08}.json'
    failure = {'checkpoint': checkpoint, 'job': path, 'handoff': path.parent / 'HANDOFF.md'}[interrupted_file]
    pending = _pending_job(root, jid)
    writes = []
    command, original_put, original_atomic = Feishu.command, jobs_module.put_json, jobs_module.atomic
    interrupt = True

    def observe_write(self, action, table, args):
        writes.append(json.loads(args[args.index('--json') + 1])['版本号'])
        return command(self, action, table, args)

    def fail_path(target):
        if interrupt and target == failure:
            assert pending.is_file()
            raise OSError('simulated interruption of the local write')

    def put_with_interruption(target, value):
        fail_path(target)
        return original_put(target, value)

    def atomic_with_interruption(target, value):
        fail_path(target)
        return original_atomic(target, value)

    monkeypatch.setattr(Feishu, 'command', observe_write)
    monkeypatch.setattr(jobs_module, 'put_json', put_with_interruption)
    monkeypatch.setattr(jobs_module, 'atomic', atomic_with_interruption)
    with pytest.raises(Error) as failed:
        service.call('save_orchestration', request)
    assert failed.value.code == 'REMOTE_UNCERTAIN'
    assert writes == [revision]
    prepared = pending.read_bytes()
    row = next(iter(rows['jobs'].values()))
    store = RemoteStore(Workspace(root))
    remote_job = store.hydrate_job(_assert_remote_snapshot(root, row, plan))
    assert remote_job['revision'] == revision

    # A restart can encounter the same local failure while consuming a verified pending entry.
    with pytest.raises(Error) as failed_again:
        Service(root).call('reconcile_remote', dict(jid=jid))
    assert failed_again.value.code == 'REMOTE_UNCERTAIN'
    assert pending.read_bytes() == prepared
    assert writes == [revision]

    interrupt = False
    restarted = Service(root)
    if recovery == 'reconcile':
        assert restarted.call('reconcile_remote', dict(jid=jid)) == {'recovered': [jid], 'unresolved': []}
        _assert_local_revision(root, remote_job)
    elif recovery == 'replay':
        assert restarted.call('save_orchestration', request)['replayed'] is True
        _assert_local_revision(root, remote_job)
    else:
        next_job = restarted.call('checkpoint_job', dict(jid=jid, revision=revision,
                                  lease_token=request['lease_token'], patch={'status': 'in_progress'}))
        _assert_local_revision(root, store.job(jid))
        assert next_job['revision'] == revision + 1
    assert load(checkpoint) == remote_job
    assert not pending.exists()
    assert restarted.call('reconcile_remote', dict(jid=jid)) == {'recovered': [], 'unresolved': []}
    assert restarted.call('save_orchestration', request)['replayed'] is True
    assert writes == ([revision, revision + 1] if recovery == 'next-write' else [revision])


def test_interrupted_remote_create_keeps_its_id_and_can_finish_on_request_replay(remote_workspace, monkeypatch):
    from aiws import jobs as jobs_module

    root, _, job, rows = remote_workspace
    service = Service(root)
    jid = f"JOB-{int(job['job_id'][4:]) + 1:04}"
    args = dict(title='待确认任务', goal='交付', scope=job['scope'], request_id='first-create')
    original = jobs_module.put_json

    def interrupt_first_checkpoint(path, value):
        if path.parent.name == 'checkpoints' and value['job_id'] == jid:
            raise OSError('simulated interruption of the first checkpoint')
        return original(path, value)

    monkeypatch.setattr(jobs_module, 'put_json', interrupt_first_checkpoint)
    with pytest.raises(Error) as failed:
        service.call('create_job', args)
    assert failed.value.code == 'REMOTE_UNCERTAIN'
    pending = _pending_job(root, jid)
    prepared = pending.read_bytes()
    assert not Jobs(Workspace(root)).file(jid).parent.exists()
    other = Service(root).call('create_job', {**args, 'title': '并行新任务', 'request_id': 'second-create'})
    assert other['job_id'] != jid
    assert pending.read_bytes() == prepared
    assert {row['任务ID'] for row in rows['jobs'].values()} == {job['job_id'], jid, other['job_id']}
    assert len(rows['jobs']) == 3

    monkeypatch.setattr(jobs_module, 'put_json', original)
    recovered = Service(root).call('create_job', args)
    assert recovered['job_id'] == jid and recovered['revision'] == 1
    _assert_local_revision(root, RemoteStore(Workspace(root)).job(jid))
    assert not pending.exists()
    assert Service(root).call('create_job', args) == recovered
    assert len(rows['jobs']) == 3


@pytest.mark.parametrize('drift', ['operation', 'record', 'scalar', 'earlier-revision', 'changed-body', 'local-cache'])
def test_payload_repair_refuses_an_unproven_mixed_row(remote_workspace, monkeypatch, drift):
    root, project, job, rows = remote_workspace
    service = Service(root)
    jid = job['job_id']
    record_id = next(iter(rows['jobs']))
    first_row = copy.deepcopy(rows['jobs'][record_id])
    claim = service.call('claim_job', dict(jid=jid, owner='NEXT', revision=job['revision']))
    writes, _ = _install_partial_write(monkeypatch, rows)
    plan = _graph_at_character_size(root, project, job, 1, 102029)
    with pytest.raises(Error) as partial:
        service.call('save_orchestration', dict(jid=jid, revision=claim['revision'],
                                                lease_token=claim['lease']['token'], plan=plan))
    assert partial.value.code in {'REMOTE_DRIFT', 'REMOTE_UNCERTAIN'}
    pending = _pending_job(root, jid)
    prepared = pending.read_bytes()
    row = rows['jobs'][record_id]
    if drift == 'operation':
        row['操作ID'] = '0' * 64
    elif drift == 'record':
        row['record_id'] = 'different-record'
    elif drift == 'scalar':
        row['标题'] = '未登记的标题'
    elif drift == 'earlier-revision':
        row['执行数据'] = first_row['执行数据']
    elif drift == 'changed-body':
        old_body = json.loads(row['执行数据'])
        old_body['goal'] = '与本地基线不同的旧正文'
        row['执行数据'] = packed(old_body)
    else:
        cached = Jobs(Workspace(root)).file(jid)
        baseline = json.loads(cached.read_bytes())
        baseline['goal'] = '本地缓存的非授权变更'
        put_json(cached, baseline)
    before = copy.deepcopy(row)
    with pytest.raises(Error) as rejected:
        Service(root).call('reconcile_remote', dict(jid=jid, repair_payload=True))
    assert rejected.value.code == 'REMOTE_DRIFT'
    assert pending.read_bytes() == prepared
    assert row == before and len(writes) == 1


def test_bound_session_can_repair_only_its_own_job_and_project(remote_workspace, monkeypatch):
    root, project, job, rows = remote_workspace
    service = Service(root)
    jid = job['job_id']
    pid = project['project_id']
    other_project = service.call('create_project', dict(name='隔离项目'))
    other_pid = other_project['project_id']
    other_job = service.call('create_job', dict(title='其他任务', goal='隔离对照', request_id='other-job',
                                               scope={**job['scope'], 'project_ids': [other_pid]}))
    session = 'bound-office-session'
    other_session = 'other-office-session'
    service.call('bind_session', dict(session_id=session, jid=jid))
    service.call('bind_session', dict(session_id=other_session, jid=other_job['job_id']))
    claim = service.call('claim_job', dict(jid=jid, owner='NEXT', revision=job['revision']))
    writes, _ = _install_partial_write(monkeypatch, rows)
    plan = _graph_at_character_size(root, project, job, 1, 102029)
    with pytest.raises(Error) as partial:
        service.call('save_orchestration', dict(jid=jid, revision=claim['revision'],
                                                lease_token=claim['lease']['token'], plan=plan))
    assert partial.value.code in {'REMOTE_DRIFT', 'REMOTE_UNCERTAIN'}
    pending = _pending_job(root, jid)
    prepared = pending.read_bytes()
    before = copy.deepcopy(rows['jobs'])
    attempts = [
        dict(session_id='unbound-office-session', jid=jid, project_id=pid),
        dict(session_id=other_session, jid=jid, project_id=pid),
        dict(session_id=session, jid=other_job['job_id'], project_id=pid),
        dict(session_id=session, jid=jid, project_id=other_pid),
    ]
    for arguments in attempts:
        with pytest.raises(Error):
            Service(root).call('reconcile_job_payload', arguments)
        assert rows['jobs'] == before
        assert pending.read_bytes() == prepared
        assert len(writes) == 1

    assert Service(root).call('reconcile_job_payload', dict(session_id=session)) == {
        'recovered': [jid], 'unresolved': [],
    }
    assert not pending.exists()
    assert Service(root).call('reconcile_job_payload', dict(session_id=session, jid=jid, project_id=pid)) == {
        'recovered': [], 'unresolved': [],
    }
    assert writes[1:] == [{'执行数据': writes[0]['执行数据']}]
    assert Service(root).call('get_orchestration', dict(jid=jid))['orchestration'] == plan


def test_utf8_snapshot_threshold_and_oversized_scalar_preflight(remote_workspace, monkeypatch):
    root, project, job, rows = remote_workspace
    service = Service(root)
    jid = job['job_id']
    claim = service.call('claim_job', dict(jid=jid, owner='NEXT', revision=job['revision']))
    token = claim['lease']['token']
    plan = _orchestration_with_fixed_inputs(root, project, job, 1, '核' * 22000)
    saved = service.call('save_orchestration', dict(jid=jid, revision=claim['revision'], lease_token=token, plan=plan))
    row = next(iter(rows['jobs'].values()))
    logical = _assert_remote_snapshot(root, row, plan)
    assert len(packed(logical)) < 64 * 1024 < len(packed(logical).encode())
    before = copy.deepcopy(row)
    cache = Jobs(Workspace(root)).file(jid).read_bytes()

    def observe_write(self, action, table, args):
        pytest.fail('Oversized scalar should be rejected before invoking the remote command')

    monkeypatch.setattr(Feishu, 'command', observe_write)
    with pytest.raises(Error) as invalid:
        service.call('checkpoint_job', dict(jid=jid, revision=saved['revision'], lease_token=token,
                                           patch={'acceptance': ['核' * 22000]}))
    assert invalid.value.code == 'REMOTE_FIELD_TOO_LARGE'
    assert '验收条件' in invalid.value.message and str(len(('核' * 22000).encode())) in invalid.value.message
    assert not _pending_job(root, jid).exists()
    assert row == before and Jobs(Workspace(root)).file(jid).read_bytes() == cache

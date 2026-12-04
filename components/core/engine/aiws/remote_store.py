"""Remote authority, serialized by the single coordinator workspace.

Remote fields are validated against the canonical payload. Direct edits fail closed.
An ambiguous write is journalled and reconciled before another write is allowed.
"""
import hashlib
import json
import platform
import re
import time
import datetime as dt
from .core import Error, load, put_json
from .feishu import Feishu


PROJECT_STATUS={'new':'待启动','active':'进行中','paused':'暂停','completed':'已完成','archived':'已归档'}
JOB_STATUS={'new':'待处理','in_progress':'进行中','blocked':'等待','review':'待验收','completed':'已完成','cancelled':'已取消'}

def packed(value):return json.dumps(value,ensure_ascii=False,sort_keys=True,separators=(',',':'))

# Local wire budget, measured in UTF-8 bytes. It is deliberately independent
# of the service's character accounting. The logical digest never changes.
CELL_BUDGET = 64 * 1024

def content_hash(value):
    return hashlib.sha256(packed(value).encode()).hexdigest()

def verify_operation(entity,prepared,row):
    if entity!='jobs':return
    operation=hashlib.sha256(('jobs'+prepared['identity']+prepared['hash']).encode()).hexdigest()
    if (row.get('任务ID')!=prepared['identity'] or prepared['fields'].get('操作ID')!=operation
            or row.get('操作ID')!=operation
            or ('record_id' in prepared and row.get('record_id')!=prepared['record_id'])):
        raise Error('REMOTE_DRIFT','Remote record or operation differs from the prepared write')

def date_value(value):
    """Canonical millisecond instant; empty leases remain empty, never epoch zero."""
    if value in (None, ''):return None
    if isinstance(value,str) and value.replace('.','',1).isdigit():value=float(value)
    if isinstance(value,(int,float)):
        value=dt.datetime.fromtimestamp(value,dt.timezone.utc)
    else:
        value=dt.datetime.fromisoformat(value.replace('Z','+00:00'))
    if value.tzinfo is None:raise Error('INVALID_DATA','Datetime requires timezone')
    return value.astimezone(dt.timezone.utc).isoformat(timespec='milliseconds')

def enabled(w):
    p=w.path('.workspace/feishu.json')
    return p.exists() and load(p).get('mode')=='active'

class RemoteStore:
    def __init__(self,w):
        self.w=w;self.transport=Feishu(w);self.config=self.transport.config
        if self.config.get('mode')=='active' and self.config.get('coordinator')!=platform.node()+':'+str(w.root):
            raise Error('WRONG_COORDINATOR','Use the original coordinator; restored copies are not writers')
    def read_row(self,entity,identity):
        key='任务ID' if entity=='jobs' else '项目ID'
        for delay in (0,.3,.7,1.5):
            if delay:time.sleep(delay)
            found=self.transport.rows(entity,key,identity,limit=2,system=True)
            if found['has_more'] or len(found['items'])>1:raise Error('CONFLICT','Duplicate remote identity')
            row=found['items'][0] if found['items'] else None
            if self.config.get('mode')!='active' or (row and row.get('执行数据')):return row
        return row
    def payload(self,entity,wire):
        try: data=json.loads(wire)
        except (ValueError,TypeError):raise Error('REMOTE_DRIFT','Invalid canonical data')
        if not isinstance(data,dict):raise Error('REMOTE_DRIFT','Invalid canonical object')
        if 'aiws_job_snapshot' in data:
            digest=data.get('sha256')
            if (entity!='jobs' or data['aiws_job_snapshot']!=1 or
                    not isinstance(digest,str) or not re.fullmatch('[a-f0-9]{64}',digest)):
                raise Error('REMOTE_DRIFT','Invalid job snapshot reference')
            snapshot=load(self.w.path('.workspace/manifests/'+digest+'.json'))
            if (content_hash(snapshot)!=digest or snapshot.get('job_id')!=data.get('job_id')
                    or snapshot.get('revision')!=data.get('revision')):
                raise Error('REMOTE_DRIFT','Referenced job snapshot does not match its identity or fingerprint')
            return snapshot
        return data

    def wire(self,entity,data):
        text=packed(data)
        if entity!='jobs' or len(text.encode())<=CELL_BUDGET:return text
        digest=content_hash(data)
        path=self.w.path('.workspace/manifests/'+digest+'.json')
        if not path.exists():put_json(path,data)
        if content_hash(load(path))!=digest:raise Error('INVALID_DATA','Pinned job snapshot failed readback')
        return packed(dict(aiws_job_snapshot=1,job_id=data['job_id'],revision=data['revision'],sha256=digest))

    def decode(self,entity,row):
        if not row or not row.get('执行数据'):raise Error('REMOTE_NOT_READY','Missing canonical remote data')
        data=self.payload(entity,row['执行数据'])
        if row.get('数据指纹')!=content_hash(data):raise Error('REMOTE_DRIFT','Remote payload fingerprint changed')
        expected=self.fields(entity,data)
        for k,v in expected.items():
            actual=row.get(k)
            if entity=='jobs' and k in ('更新时间','认领有效期'):
                actual=date_value(actual)
            if (actual or '')!=(v or ''):raise Error('REMOTE_DRIFT','Remote fields were edited outside aiws; reconcile explicitly')
        return data
    def fields(self,entity,data):
        if entity=='projects':
            return {'项目ID':data['project_id'],'项目名称':data['name'],'别名':'\n'.join(data.get('aliases',[])),'目标与边界':data.get('goal','待确认'),'状态':[PROJECT_STATUS[data['status']]],'状态说明':data.get('status_note',''),'项目目录':data['path'],'时间线入口':data['path']+'/记忆/TIMELINE.md','负责人':data.get('owner','待确认')}
        dirs=data.get('directories',[])
        return {'任务ID':data['job_id'],'所属项目ID':data.get('project_links',[]),'标题':data['title'],'关键词':'\n'.join(data.get('keywords',[])),'目标':data['goal'],'验收条件':'\n'.join(data['acceptance']),'状态':[JOB_STATUS[data['status']]],'等待原因':'\n'.join(data['open_issues']),'进度摘要':'\n'.join(data['completed']),'下一动作':'\n'.join(data['next_steps']),'有效约束':'\n'.join(data['decisions']),'工作目录':'\n'.join(x['work'] for x in dirs),'成果目录':'\n'.join(x['deliverables'] for x in dirs),'执行者':data.get('lease',{}).get('owner') or data['last_agent'],'认领有效期':date_value(data.get('lease',{}).get('expires')),'更新时间':date_value(data['updated_at']),'版本号':data['revision']}
    def job(self,jid):
        return self.hydrate_job(self.decode('jobs',self.read_row('jobs',jid)))
    def hydrate_job(self,data):
        data=dict(data)
        digest=data.pop('manifest_hash',None)
        if not isinstance(digest,str) or not re.fullmatch('[a-f0-9]{64}',digest):
            raise Error('INVALID_DATA','Invalid job manifest reference')
        manifest=self.w.path('.workspace/manifests/'+digest+'.json')
        content=load(manifest)
        if hashlib.sha256(packed(content).encode()).hexdigest()!=manifest.stem:raise Error('INVALID_DATA','Manifest changed')
        data.update(artifacts=content['artifacts'],sources=content['sources'])
        data.pop('directories',None)
        data.pop('project_links',None)
        return data
    def write_job(self,j,expected_revision,bootstrap=False):
        manifest=dict(schema_version=1,artifacts=j['artifacts'],sources=j['sources'])
        sha=hashlib.sha256(packed(manifest).encode()).hexdigest()
        put_json(self.w.path('.workspace/manifests/'+sha+'.json'),manifest)
        data={k:v for k,v in j.items() if k not in ('artifacts','sources')}
        data['manifest_hash']=sha
        links=[]
        for pid in j['scope']['project_ids']:
            project=self.read_row('projects',pid)
            if not project:raise Error('REMOTE_NOT_READY','Project must be registered first')
            links.append({'id':project['record_id']})
        data['project_links']=links
        data['directories']=j.get('directories') or [{'project_id':p['project_id'],'work':p['path']+'/工作/'+j.get('directory_name',j['job_id']),'deliverables':p['path']+'/成果/'+j.get('directory_name',j['job_id'])} for p in [self.w.project_for(pid) for pid in j['scope']['project_ids']]]
        return self.write('jobs',j['job_id'],data,expected_revision,bootstrap=bootstrap)

    def pending_path(self,entity,identity):
        return self.w.path(f'.workspace/remote-pending/{entity}-{identity}.json')

    def complete_write(self,entity,data,pending,*,bootstrap=False):
        # The remote readback commits the canonical revision. Keep its journal
        # until a restart can also find the checkpoint, job mirror and handoff.
        try:
            if entity=='jobs' and not bootstrap:
                from .jobs import Jobs
                Jobs(self.w).persist_local(self.hydrate_job(data))
            pending.unlink(missing_ok=True)
        except OSError as error:
            raise Error('REMOTE_UNCERTAIN','Remote write verified but local confirmation is incomplete; reconcile before continuing') from error

    def finish_pending_job(self,jid,revision):
        """Complete the current verified revision on an idempotent job replay."""
        pending=self.pending_path('jobs',jid)
        if pending.is_file() and load(pending)['fields'].get('版本号')==revision:
            result=self.reconcile(jid=jid)
            if result['unresolved']:
                raise Error('REMOTE_UNCERTAIN','Replayed job revision awaits verified readback')

    def write(self,entity,identity,data,expected_revision=None,bootstrap=False):
        fields=self.fields(entity,data)
        sha=hashlib.sha256(packed(data).encode()).hexdigest()
        fields.update({'执行数据':self.wire(entity,data),'数据指纹':sha})
        for key,value in fields.items():
            if isinstance(value,str) and len(value.encode())>CELL_BUDGET:
                raise Error('REMOTE_FIELD_TOO_LARGE',f'{key} is {len(value.encode())} UTF-8 bytes; local limit {CELL_BUDGET}')
        op=hashlib.sha256((entity+identity+sha).encode()).hexdigest()
        if entity=='jobs':fields['操作ID']=op
        prepared=dict(schema_version=1,hash=sha,fields=fields,identity=identity)
        pending=self.pending_path(entity,identity)
        row=self.read_row(entity,identity)
        if pending.exists():
            previous=load(pending)
            if row and row.get('数据指纹')==previous['hash']:
                verify_operation(entity,previous,row)
                self.complete_write(entity,self.decode(entity,row),pending,bootstrap=bootstrap)
                if previous['hash']==sha:
                    return {'record_id':row['record_id'],'verified':True,'replayed':True}
            else:raise Error('REMOTE_UNCERTAIN','Previous operation awaits reconciliation; no automatic repeated write')
        if row and row.get('数据指纹')==sha:
            verify_operation(entity,prepared,row)
            self.complete_write(entity,self.decode(entity,row),pending,bootstrap=bootstrap)
            return {'record_id':row['record_id'],'verified':True,'replayed':True}
        if row and not bootstrap:
            old=self.decode(entity,row)
            if entity=='jobs' and old['revision']!=expected_revision:raise Error('CONFLICT','Remote revision changed')
            if entity=='projects' and row['数据指纹']!=expected_revision:raise Error('CONFLICT','Project changed')
        elif not row and expected_revision not in (None,0) and not bootstrap:raise Error('CONFLICT','Remote record missing')
        if row:prepared.update(previous_hash=row.get('数据指纹'),record_id=row.get('record_id'))
        put_json(pending,prepared)
        args=['--json',json.dumps(fields,ensure_ascii=False)]
        if row:args+=['--record-id',row['record_id']]
        self.transport.command('+record-upsert',self.config[entity+'_table'],args)
        # Feishu can acknowledge before reads reflect the update.
        for delay in (0,.5,1,2,4):
            if delay:time.sleep(delay)
            latest=self.read_row(entity,identity)
            if latest and latest.get('数据指纹')==sha:
                try:
                    verify_operation(entity,prepared,latest)
                    verified=self.decode(entity,latest)
                except Error as error:
                    if error.code=='REMOTE_DRIFT' and delay!=4:continue
                    raise
                self.complete_write(entity,verified,pending,bootstrap=bootstrap)
                return {'record_id':latest['record_id'],'verified':True}
        raise Error('REMOTE_UNCERTAIN','Write acknowledged but not yet visible; reconcile before continuing')

    def query(self,project_id=None,query='',status='active',limit=20,offset=0):
        conditions=[]
        if project_id:
            p=self.read_row('projects',project_id)
            if not p:raise Error('INVALID_SCOPE','Unknown project')
            conditions.append(['所属项目ID','intersects',[{'id':p['record_id']}]])
        if query:conditions.append(['任务ID','==',query] if query.startswith('JOB-') else ['标题','intersects',query])
        if status=='active':conditions.append(['状态','disjoint',['已完成','已取消']])
        elif status:
            if status not in JOB_STATUS:raise Error('INVALID_ARGUMENT','Unknown status')
            conditions.append(['状态','intersects',[JOB_STATUS[status]]])
        page=self.transport.rows('jobs',conditions=conditions,limit=limit,offset=offset,projection=['任务ID','标题','状态','版本号','更新时间'])
        reverse={v:k for k,v in JOB_STATUS.items()}
        return {'items':[dict(job_id=r['任务ID'],title=(r.get('标题') or '')[:160],status=reverse.get((r.get('状态') or [''])[0],'unknown'),revision=r.get('版本号'),updated_at=r.get('更新时间')) for r in page['items']], 'has_more':page['has_more'],'next_offset':offset+limit if page['has_more'] else None}

    def write_job_migration(self,j):return self.write_job(j,None,bootstrap=True)

    def projects(self):
        result=[];offset=0
        while True:
            page=self.transport.rows('projects',limit=100,offset=offset,system=True)
            result.extend(self.decode('projects',row) for row in page['items'])
            if not page['has_more']:break
            offset+=100
        return result

    def repair_job_payload(self,item,row):
        from .jobs import Jobs
        jid=item['identity']
        fields=item['fields']
        if not row.get('record_id') or ('record_id' in item and row['record_id']!=item['record_id']):
            raise Error('REMOTE_DRIFT','Pending operation belongs to a different record')
        # Verify the desired canonical bytes and ALL current business scalars
        # without trusting the mixed row's body. Only that one field may differ.
        intended=self.payload('jobs',fields.get('执行数据'))
        expected_op=hashlib.sha256(('jobs'+jid+item['hash']).encode()).hexdigest()
        if (intended.get('job_id')!=jid or fields.get('数据指纹')!=item['hash']
                or row.get('数据指纹')!=item['hash'] or row.get('操作ID')!=expected_op
                or fields.get('操作ID')!=expected_op):
            raise Error('REMOTE_DRIFT','Pending operation identity does not match')
        self.decode('jobs',fields)
        self.decode('jobs',{**row,'执行数据':fields['执行数据']})
        old=self.payload('jobs',row.get('执行数据'))
        if (old.get('job_id')!=jid or type(old.get('revision')) is not int
                or old['revision']+1!=intended.get('revision')
                or ('previous_hash' in item and content_hash(old)!=item['previous_hash'])):
            raise Error('REMOTE_DRIFT','Remote body is not the confirmed predecessor')
        if ('previous_hash' not in item and
                any(old.get(key)!=intended.get(key) for key in ('project_links','directories'))):
            raise Error('REMOTE_DRIFT','Legacy predecessor scope differs from the prepared job')
        if self.hydrate_job(old)!=load(Jobs(self.w).file(jid)):
            raise Error('REMOTE_DRIFT','Remote body differs from the last local confirmed job')
        wire=self.wire('jobs',intended)
        if self.read_row('jobs',jid)!=row:raise Error('REMOTE_UNCERTAIN','Record changed during reconciliation')
        self.transport.command('+record-upsert',self.config['jobs_table'],[
            '--json',json.dumps({'执行数据':wire},ensure_ascii=False),'--record-id',row['record_id']])
        for delay in (0,.5,1,2,4):
            if delay:time.sleep(delay)
            latest=self.read_row('jobs',jid)
            if (latest and latest.get('record_id')==row['record_id'] and latest.get('操作ID')==expected_op
                    and latest.get('数据指纹')==item['hash'] and latest.get('执行数据')==wire):
                return self.decode('jobs',latest)
        raise Error('REMOTE_UNCERTAIN','Repaired body awaits exact readback')

    def reconcile(self,jid=None,repair_payload=False):
        recovered=[];unresolved=[]
        if jid is not None and (not isinstance(jid,str) or not re.fullmatch(r'JOB-[0-9]+',jid)):
            raise Error('INVALID_ARGUMENT','Invalid job ID')
        if type(repair_payload) is not bool or (repair_payload and not jid):
            raise Error('INVALID_ARGUMENT','Payload repair needs a single job')
        folder=self.w.path('.workspace/remote-pending')
        files=[self.pending_path('jobs',jid)] if jid else folder.glob('*.json')
        for path in files:
            if not path.is_file():continue
            item=load(path);entity='jobs' if path.name.startswith('jobs-') else 'projects'
            if jid and item.get('identity')!=jid:raise Error('REMOTE_DRIFT','Pending job identity differs')
            row=self.read_row(entity,item['identity'])
            if not row or row.get('数据指纹')!=item['hash']:
                unresolved.append(item['identity']);continue
            verify_operation(entity,item,row)
            try:data=self.decode(entity,row)
            except Error as error:
                if error.code!='REMOTE_DRIFT' or not repair_payload:raise
                data=self.repair_job_payload(item,row)
            self.complete_write(entity,data,path)
            recovered.append(item['identity'])
        return {'recovered':recovered,'unresolved':unresolved}

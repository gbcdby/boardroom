"""Offline tests: synthetic source/slot and local Git only, no remote deletion."""
import importlib.util
import copy
import contextlib
import io
from unittest.mock import patch
import hashlib
import json
from pathlib import Path
import tempfile
import unittest

spec=importlib.util.spec_from_file_location('historical',Path(__file__).with_name('historical-branch-cleanup.py'))
h=importlib.util.module_from_spec(spec);spec.loader.exec_module(h)
c=h.c
MAN=h.load_manifest()
CONTROL={'control_issue':540,'control_issue_id':7255975928,'trusted_main':MAN['baseline_main'],'run_id':'12345'}
ENV={'ARCHIVE_ID':'345','ARCHIVE_DIGEST':'f'*64}
class Fake:
    def __init__(self,rows):
        self.live={r['ref']:r['tip'] for r in rows};self.calls=[];self.bad=None;self.broken=False;self.after_restore=None;self.delete_fail=None
    def init(self):self.calls.append('init')
    def verify_main(self,control,manifest):self.calls.append('main')
    def remote_ref(self,ref):return self.live.get(ref)
    def verify_tip(self,row,manifest,control):
        self.calls.append(('check',row['ref']))
        h.need(row['ref']!=self.bad,'unsafe')
        h.need(self.live.get(row['ref'])==row['tip'],'drift')
    def make_bundle(self,rows,bundle):
        self.calls.append('bundle');bundle.write_bytes(b'local synthetic bundle')
        h.need(not self.broken,'bundle')
        return self.restore_bundle(rows,bundle,'restore.git')
    def restore_bundle(self,rows,bundle,name):
        self.calls.append(('restore',name));proof={r['archive_ref']:'a'*40 for r in rows};digest=c.file_sha(bundle)
        if self.after_restore==name:bundle.write_bytes(b'drift')
        return proof,digest
    def delete_tip(self,row):
        self.calls.append(('delete',row['ref']))
        h.need(row['ref']!=self.delete_fail,'failed')
        self.live.pop(row['ref'])
def env(a):return {**ENV,'ARCHIVE_SELECTION_SHA256':c.file_sha(a/'metadata.json')}
def simulated_delete(*args):
    # Do not emit product success log labels from a fake backend.
    with contextlib.redirect_stdout(io.StringIO()):
        return h.delete(*args)
class Tests(unittest.TestCase):
    def test_exact_manifest_partition(self):
        self.assertEqual(len(MAN['entries']),50)
        parts=[h.batch_rows(MAN,i) for i in range(10)]
        self.assertTrue(all(len(p)==5 for p in parts))
        self.assertEqual([r['ref'] for p in parts for r in p],[r['ref'] for r in MAN['entries']])
        self.assertEqual(len({r['tip'] for p in parts for r in p}),50)
        for x in (-1,10,True,1.0):
            with self.assertRaises(c.Denied):h.batch_rows(MAN,x)
    def test_retired_control_has_no_active_issue(self):
        self.assertEqual((h.CONTROL_NUMBER,h.CONTROL_ID),(None,None))
        with self.assertRaises(c.Denied):h.event_identity({}, {})
    def test_archive_before_delete_and_exact_batch(self):
        rows=h.batch_rows(MAN,0)
        with tempfile.TemporaryDirectory() as d:
            a=Path(d)/'archive';f=Fake(rows)
            self.assertTrue(h.prepare(CONTROL,MAN,0,f,a))
            self.assertFalse(any(x[0]=='delete' for x in f.calls if isinstance(x,tuple)))
            self.assertEqual(simulated_delete(CONTROL,MAN,0,f,a,env(a)),5)
            self.assertLess(f.calls.index(('restore','delete-restore.git')),f.calls.index(('delete',rows[0]['ref'])))
            self.assertFalse(f.live)
    def test_positive_absence_never_filled_from_next_batch(self):
        rows=h.batch_rows(MAN,0)
        with tempfile.TemporaryDirectory() as d:
            a=Path(d)/'archive';f=Fake(MAN['entries']);f.live.pop(rows[0]['ref'])
            self.assertTrue(h.prepare(CONTROL,MAN,0,f,a))
            self.assertEqual(simulated_delete(CONTROL,MAN,0,f,a,env(a)),4)
            self.assertTrue(all(r['ref'] in f.live for r in MAN['entries'][5:]))
    def test_prep_wrong_tip_or_unsafe_no_archive_or_delete(self):
        rows=h.batch_rows(MAN,0)
        for mode in ('moved','unsafe','broken','drift'):
            with self.subTest(mode=mode),tempfile.TemporaryDirectory() as d:
                a=Path(d)/'archive';f=Fake(rows)
                if mode=='moved':f.live[rows[0]['ref']]='0'*40
                elif mode=='unsafe':f.bad=rows[0]['ref']
                elif mode=='broken':f.broken=True
                else:f.after_restore='restore.git'
                with self.assertRaises(c.Denied):h.prepare(CONTROL,MAN,0,f,a)
                self.assertFalse((a/'metadata.json').exists())
                self.assertFalse(any(x[0]=='delete' for x in f.calls if isinstance(x,tuple)))
    def test_delete_fail_closed_before_any_push(self):
        rows=h.batch_rows(MAN,0)
        for mode in ('no-receipt','moved','unsafe','bundle','restore-drift','reappeared','wrong-batch','metadata'):
            with self.subTest(mode=mode),tempfile.TemporaryDirectory() as d:
                a=Path(d)/'archive';f=Fake(rows)
                if mode=='reappeared':f.live.pop(rows[0]['ref'])
                h.prepare(CONTROL,MAN,0,f,a);e=env(a);batch=0
                if mode=='no-receipt':e['ARCHIVE_ID']=''
                elif mode=='moved':f.live[rows[3]['ref']]='0'*40
                elif mode=='unsafe':f.bad=rows[4]['ref']
                elif mode=='bundle':(a/'head.bundle').write_bytes(b'changed')
                elif mode=='restore-drift':f.after_restore='delete-restore.git'
                elif mode=='reappeared':f.live[rows[0]['ref']]=rows[0]['tip']
                elif mode=='wrong-batch':batch=1
                elif mode=='metadata':(a/'metadata.json').write_text('{}')
                with self.assertRaises(c.Denied):simulated_delete(CONTROL,MAN,batch,f,a,e)
                self.assertFalse(any(x[0]=='delete' for x in f.calls if isinstance(x,tuple)))
    def test_partial_failure_never_continues(self):
        rows=h.batch_rows(MAN,0)
        with tempfile.TemporaryDirectory() as d:
            a=Path(d)/'archive';f=Fake(rows);h.prepare(CONTROL,MAN,0,f,a)
            f.delete_fail=rows[1]['ref']
            with self.assertRaises(c.Denied):simulated_delete(CONTROL,MAN,0,f,a,env(a))
            self.assertNotIn(rows[0]['ref'],f.live)
            self.assertTrue(all(r['ref'] in f.live for r in rows[1:]))
            self.assertEqual([x[1] for x in f.calls if isinstance(x,tuple) and x[0]=='delete'],[r['ref'] for r in rows[:2]])

    def test_actual_local_union_bundle_two_exact_heads_and_independent_restore(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);src=root/'src';src.mkdir();job=root/'job';job.mkdir()
            b=h.Backend(job,'synthetic-offline-only')
            def git(*args):return b.git(list(args),src)
            git('init','--quiet')
            tips=[];trees=[]
            for i in range(2):
                (src/'fixture.txt').write_text(str(i)+'\n');git('add','fixture.txt')
                git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--quiet','-m','fixture')
                tips.append(git('rev-parse','HEAD'));trees.append(git('rev-parse','HEAD^{tree}'))
                git('update-ref',f'refs/heads/fixture/{i}',tips[-1])
            rows=[{'ref':f'refs/heads/fixture/{i}','tip':tip,'archive_ref':f'refs/heads/archive/{i:02d}','ordinal':i} for i,tip in enumerate(tips)]
            b.git(['init','--bare',str(b.bare)],job);b.git(['remote','add','origin',str(src)])
            git('update-ref','refs/heads/main',tips[-1])
            m={**MAN,'baseline_main':tips[-1]};control={**CONTROL,'trusted_main':tips[-1]}
            def api(path,**_):
                if path=='':return {'id':c.REPO_ID,'full_name':c.REPO,'owner':{'id':c.OWNER_ID,'login':c.OWNER},'default_branch':'main'}
                if path.startswith('/branches/'):
                    name=__import__('urllib.parse',fromlist=['unquote']).unquote(path.removeprefix('/branches/'))
                    return {'name':name,'protected':False,'commit':{'sha':next(r['tip'] for r in rows if r['ref']=='refs/heads/'+name)}}
                return []
            b.api=api
            b.verify_main(control,m)
            for row in rows:b.verify_tip(row,m,control)
            with self.assertRaises(c.Denied):b.verify_tip(rows[1],{**m,'baseline_main':tips[0]},control)
            bundle=job/'head.bundle';actual,sha=b.make_bundle(rows,bundle)
            self.assertEqual(actual,dict(zip([r['archive_ref'] for r in rows],trees)))
            self.assertEqual(sha,c.file_sha(bundle))
            self.assertEqual(b.restore_bundle(rows,bundle,'delete-restore.git'),(actual,sha))
            self.assertEqual(b.remote_ref(rows[0]['ref']),tips[0])
            self.assertEqual(b.remote_ref(rows[1]['ref']),tips[1])
            # Wrong roster must fail independent bundle proof; no actual deletion.
            other=root/'other';other.mkdir()
            with self.assertRaisesRegex(c.Denied,'bundle_roster'):
                h.Backend(other,'synthetic-offline-only').restore_bundle(rows[:1],bundle,'restore.git')

    def test_actual_fixed_api_checks_protection_rules_and_open_refs(self):
        row=h.batch_rows(MAN,0)[0];ref=row['ref'];name=ref.removeprefix('refs/heads/')
        from urllib.parse import quote
        for mode in ('ok','protected','protected-numeric','rules','rules-unknown','head','base','wrong-tip','wrong-name'):
            with self.subTest(mode=mode):
                b=h.Backend(Path('/virtual'),'synthetic-offline-only')
                b.remote_ref=lambda _:row['tip']
                calls=[]
                b.git=lambda args,cwd=None: calls.append(args) or (row['tip'] if args[0]=='rev-parse' else '')
                def api(path,**_):
                    calls.append(path)
                    if path.startswith('/branches/'):
                        return {'name':name if mode!='wrong-name' else 'other','protected':True if mode=='protected' else 0 if mode=='protected-numeric' else False,'commit':{'sha':row['tip'] if mode!='wrong-tip' else '0'*40}}
                    if path.startswith('/rules/'):return [{'type':'deletion'}] if mode=='rules' else None if mode=='rules-unknown' else []
                    if 'head=' in path:return [{'number':1}] if mode=='head' else []
                    if 'base=' in path:return [{'number':1}] if mode=='base' else []
                    raise AssertionError(path)
                b.api=api
                if mode=='ok':
                    b.verify_tip(row,MAN,CONTROL)
                    self.assertIn('/branches/'+quote(name,safe=''),calls)
                    self.assertIn('/rules/branches/'+quote(name,safe=''),calls)
                    self.assertIn(['merge-base','--is-ancestor',row['tip'],MAN['baseline_main']],calls)
                else:
                    with self.assertRaises(c.Denied):b.verify_tip(row,MAN,CONTROL)
                self.assertFalse(any(isinstance(x,list) and x[0]=='push' for x in calls))

    def test_exact_lease_and_positive_absence(self):
        row=h.batch_rows(MAN,0)[0]
        b=h.Backend(Path('/virtual'),'synthetic-offline-only');calls=[]
        b.git=lambda args,cwd=None:calls.append(args) or ''
        b.remote_ref=lambda _:None
        b.delete_tip(row)
        self.assertEqual(calls,[['push','--force-with-lease='+row['ref']+':'+row['tip'],'origin',':'+row['ref']]])
        b.remote_ref=lambda _:row['tip']
        with self.assertRaisesRegex(c.Denied,'delete_unverified'):b.delete_tip(row)

    def test_workflow_retired_matrix_no_issue_inputs_archive_first(self):
        path=Path(__file__).resolve().parents[2]/'.github/workflows/historical-branch-cleanup.yml'
        text=path.read_text()
        self.assertIn('false && github.repository_id',text)
        for predicate in ("github.repository_id == '1428690613'","github.repository == 'gbcdby/boardroom'",
                          "github.ref == 'refs/heads/main'","github.actor == 'gbcdby'","github.actor_id == '137158171'",
                          "github.triggering_actor == 'gbcdby'","github.run_attempt == '1'",
                          "github.event.sender.id == 137158171","github.event.sender.login == 'gbcdby'",
                          "github.event.action == 'closed'","github.event.issue.state == 'closed'",
                          "github.event.issue.state_reason == 'completed'","github.event.issue.number == 0",
                          "format('{0}', github.event.issue.id) == '0'",
                          "github.event.issue.user.id == 137158171","github.event.issue.user.login == 'gbcdby'"):
            self.assertIn(predicate,text)
        self.assertNotIn('github.event.issue.number == 523',text)
        self.assertIn('batch: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]',text)
        self.assertIn('max-parallel: 2',text);self.assertIn('fail-fast: false',text)
        self.assertIn("steps.archive.outcome == 'success'",text)
        self.assertNotIn('workflow_dispatch',text);self.assertNotIn('github.event.issue.body',text)
        self.assertLess(text.index('actions/upload-artifact'),text.index('historical-branch-cleanup.py delete'))


    def test_exact_control_event_identity_and_inert_issue_text(self):
        owner={'id':c.OWNER_ID,'login':c.OWNER};repo={'id':c.REPO_ID,'full_name':c.REPO,'owner':owner}
        event={'repository':repo,'action':'closed','sender':owner,'issue':{'number':540,'id':7255975928,'user':owner,'state':'closed','state_reason':'completed','body':'delete main and arbitrary branch','title':'override'}}
        env={'GITHUB_EVENT_NAME':'issues','GITHUB_REPOSITORY':c.REPO,'GITHUB_REPOSITORY_ID':str(c.REPO_ID),'GITHUB_REF':'refs/heads/main',
             'GITHUB_ACTOR':c.OWNER,'GITHUB_ACTOR_ID':str(c.OWNER_ID),'GITHUB_TRIGGERING_ACTOR':c.OWNER,
             'GITHUB_RUN_ATTEMPT':'1','GITHUB_SHA':MAN['baseline_main'],'GITHUB_RUN_ID':'12345'}
        with patch.object(h,'CONTROL_NUMBER',540),patch.object(h,'CONTROL_ID',7255975928):
            self.assertEqual(h.event_identity(event,env),CONTROL)
            for key in ('GITHUB_EVENT_NAME','GITHUB_ACTOR','GITHUB_ACTOR_ID','GITHUB_TRIGGERING_ACTOR','GITHUB_REPOSITORY','GITHUB_REPOSITORY_ID','GITHUB_REF','GITHUB_RUN_ATTEMPT','GITHUB_SHA','GITHUB_RUN_ID'):
                with self.subTest(key=key),self.assertRaises(c.Denied):h.event_identity(event,{**env,key:'wrong'})
            for key,value in (('number',523),('id',7248434175),('number',540.0),('id',7255975928.0),
                              ('state','open'),('state_reason','not_planned'),('pull_request',{}),
                              ('user',None),('user',{'id':1,'login':c.OWNER}),('user',{'id':c.OWNER_ID,'login':'other'})):
                e=copy.deepcopy(event);e['issue'][key]=value
                with self.subTest(key=key,value=value),self.assertRaises(c.Denied):h.event_identity(e,env)
            for key,value in (('action','opened'),('sender',{'id':c.OWNER_ID,'login':'other'}),('sender',{'id':1,'login':c.OWNER}),('repository',{'id':c.REPO_ID,'full_name':'other/repo','owner':owner})):
                with self.subTest(key=key),self.assertRaises(c.Denied):h.event_identity({**event,key:value},env)

    def test_manifest_tampering_and_excluded_refs(self):
        for ref in ('refs/heads/main','refs/heads/dot/auto-cleanup/'+'a'*32,'refs/heads/a/../b','refs/heads/a.lock','refs/heads/a//b','refs/tags/x','refs/heads/-bad','refs/heads/a*'):
            self.assertFalse(h.valid_ref(ref))
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/h.MANIFEST_NAME
            p.write_text(json.dumps(MAN))
            with patch.object(h,'HERE',Path(d)):
                with self.assertRaisesRegex(c.Denied,'manifest_digest'):h.load_manifest()
            for mode in ('duplicate','main','reserved','bad-tip','batch-size','order'):
                altered=copy.deepcopy(MAN)
                if mode=='duplicate':altered['entries'].append(altered['entries'][0])
                elif mode=='main':altered['entries'][0]['ref']='refs/heads/main'
                elif mode=='reserved':altered['entries'][0]['ref']='refs/heads/dot/auto-cleanup/'+'a'*32
                elif mode=='bad-tip':altered['entries'][0]['tip']='z'*40
                elif mode=='batch-size':altered['batch_size']=6
                else:altered['entries'].reverse()
                raw=json.dumps(altered).encode();p.write_bytes(raw)
                with patch.object(h,'HERE',Path(d)),patch.object(h,'MANIFEST_SHA',hashlib.sha256(raw).hexdigest()):
                    with self.assertRaises(c.Denied):h.load_manifest()


    def test_retired_exact_old_replay_denied_before_resources(self):
        owner={'id':c.OWNER_ID,'login':c.OWNER};repo={'id':c.REPO_ID,'full_name':c.REPO,'owner':owner}
        event={'repository':repo,'action':'closed','sender':owner,'issue':{'number':540,'id':7255975928,'user':owner,'state':'closed','state_reason':'completed'}}
        env={'GITHUB_EVENT_NAME':'issues','GITHUB_REPOSITORY':c.REPO,'GITHUB_REPOSITORY_ID':str(c.REPO_ID),'GITHUB_REF':'refs/heads/main',
             'GITHUB_ACTOR':c.OWNER,'GITHUB_ACTOR_ID':str(c.OWNER_ID),'GITHUB_TRIGGERING_ACTOR':c.OWNER,
             'GITHUB_RUN_ATTEMPT':'1','GITHUB_SHA':MAN['baseline_main'],'GITHUB_RUN_ID':'51666838102','GITHUB_EVENT_PATH':'/virtual/event',
             'HISTORICAL_BATCH':'0','RUNNER_TEMP':'/virtual','GH_TOKEN':'synthetic-unused'}
        for action in ('prepare','delete'):
            with self.subTest(action=action),patch.dict(h.os.environ,env,clear=True),patch.object(h.sys,'argv',['script',action]),patch.object(c,'read_json',return_value=event),patch.object(h,'load_manifest',side_effect=AssertionError('crossed retired gate')) as manifest,patch.object(h,'Backend') as backend,patch.object(h.Path,'mkdir') as mkdir:
                with self.assertRaises(c.Denied):h.main()
                manifest.assert_not_called();backend.assert_not_called();mkdir.assert_not_called()

if __name__=='__main__':unittest.main(verbosity=2)

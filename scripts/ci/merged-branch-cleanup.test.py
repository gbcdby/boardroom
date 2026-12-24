"""Offline tests only: no GitHub, no real git deletion, no credentials."""
import copy
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('cleanup', Path(__file__).with_name('merged-branch-cleanup.py'))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

OWNER = {'id': m.OWNER_ID, 'login': m.OWNER}
REPO = {'id': m.REPO_ID, 'full_name': m.REPO, 'owner': OWNER}
PR = {'number': 541, 'id': 12345, 'state': 'closed', 'merged': True,
      'merged_at': '2026-12-24T12:00:00Z', 'merged_by': OWNER,
      'base': {'ref': 'main', 'repo': REPO},
      'head': {'ref': 'dot/auto-cleanup/' + 'a' * 32, 'repo': REPO, 'sha': '1' * 40},
      'merge_commit_sha': '2' * 40}
ISSUE = {'id': m.CONTROL_ID, 'number': m.CONTROL_NUMBER, 'state': 'closed', 'state_reason': 'completed'}
EVENT = {'repository': REPO, 'action': 'closed', 'sender': OWNER, 'issue': ISSUE}
ENV = {'GITHUB_EVENT_NAME': 'issues', 'GITHUB_REPOSITORY': m.REPO,
       'GITHUB_REPOSITORY_ID': str(m.REPO_ID), 'GITHUB_REF': 'refs/heads/main',
       'GITHUB_ACTOR': m.OWNER, 'GITHUB_ACTOR_ID': str(m.OWNER_ID),
       'GITHUB_TRIGGERING_ACTOR': m.OWNER, 'GITHUB_RUN_ATTEMPT': '1',
       'GITHUB_SHA': '3' * 40, 'GITHUB_RUN_ID': '123',
       'ARCHIVE_ID': '987', 'ARCHIVE_DIGEST': 'f' * 64}


class Fake:
    def __init__(self):
        self.pr = copy.deepcopy(PR)
        self.rows = [copy.deepcopy(PR)]
        self.other_prs = {}
        self.other_refs = {}
        self.opens = []
        self.open_base = []
        self.ref = PR['head']['sha']
        self.main = True
        self.calls = []
        self.break_bundle = False
        self.head_tree = "a" * 40
        self.restored_tree = self.head_tree
        self.break_restore = False
        self.drift_after_prepare = False
        self.drift_after_restore = False

    def init(self): self.calls.append('init')
    def recent_closed(self): self.calls.append('recent'); return self.rows
    def pull(self, number): self.calls.append(('pr', number)); return self.other_prs.get(number, self.pr)
    def open_heads(self, ref): self.calls.append(('open', ref)); return self.opens
    def open_bases(self, ref): self.calls.append(('base', ref)); return self.open_base
    def remote_ref(self, ref): self.calls.append(('ref', ref)); return self.other_refs.get(ref, self.ref)
    def verify_main(self, p):
        self.calls.append('main')
        m.require(self.main, 'main_not_ancestor')
    def make_bundle(self, p, path):
        self.calls.append('bundle')
        m.require(not self.break_bundle, 'archive_head')
        path.write_bytes(b'synthetic-bundle-not-real-evidence')
        proof=(self.head_tree,m.file_sha(path))
        if self.drift_after_prepare:path.write_bytes(b'changed-after-prepare-restore')
        return proof
    def verify_bundle(self, p, path, name):
        self.calls.append(('restore-bundle', name))
        m.require(not self.break_restore, 'archive_head')
        proof=(self.restored_tree,m.file_sha(path))
        if self.drift_after_restore:path.write_bytes(b'changed-after-delete-restore')
        return proof
    def delete_ref(self, p): self.calls.append(('delete', m.full_ref(p), p['head']))


def archive_env(a, **overrides):
    return {**ENV, 'ARCHIVE_SELECTION_SHA256': m.file_sha(a/'metadata.json'), **overrides}


class Tests(unittest.TestCase):
    def control(self): return m.event_identity(EVENT, ENV)
    def identity(self): return {**m.pull_identity(PR), **self.control()}

    def test_exact_owner_merge(self):
        p = self.identity()
        self.assertEqual(p['head'], PR['head']['sha'])
        self.assertEqual(p['trusted_main'], ENV['GITHUB_SHA'])

    def test_invalid_event_fields(self):
        for path, value in [
            (('action',), 'opened'), (('sender','id'), 1),
            (('sender','login'), 'other'), (('sender','id'), float(m.OWNER_ID)),
            (('repository','id'), 9), (('repository','id'), float(m.REPO_ID)),
            (('repository','owner','id'), 9), (('issue','number'), 0),
            (('issue','number'), float(m.CONTROL_NUMBER)), (('issue','number'), True),
            (('issue','id'), 1), (('issue','id'), float(m.CONTROL_ID)),
            (('issue','state'), 'open'), (('issue','state_reason'), 'not_planned'),
            (('issue','pull_request'), {})]:
            with self.subTest(path=path, value=value):
                e = copy.deepcopy(EVENT)
                obj = e
                for key in path[:-1]: obj = obj[key]
                obj[path[-1]] = value
                with self.assertRaises(m.Denied): m.event_identity(e, ENV)

    def test_issue_text_is_inert(self):
        e = copy.deepcopy(EVENT)
        e['issue'].update({'body': 'delete main or PR 999', 'title': 'override',
                           'labels': [{'name':'dot/auto-cleanup/'+'b'*32}]})
        e['pull_request'] = {'number':999}
        self.assertEqual(m.event_identity(e,ENV), self.control())

    def test_pull_identity_remains_strict(self):
        for path, value in [
            (('merged',), False), (('state',), 'open'), (('merged_by','id'), 9),
            (('merged_by','login'), 'other'), (('merged_by','id'), float(m.OWNER_ID)),
            (('id',), float(PR['id'])), (('number',), float(PR['number'])),
            (('head','repo','id'), 1), (('head','repo'), None),
            (('head','repo','id'), float(m.REPO_ID)), (('base','repo','id'), 1),
            (('base','ref'), 'dev'), (('head','ref'), 'dot/general'),
            (('head','ref'), 'dot/auto-cleanup/'+'A'*32),
            (('head','ref'), 'dot/auto-cleanup/'+'a'*32+'/extra'),
            (('head','ref'), 'dot/auto-cleanup/../../main'),
            (('head','sha'), 'z'*40), (('merge_commit_sha',), None)]:
            with self.subTest(path=path,value=value):
                p = copy.deepcopy(PR)
                obj=p
                for key in path[:-1]: obj=obj[key]
                obj[path[-1]]=value
                with self.assertRaises(m.Denied): m.pull_identity(p)

    def test_strict_json_rejects_duplicate_malformed_oversize(self):
        for payload in (b'{"id":1,"id":2}', b'{"outer":{"id":1,"id":2}}',
                        b'{"x":NaN}', b'{"x":Infinity}', b'\xef\xbb\xbf{}',
                        b'{"x":"\xff"}', b'{} junk', b'{', b'', b' '* (m.MAX_JSON+1)):
            with self.subTest(payload=payload[:32]), self.assertRaises(m.Denied):
                m.strict_json(payload)
        self.assertEqual(m.strict_json(json.dumps(EVENT).encode()), EVENT)

    def test_invalid_workflow_identity(self):
        for key in ('GITHUB_ACTOR','GITHUB_ACTOR_ID','GITHUB_TRIGGERING_ACTOR',
                    'GITHUB_RUN_ATTEMPT','GITHUB_REPOSITORY_ID','GITHUB_REF','GITHUB_SHA',
                    'GITHUB_REPOSITORY','GITHUB_EVENT_NAME','GITHUB_RUN_ID'):
            with self.subTest(key=key), self.assertRaises(m.Denied):
                m.event_identity(EVENT, {**ENV, key:'wrong'})

    def test_positive_archive_then_delete(self):
        p = self.identity()
        with tempfile.TemporaryDirectory() as d:
            a = Path(d)/'archive'
            f = Fake()
            m.prepare(self.control(),f,a)
            self.assertNotIn('delete', [x[0] for x in f.calls if isinstance(x,tuple)])
            m.delete(self.control(),f,a,archive_env(a))
            self.assertEqual(f.calls[-1], ('delete',m.full_ref(p),p['head']))
            self.assertEqual(f.calls.count('main'),3)
            self.assertEqual(f.calls.count(('base',p['ref'])),3)

    def test_no_delete_on_live_drift_or_unknown(self):
        p = self.identity()
        for field, value in [('opens',[{'number':2}]),('opens',None),
                             ('open_base',[{'number':3}]),('open_base',None),
                             ('ref','9'*40),('ref',None),('main',False),
                             ('pr',{**PR,'merged':False}),('pr',{**PR,'merge_commit_sha':'4'*40})]:
            with self.subTest(field=field, value=value), tempfile.TemporaryDirectory() as d:
                a = Path(d)/'archive'; f = Fake(); m.prepare(self.control(),f,a)
                setattr(f,field,value)
                with self.assertRaises(m.Denied): m.delete(self.control(),f,a,archive_env(a))
                self.assertNotIn('delete', [x[0] for x in f.calls if isinstance(x,tuple)])

    def test_no_delete_on_archive_uncertainty(self):
        p = self.identity()
        for key,value in [('ARCHIVE_ID',''),('ARCHIVE_ID','0'),('ARCHIVE_DIGEST',''),
                          ('ARCHIVE_DIGEST','x'*64),('ARCHIVE_SELECTION_SHA256',''),
                          ('ARCHIVE_SELECTION_SHA256','9'*64)]:
            with self.subTest(key=key), tempfile.TemporaryDirectory() as d:
                a=Path(d)/'archive'; f=Fake(); m.prepare(self.control(),f,a)
                with self.assertRaises(m.Denied): m.delete(self.control(),f,a,archive_env(a,**{key:value}))
                self.assertNotIn('delete', [x[0] for x in f.calls if isinstance(x,tuple)])
        with tempfile.TemporaryDirectory() as d:
            a=Path(d)/'archive'; f=Fake(); m.prepare(self.control(),f,a)
            (a/'head.bundle').write_bytes(b'changed')
            with self.assertRaises(m.Denied): m.delete(self.control(),f,a,archive_env(a))
            self.assertNotIn('delete', [x[0] for x in f.calls if isinstance(x,tuple)])

    def test_metadata_selection_pinned_before_upload(self):
        with tempfile.TemporaryDirectory() as d:
            a=Path(d)/'archive'; f=Fake(); m.prepare(self.control(),f,a)
            env=archive_env(a)
            metadata=a/'metadata.json'
            value=json.loads(metadata.read_text()); value['number']=999
            metadata.write_text(json.dumps(value))
            calls=len(f.calls)
            with self.assertRaises(m.Denied): m.delete(self.control(),f,a,env)
            self.assertEqual(len(f.calls),calls)  # reject before reading a substituted PR

    def test_metadata_rejects_duplicate_and_float_identity(self):
        p = self.identity()
        for mode in ('duplicate','float'):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as d:
                a=Path(d)/'archive'; f=Fake(); m.prepare(self.control(),f,a)
                metadata = a/'metadata.json'
                if mode == 'duplicate':
                    metadata.write_text(metadata.read_text().replace('\"owner_id\":', '\"owner_id\":9,\"owner_id\":'))
                else:
                    value = json.loads(metadata.read_text()); value['owner_id'] = float(m.OWNER_ID)
                    metadata.write_text(json.dumps(value))
                with self.assertRaises(m.Denied): m.delete(self.control(),f,a,archive_env(a))
                self.assertNotIn('delete', [x[0] for x in f.calls if isinstance(x,tuple)])

    def test_failed_bundle_never_eligible(self):
        p=self.identity()
        with tempfile.TemporaryDirectory() as d:
            a=Path(d)/'archive'; f=Fake(); f.break_bundle=True
            with self.assertRaises(m.Denied): m.prepare(self.control(),f,a)
            self.assertFalse((a/'metadata.json').exists())

    def test_exact_open_head_and_base_api_queries(self):
        p=self.identity(); b=m.Backend(Path('/virtual'), 'synthetic-not-a-token')
        queries=[]
        b.api=lambda suffix, **kwargs: queries.append((suffix,kwargs)) or []
        self.assertEqual(b.open_heads(p['ref']), [])
        self.assertEqual(b.open_bases(p['ref']), [])
        self.assertEqual(b.recent_closed(), [])
        self.assertEqual(queries, [
            ('/pulls?state=open&head=gbcdby%3Adot%2Fauto-cleanup%2F'+ 'a'*32 +'&per_page=1', {}),
            ('/pulls?state=open&base=dot%2Fauto-cleanup%2F'+ 'a'*32 +'&per_page=1', {}),
            ('/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=20',
             {'bounded_page': True})])

    def test_selection_empty_and_positive_absence(self):
        for mode in ('empty','absent','unmerged','ordinary','fork','other_merger'):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as d:
                f=Fake(); a=Path(d)/'archive'
                if mode=='empty': f.rows=[]
                elif mode=='absent': f.ref=None
                elif mode=='unmerged': f.rows[0]['merged_at']=None
                elif mode=='ordinary': f.rows[0]['head']['ref']='dot/old'
                elif mode=='fork': f.rows[0]['head']['repo']={'id':1}
                else: f.pr['merged_by']={'id':8,'login':'other'}
                self.assertIs(m.prepare(self.control(),f,a),False)
                self.assertFalse(a.exists())
                self.assertNotIn('bundle',f.calls)

    def test_selection_first_exact_one_and_absent_older(self):
        older=copy.deepcopy(PR)
        older.update({'number':540,'id':11111})
        older['head'].update({'ref':'dot/auto-cleanup/'+'b'*32,'sha':'d'*40})
        for absent in (False,True):
            with self.subTest(absent=absent):
                f=Fake(); f.rows=[copy.deepcopy(PR),older]
                f.other_prs[540]=older
                f.other_refs['refs/heads/'+older['head']['ref']]=None if absent else 'd'*40
                p=m.select_one(self.control(),f)
                self.assertEqual(p['number'],541 if absent else 540)
                if not absent:
                    self.assertNotIn(('pr',541),f.calls)

    def test_selection_rejects_uncertain_list_moved_or_stacked(self):
        for mode in ('oversize','duplicate','float','moved','stack','head','ambiguous','changed'):
            with self.subTest(mode=mode):
                f=Fake()
                if mode=='oversize': f.rows=[PR]*(m.RECENT_LIMIT+1)
                elif mode=='duplicate': f.rows=[PR,PR]
                elif mode=='float': f.rows[0]['id']=float(PR['id'])
                elif mode=='moved': f.ref='9'*40
                elif mode=='stack': f.open_base=[{'number':2}]
                elif mode=='head': f.opens=[{'number':2}]
                elif mode=='ambiguous': f.rows=None
                else: f.pr['head']['sha']='9'*40
                with self.assertRaises(m.Denied): m.select_one(self.control(),f)
                self.assertNotIn('bundle',f.calls)

    def test_exact_push_arguments_and_postcheck(self):
        p=self.identity()
        b=m.Backend(Path('/virtual'), 'synthetic-not-a-token')
        calls=[]
        b.git=lambda args,cwd=None: calls.append(args) or ''
        b.remote_ref=lambda ref: None
        b.delete_ref(p)
        ref=m.full_ref(p)
        self.assertEqual(calls,[['push','--force-with-lease='+ref+':'+p['head'],'origin',':'+ref]])
        b.remote_ref=lambda ref:'9'*40
        with self.assertRaises(m.Denied): b.delete_ref(p)



    def long_ref(self, fake, suffix):
        fake.pr['head']['ref']='dot/auto-cleanup/'+suffix
        fake.rows=[copy.deepcopy(fake.pr)]

    def test_long_prefix_requires_bundle_tree_both_phases(self):
        for length in (33,36,40):
            with self.subTest(length=length), tempfile.TemporaryDirectory() as d:
                a=Path(d)/'archive'; f=Fake(); self.long_ref(f,'a'*length)
                self.assertIs(m.prepare(self.control(),f,a),True)
                metadata=json.loads((a/'metadata.json').read_text())
                self.assertEqual(metadata['contract'],'BoardroomOwnedMergedBranchArchive/r2')
                self.assertEqual(metadata['head_tree'],'a'*40)
                self.assertNotIn('delete',[x[0] for x in f.calls if isinstance(x,tuple)])
                m.delete(self.control(),f,a,archive_env(a))
                self.assertIn(('restore-bundle','delete-restore.git'),f.calls)
                self.assertEqual(f.calls[-1],('delete','refs/heads/'+f.pr['head']['ref'],f.ref))

    def test_legacy_exact32_metadata_and_delete_unchanged(self):
        with tempfile.TemporaryDirectory() as d:
            a=Path(d)/'archive';f=Fake();f.head_tree='b'*40
            self.assertIs(m.prepare(self.control(),f,a),True)
            self.assertEqual(json.loads((a/'metadata.json').read_text())['contract'],'BoardroomOwnedMergedBranchArchive/r1')
            self.assertNotIn('head_tree',json.loads((a/'metadata.json').read_text()))
            m.delete(self.control(),f,a,archive_env(a))
            self.assertFalse(any(isinstance(x,tuple) and x[0]=='restore-bundle' for x in f.calls))

    def test_well_formed_but_wrong_long_prefix_never_eligible(self):
        for observed in ('b'*40,'a'*32+'b'*8,'a'*39,'A'*40,True,None):
            with self.subTest(observed=observed),tempfile.TemporaryDirectory() as d:
                a=Path(d)/'archive';f=Fake();self.long_ref(f,'a'*33);f.head_tree=observed
                with self.assertRaises(m.Denied):m.prepare(self.control(),f,a)
                self.assertFalse((a/'metadata.json').exists())
                self.assertNotIn('delete',[x[0] for x in f.calls if isinstance(x,tuple)])

    def test_wrong_length_nonhex_never_candidate(self):
        for suffix in ('a'*31,'a'*41,'a'*32+'Z','A'*33,'a'*33+'/extra'):
            with self.subTest(suffix=suffix),tempfile.TemporaryDirectory() as d:
                a=Path(d)/'archive';f=Fake();self.long_ref(f,suffix)
                self.assertIs(m.prepare(self.control(),f,a),False)
                self.assertFalse(a.exists())
                self.assertNotIn('bundle',f.calls)

    def test_long_delete_requires_independent_exact_restored_tree(self):
        for mode in ('wrong-prefix','same-prefix-different-tree','missing','restore-failure','changed-bundle','post-restore-drift','missing-archive-receipt','moved-live-head'):
            with self.subTest(mode=mode),tempfile.TemporaryDirectory() as d:
                a=Path(d)/'archive';f=Fake();self.long_ref(f,'a'*33)
                self.assertIs(m.prepare(self.control(),f,a),True)
                env=archive_env(a)
                if mode=='wrong-prefix':f.restored_tree='b'*40
                elif mode=='same-prefix-different-tree':f.restored_tree='a'*33+'b'*7
                elif mode=='missing':f.restored_tree=None
                elif mode=='restore-failure':f.break_restore=True
                elif mode=='changed-bundle':(a/'head.bundle').write_bytes(b'changed')
                elif mode=='post-restore-drift':f.drift_after_restore=True
                elif mode=='missing-archive-receipt':env['ARCHIVE_ID']=''
                else:f.ref='9'*40
                with self.assertRaises(m.Denied):m.delete(self.control(),f,a,env)
                self.assertNotIn('delete',[x[0] for x in f.calls if isinstance(x,tuple)])


    def test_long_bundle_bytes_must_be_same_as_verified(self):
        with tempfile.TemporaryDirectory() as d:
            a=Path(d)/'archive';f=Fake();self.long_ref(f,'a'*33)
            f.drift_after_prepare=True
            with self.assertRaisesRegex(m.Denied,'archive_changed_after_restore'):
                m.prepare(self.control(),f,a)
            self.assertFalse((a/'metadata.json').exists())

    def test_long_verified_bundle_real_offline_tree(self):
        # Real local object/archive only; no external repo, connection, or deletion.
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);src=root/'src';src.mkdir()
            b=m.Backend(root,'synthetic-offline-only')
            def git(*args):
                return b.git(list(args),src)
            git('init','--quiet');(src/'fixture.txt').write_text('synthetic tree fixture\n')
            git('add','fixture.txt');git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--quiet','-m','fixture')
            head=git('rev-parse','HEAD');tree=git('rev-parse','HEAD^{tree}')
            git('update-ref','refs/heads/archive',head)
            bundle=root/'head.bundle';git('bundle','create',str(bundle),'refs/heads/archive')
            p={'ref':'dot/auto-cleanup/'+tree[:33],'head':head}
            self.assertEqual(b.verify_bundle(p,bundle,'restore.git'),(tree,m.file_sha(bundle)))
            self.assertEqual(b.verify_bundle(p,bundle,'delete-restore.git'),(tree,m.file_sha(bundle)))
            wrong=('0' if tree[0]!='0' else '1')+tree[1:33]
            wrong_tree=root/'wrong-tree';wrong_tree.mkdir()
            with self.assertRaisesRegex(m.Denied,'archive_tree_prefix'):
                m.Backend(wrong_tree,'synthetic-offline-only').verify_bundle({**p,'ref':'dot/auto-cleanup/'+wrong},bundle,'restore.git')
            wrong_head=root/'wrong-head';wrong_head.mkdir()
            with self.assertRaisesRegex(m.Denied,'archive_head'):
                m.Backend(wrong_head,'synthetic-offline-only').verify_bundle({**p,'head':'0'*40},bundle,'restore.git')


if __name__ == '__main__':
    unittest.main(verbosity=2)

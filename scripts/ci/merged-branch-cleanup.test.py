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
EVENT = {'number': PR['number'], 'repository': REPO, 'action': 'closed', 'sender': OWNER, 'pull_request': PR}
ENV = {'GITHUB_EVENT_NAME': 'pull_request_target', 'GITHUB_REPOSITORY': m.REPO,
       'GITHUB_REPOSITORY_ID': str(m.REPO_ID), 'GITHUB_REF': 'refs/heads/main',
       'GITHUB_ACTOR': m.OWNER, 'GITHUB_ACTOR_ID': str(m.OWNER_ID),
       'GITHUB_TRIGGERING_ACTOR': m.OWNER, 'GITHUB_RUN_ATTEMPT': '1',
       'GITHUB_SHA': '3' * 40, 'GITHUB_RUN_ID': '123',
       'ARCHIVE_ID': '987', 'ARCHIVE_DIGEST': 'f' * 64}


class Fake:
    def __init__(self):
        self.pr = copy.deepcopy(PR)
        self.opens = []
        self.open_base = []
        self.ref = PR['head']['sha']
        self.main = True
        self.calls = []
        self.break_bundle = False

    def init(self): self.calls.append('init')
    def pull(self, number): self.calls.append(('pr', number)); return self.pr
    def open_heads(self, ref): self.calls.append(('open', ref)); return self.opens
    def open_bases(self, ref): self.calls.append(('base', ref)); return self.open_base
    def remote_ref(self, ref): self.calls.append(('ref', ref)); return self.ref
    def verify_main(self, p):
        self.calls.append('main')
        m.require(self.main, 'main_not_ancestor')
    def make_bundle(self, p, path):
        self.calls.append('bundle')
        m.require(not self.break_bundle, 'archive_head')
        path.write_bytes(b'synthetic-bundle-not-real-evidence')
    def delete_ref(self, p): self.calls.append(('delete', m.full_ref(p), p['head']))


class Tests(unittest.TestCase):
    def identity(self): return m.event_identity(EVENT, ENV)

    def test_exact_owner_merge(self):
        p = self.identity()
        self.assertEqual(p['head'], PR['head']['sha'])
        self.assertEqual(p['trusted_main'], ENV['GITHUB_SHA'])

    def test_invalid_event_fields(self):
        for path, value in [
            (('action',), 'opened'), (('sender','id'), 1),
            (('sender','login'), 'other'), (('sender','id'), float(m.OWNER_ID)),
            (('repository','id'), 9), (('repository','id'), float(m.REPO_ID)),
            (('repository','owner','id'), 9), (('number',), 0), (('number',), float(PR['number'])), (('number',), True),
            (('pull_request','merged'), False), (('pull_request','state'), 'open'),
            (('pull_request','merged_by','id'), 9), (('pull_request','merged_by','login'), 'other'),
            (('pull_request','head','repo','id'), 1), (('pull_request','head','repo'), None),
            (('pull_request','merged_by','id'), float(m.OWNER_ID)),
            (('pull_request','id'), float(PR['id'])), (('pull_request','number'), float(PR['number'])),
            (('pull_request','head','repo','id'), float(m.REPO_ID)),
            (('pull_request','base','repo','id'), 1), (('pull_request','base','ref'), 'dev'),
            (('pull_request','head','ref'), 'dot/general'),
            (('pull_request','head','ref'), 'dot/auto-cleanup/' + 'A'*32),
            (('pull_request','head','ref'), 'dot/auto-cleanup/' + 'a'*32 + '/extra'),
            (('pull_request','head','ref'), 'dot/auto-cleanup/../../main'),
            (('pull_request','head','sha'), 'z'*40), (('pull_request','merge_commit_sha'), None)]:
            with self.subTest(path=path, value=value):
                e = copy.deepcopy(EVENT)
                obj = e
                for key in path[:-1]: obj = obj[key]
                obj[path[-1]] = value
                with self.assertRaises(m.Denied): m.event_identity(e, ENV)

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
            m.prepare(p,f,a)
            self.assertNotIn('delete', [x[0] for x in f.calls if isinstance(x,tuple)])
            m.delete(p,f,a,ENV)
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
                a = Path(d)/'archive'; f = Fake(); m.prepare(p,f,a)
                setattr(f,field,value)
                with self.assertRaises(m.Denied): m.delete(p,f,a,ENV)
                self.assertNotIn('delete', [x[0] for x in f.calls if isinstance(x,tuple)])

    def test_no_delete_on_archive_uncertainty(self):
        p = self.identity()
        for key,value in [('ARCHIVE_ID',''),('ARCHIVE_ID','0'),('ARCHIVE_DIGEST',''),
                          ('ARCHIVE_DIGEST','x'*64)]:
            with self.subTest(key=key), tempfile.TemporaryDirectory() as d:
                a=Path(d)/'archive'; f=Fake(); m.prepare(p,f,a)
                with self.assertRaises(m.Denied): m.delete(p,f,a,{**ENV,key:value})
                self.assertNotIn('delete', [x[0] for x in f.calls if isinstance(x,tuple)])
        with tempfile.TemporaryDirectory() as d:
            a=Path(d)/'archive'; f=Fake(); m.prepare(p,f,a)
            (a/'head.bundle').write_bytes(b'changed')
            with self.assertRaises(m.Denied): m.delete(p,f,a,ENV)
            self.assertNotIn('delete', [x[0] for x in f.calls if isinstance(x,tuple)])

    def test_metadata_rejects_duplicate_and_float_identity(self):
        p = self.identity()
        for mode in ('duplicate','float'):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as d:
                a=Path(d)/'archive'; f=Fake(); m.prepare(p,f,a)
                metadata = a/'metadata.json'
                if mode == 'duplicate':
                    metadata.write_text(metadata.read_text().replace('\"owner_id\":', '\"owner_id\":9,\"owner_id\":'))
                else:
                    value = json.loads(metadata.read_text()); value['owner_id'] = float(m.OWNER_ID)
                    metadata.write_text(json.dumps(value))
                with self.assertRaises(m.Denied): m.delete(p,f,a,ENV)
                self.assertNotIn('delete', [x[0] for x in f.calls if isinstance(x,tuple)])

    def test_failed_bundle_never_eligible(self):
        p=self.identity()
        with tempfile.TemporaryDirectory() as d:
            a=Path(d)/'archive'; f=Fake(); f.break_bundle=True
            with self.assertRaises(m.Denied): m.prepare(p,f,a)
            self.assertFalse((a/'metadata.json').exists())

    def test_exact_open_head_and_base_api_queries(self):
        p=self.identity(); b=m.Backend(Path('/virtual'), 'synthetic-not-a-token')
        queries=[]
        b.api=lambda suffix: queries.append(suffix) or []
        self.assertEqual(b.open_heads(p['ref']), [])
        self.assertEqual(b.open_bases(p['ref']), [])
        self.assertEqual(queries, [
            '/pulls?state=open&head=gbcdby%3Adot%2Fauto-cleanup%2F'+ 'a'*32 +'&per_page=1',
            '/pulls?state=open&base=dot%2Fauto-cleanup%2F'+ 'a'*32 +'&per_page=1'])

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


if __name__ == '__main__':
    unittest.main(verbosity=2)

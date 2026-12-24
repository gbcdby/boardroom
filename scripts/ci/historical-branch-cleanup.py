"""Retired owner-only exact historical direct-ancestor manifest cleanup.

No issue body/ref/PR input. The separate #523 reserved branch route is unchanged.
Each fixed matrix batch archives a complete union bundle before per-tip deletion.
"""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import sys
import urllib.parse

HERE=Path(__file__).resolve().parent
COMMON_PIN='3006df9f4921cd93605e3796513e63037b4f04b15768789799cb7d5a27a5cdde'
common=HERE/'merged-branch-cleanup.py'
if common.is_symlink() or not common.is_file() or hashlib.sha256(common.read_bytes()).hexdigest()!=COMMON_PIN:
    raise RuntimeError('historical_common_source_changed')
spec=importlib.util.spec_from_file_location('reserved_cleanup',common)
c=importlib.util.module_from_spec(spec);spec.loader.exec_module(c)
need=c.require
CONTROL_NUMBER=None  # retired v1: #540 / 7255975928 already triggered once
CONTROL_ID=None
MANIFEST_NAME='historical-branch-cleanup-manifest-v1.json'
MANIFEST_SHA='dcee036ce742f17c19c37d3d005c30abfada6ad8c48552b05257263014bd9ec3'
MAX_ENTRIES=50
BATCH=5
BATCHES=10
REF=re.compile(r'refs/heads/[A-Za-z0-9][A-Za-z0-9._/-]{0,180}')


def exact(a,b):
    return json.dumps(a,sort_keys=True,separators=(',',':'))==json.dumps(b,sort_keys=True,separators=(',',':'))


def valid_ref(ref):
    return (type(ref) is str and REF.fullmatch(ref) and ref!='refs/heads/main' and
            not ref.startswith('refs/heads/dot/auto-cleanup/') and '..' not in ref and
            all(part and not part.startswith('.') and not part.endswith(('.lock','.'))
                for part in ref.split('/')))


def load_manifest():
    p=HERE/MANIFEST_NAME
    need(p.is_file() and not p.is_symlink() and 0<p.stat().st_size<=c.MAX_JSON,'manifest_file')
    with p.open('rb') as f:raw=f.read(c.MAX_JSON+1)
    need(0<len(raw)<=c.MAX_JSON and hashlib.sha256(raw).hexdigest()==MANIFEST_SHA,'manifest_digest')
    m=c.strict_json(raw)
    need(type(m) is dict and set(m)=={'contract','repository','repository_id','owner_id','baseline_main','audit_sha256','batch_size','entries'},'manifest_shape')
    need(m['contract']=='BoardroomHistoricalDirectAncestorManifest/r1' and m['repository']==c.REPO and
         type(m['repository_id']) is int and m['repository_id']==c.REPO_ID and
         type(m['owner_id']) is int and m['owner_id']==c.OWNER_ID and c.sha(m['baseline_main']) and
         type(m['audit_sha256']) is str and c.DIGEST.fullmatch(m['audit_sha256']) and
         type(m['batch_size']) is int and m['batch_size']==BATCH,'manifest_identity')
    rows=m['entries'];need(type(rows) is list and len(rows)<=MAX_ENTRIES,'manifest_count')
    need(all(type(r) is dict and set(r)=={'ref','tip'} and valid_ref(r['ref']) and c.sha(r['tip']) for r in rows),'manifest_ref')
    refs=[r['ref'] for r in rows]
    need(refs==sorted(set(refs)),'manifest_ref_order')
    # The v1 approved source data is bound independently to the original TSV.
    tsv=''.join(r['tip']+'\t'+r['ref']+'\n' for r in rows).encode()
    need(hashlib.sha256(tsv).hexdigest()==m['audit_sha256'],'manifest_audit_projection')
    return m


def batch_rows(m,batch):
    need(type(batch) is int and 0<=batch<BATCHES,'batch_identity')
    rows=m['entries']
    return [{**r,'archive_ref':f'refs/heads/archive/{i:02d}','ordinal':i}
            for i,r in enumerate(rows) if batch*BATCH<=i<(batch+1)*BATCH]


def event_identity(e,env):
    need(c.positive_int(CONTROL_NUMBER) and c.positive_int(CONTROL_ID) and
         CONTROL_NUMBER!=c.CONTROL_NUMBER and CONTROL_ID!=c.CONTROL_ID,'historical_control_retired')
    expected={'GITHUB_EVENT_NAME':'issues','GITHUB_REPOSITORY':c.REPO,
      'GITHUB_REPOSITORY_ID':str(c.REPO_ID),'GITHUB_REF':'refs/heads/main',
      'GITHUB_ACTOR':c.OWNER,'GITHUB_ACTOR_ID':str(c.OWNER_ID),
      'GITHUB_TRIGGERING_ACTOR':c.OWNER,'GITHUB_RUN_ATTEMPT':'1'}
    need(all(env.get(k)==v for k,v in expected.items()) and c.sha(env.get('GITHUB_SHA')) and
         type(env.get('GITHUB_RUN_ID')) is str and re.fullmatch(r'[1-9][0-9]*',env['GITHUB_RUN_ID']),'workflow_identity')
    need(type(e) is dict and e.get('action')=='closed' and c.repo(e.get('repository')) and c.owner(e.get('sender')),'event_identity')
    issue=e.get('issue')
    need(type(issue) is dict and type(issue.get('number')) is int and issue['number']==CONTROL_NUMBER and
         type(issue.get('id')) is int and issue['id']==CONTROL_ID and issue.get('state')=='closed' and
         issue.get('state_reason')=='completed' and c.owner(issue.get('user')) and 'pull_request' not in issue,'control_issue')
    return {'control_issue':CONTROL_NUMBER,'control_issue_id':CONTROL_ID,'trusted_main':env['GITHUB_SHA'],'run_id':env['GITHUB_RUN_ID']}


class Backend(c.Backend):
    def verify_main(self,control,m):
        repo=self.api('')
        need(c.repo(repo) and repo.get('default_branch')=='main','default_branch_changed')
        self.git(['fetch','--no-tags','--no-recurse-submodules','origin','+refs/heads/main:refs/heads/trusted-main'])
        need(self.git(['rev-parse','--is-shallow-repository'])=='false','main_not_complete')
        self.git(['merge-base','--is-ancestor',m['baseline_main'],control['trusted_main']])
        self.git(['merge-base','--is-ancestor',control['trusted_main'],'refs/heads/trusted-main'])

    def verify_tip(self,row,m,control):
        ref,tip=row['ref'],row['tip'];name=ref.removeprefix('refs/heads/')
        need(valid_ref(ref) and c.sha(tip),'manifest_ref')
        self.git(['check-ref-format',ref])
        need(self.remote_ref(ref)==tip,'tip_moved')
        branch=self.api('/branches/'+urllib.parse.quote(name,safe=''))
        need(type(branch) is dict and branch.get('name')==name and branch.get('protected') is False and
             type(branch.get('commit')) is dict and branch['commit'].get('sha')==tip,'branch_protection_or_drift')
        rules=self.api('/rules/branches/'+urllib.parse.quote(name,safe=''))
        need(type(rules) is list and not rules,'active_branch_rules')
        need(self.open_heads(name)==[] and self.open_bases(name)==[],'open_pull_reference')
        # Git full local main ancestry, not API ahead count or historical label.
        need(self.git(['rev-parse',tip+'^{commit}'])==tip,'manifest_tip_not_commit')
        self.git(['merge-base','--is-ancestor',tip,m['baseline_main']])
        self.git(['merge-base','--is-ancestor',tip,'refs/heads/trusted-main'])
        need(self.remote_ref(ref)==tip,'tip_moved')

    def make_bundle(self,rows,bundle):
        self.git(['fetch','--no-tags','--no-recurse-submodules','origin',
                  *[r['ref']+':'+r['archive_ref'] for r in rows]])
        for r in rows:
            need(self.git(['rev-parse',r['archive_ref']])==r['tip'],'fetched_tip_changed')
        self.git(['bundle','create',str(bundle),*[r['archive_ref'] for r in rows]])
        return self.restore_bundle(rows,bundle,'restore.git')

    def restore_bundle(self,rows,bundle,name):
        need(name in ('restore.git','delete-restore.git') and 0<len(rows)<=BATCH,'restore_scope')
        need(bundle.is_file() and not bundle.is_symlink() and 0<bundle.stat().st_size<=c.MAX_BUNDLE,'bundle_size')
        before=c.file_sha(bundle);dst=self.root/name
        need(not dst.exists() and not dst.is_symlink(),'restore_not_empty')
        self.git(['init','--bare',str(dst)],self.root)
        self.git(['bundle','verify',str(bundle)],dst)
        observed=self.git(['bundle','list-heads',str(bundle)],dst).splitlines()
        need(sorted(observed)==sorted(r['tip']+' '+r['archive_ref'] for r in rows),'bundle_roster')
        self.git(['fetch','--no-tags',str(bundle),*[r['archive_ref']+':'+r['archive_ref'] for r in rows]],dst)
        for r in rows:need(self.git(['rev-parse',r['archive_ref']],dst)==r['tip'],'restore_tip')
        self.git(['fsck','--full','--strict','--no-reflogs'],dst)
        trees={r['archive_ref']:self.git(['rev-parse',r['archive_ref']+'^{tree}'],dst) for r in rows}
        need(all(c.sha(x) for x in trees.values()) and c.file_sha(bundle)==before,'restore_bytes_tree')
        return trees,before

    def delete_tip(self,row):
        # Git server protection remains in effect; no admin/PAT/bypass token.
        self.git(['push','--force-with-lease='+row['ref']+':'+row['tip'],'origin',':'+row['ref']])
        need(self.remote_ref(row['ref']) is None,'delete_unverified')


def partition(control,m,batch,b):
    b.verify_main(control,m)
    present=[];absent=[]
    for row in batch_rows(m,batch):
        live=b.remote_ref(row['ref'])
        if live is None:
            absent.append(row)
        else:
            need(live==row['tip'],'tip_moved')
            b.verify_tip(row,m,control)
            present.append(row)
    return present,absent


def metadata(control,batch,rows,absent,bundle,trees):
    need(bundle.is_file() and not bundle.is_symlink() and 0<bundle.stat().st_size<=c.MAX_BUNDLE,'bundle_size')
    need(type(trees) is dict and set(trees)=={r['archive_ref'] for r in rows} and
         all(c.sha(t) for t in trees.values()),'archive_tree_roster')
    return {'contract':'BoardroomHistoricalDirectAncestorArchive/r1','repository':c.REPO,
            'repository_id':c.REPO_ID,'owner_id':c.OWNER_ID,'manifest_sha256':MANIFEST_SHA,
            'batch':batch,**control,'selected':[{**r,'head_tree':trees[r['archive_ref']]} for r in rows],
            'absent':absent,'bundle_sha256':c.file_sha(bundle),'bundle_bytes':bundle.stat().st_size,'retention_days':90}


def prepare(control,m,batch,b,archive):
    b.init();rows,absent=partition(control,m,batch,b)
    if not rows:return False
    archive.mkdir(mode=0o700);bundle=archive/'head.bundle'
    trees,digest=b.make_bundle(rows,bundle)
    expected=metadata(control,batch,rows,absent,bundle,trees)
    need(expected['bundle_sha256']==digest,'archive_changed_after_restore')
    current,missing=partition(control,m,batch,b)
    need(exact(current,rows) and exact(missing,absent),'batch_changed_after_restore')
    (archive/'metadata.json').write_text(json.dumps(expected,sort_keys=True,indent=2)+'\n')
    return True


def delete(control,m,batch,b,archive,env):
    c.archive_receipt(env)
    selection=env.get('ARCHIVE_SELECTION_SHA256','')
    need(type(selection) is str and c.DIGEST.fullmatch(selection),'archive_selection_receipt')
    with (archive/'metadata.json').open('rb') as f:raw=f.read(c.MAX_JSON+1)
    need(0<len(raw)<=c.MAX_JSON and hashlib.sha256(raw).hexdigest()==selection,'archive_selection_changed')
    saved=c.strict_json(raw);need(type(saved) is dict and type(saved.get('selected')) is list,'archive_selection')
    # Re-derive the complete batch from pinned manifest and current exact
    # live refs, never trust selected rows or names as a deletion input.
    rows,absent=partition(control,m,batch,b)
    need(bool(rows),'archive_selection')
    trees={}
    for r in saved['selected']:
        need(type(r) is dict and type(r.get('archive_ref')) is str and r['archive_ref'] not in trees,'archive_selection')
        trees[r['archive_ref']]=r.get('head_tree')
    bundle=archive/'head.bundle'
    expected=metadata(control,batch,rows,absent,bundle,trees)
    need(exact(saved,expected),'archive_changed')
    observed,digest=b.restore_bundle(rows,bundle,'delete-restore.git')
    need(exact(observed,trees) and digest==expected['bundle_sha256'] and
         exact(metadata(control,batch,rows,absent,bundle,observed),expected),'archive_restore_changed')
    current,missing=partition(control,m,batch,b)
    need(exact(current,rows) and exact(missing,absent),'batch_changed_after_restore')
    count=0
    for row in rows:
        b.verify_main(control,m);b.verify_tip(row,m,control)
        b.delete_tip(row)
        count+=1
        print(f"HISTORICAL_BRANCH_DELETE_VERIFIED ordinal={row['ordinal']} tip={row['tip']}",flush=True)
    return count


def main():
    need(len(sys.argv)==2 and sys.argv[1] in ('prepare','delete'),'command')
    env=os.environ
    control=event_identity(c.read_json(Path(env['GITHUB_EVENT_PATH'])),env)
    batch=env.get('HISTORICAL_BATCH','')
    need(type(batch) is str and re.fullmatch(r'[0-9]',batch),'batch_identity')
    batch=int(batch);m=load_manifest()
    root=Path(env['RUNNER_TEMP'])/'boardroom-historical-cleanup'
    if sys.argv[1]=='prepare':root.mkdir(mode=0o700)
    archive=root/'archive';b=Backend(root,env.get('GH_TOKEN',''))
    if sys.argv[1]=='prepare':
        eligible=prepare(control,m,batch,b,archive)
        with Path(env['GITHUB_OUTPUT']).open('a',encoding='utf-8') as f:
            f.write('eligible='+('true' if eligible else 'false')+'\n')
            if eligible:f.write('selection_sha256='+c.file_sha(archive/'metadata.json')+'\n')
        print('HISTORICAL_BATCH_ARCHIVE_VERIFIED' if eligible else 'HISTORICAL_BATCH_NONE_PRESENT')
    else:
        count=delete(control,m,batch,b,archive,env)
        print(f'HISTORICAL_BATCH_DELETE_COMPLETE count={count}')


if __name__=='__main__':
    try:main()
    except c.Denied as e:
        print('HISTORICAL_BRANCH_CLEANUP_DENIED '+str(e),file=sys.stderr);sys.exit(1)
    except Exception:
        print('HISTORICAL_BRANCH_CLEANUP_UNCERTAIN',file=sys.stderr);sys.exit(1)

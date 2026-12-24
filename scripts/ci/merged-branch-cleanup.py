"""Owner-only merged branch cleanup. No PR code is checked out or executed."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import urllib.parse
import urllib.request

REPO = 'gbcdby/boardroom'
REPO_ID = 1428690613
OWNER = 'gbcdby'
OWNER_ID = 137158171
REMOTE = 'https://github.com/gbcdby/boardroom.git'
API = 'https://api.github.com/repos/gbcdby/boardroom'
SHA = re.compile(r'[0-9a-f]{40}')
DIGEST = re.compile(r'[0-9a-f]{64}')
BRANCH = re.compile(r'dot/auto-cleanup/[0-9a-f]{32,40}')
MAX_BUNDLE = 100 * 1024 * 1024
MAX_JSON = 2 * 1024 * 1024
CONTROL_NUMBER = 523
CONTROL_ID = 7248434175
RECENT_LIMIT = 20


class Denied(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Denied(reason)


def strict_json(raw):
    require(type(raw) is bytes and 0 < len(raw) <= MAX_JSON, 'json_size')

    def object_pairs(pairs):
        obj = {}
        for key, value in pairs:
            require(key not in obj, 'json_duplicate_key')
            obj[key] = value
        return obj

    def invalid_constant(_):
        raise Denied('json_constant')

    try:
        return json.loads(raw.decode('utf-8', errors='strict'),
                          object_pairs_hook=object_pairs, parse_constant=invalid_constant)
    except (UnicodeError, ValueError, RecursionError):
        raise Denied('json_malformed') from None


def read_json(path):
    with path.open('rb') as f:
        return strict_json(f.read(MAX_JSON + 1))


def owner(x):
    return (type(x) is dict and type(x.get('id')) is int and
            x['id'] == OWNER_ID and x.get('login') == OWNER)


def repo(x):
    return (type(x) is dict and type(x.get('id')) is int and x['id'] == REPO_ID and
            x.get('full_name') == REPO and owner(x.get('owner')))


def positive_int(x):
    return type(x) is int and x > 0


def sha(value):
    return type(value) is str and bool(SHA.fullmatch(value))


def pull_identity(p):
    require(type(p) is dict and positive_int(p.get('number')) and positive_int(p.get('id')),
            'pull_identity')
    require(p.get('state') == 'closed' and p.get('merged') is True and
            type(p.get('merged_at')) is str and bool(p['merged_at']) and owner(p.get('merged_by')),
            'pull_not_owner_merge')
    base, head = p.get('base'), p.get('head')
    require(type(base) is dict and type(head) is dict and repo(base.get('repo')) and repo(head.get('repo')),
            'pull_repo')
    require(base.get('ref') == 'main' and type(head.get('ref')) is str and BRANCH.fullmatch(head['ref']),
            'pull_ref')
    require(sha(head.get('sha')) and sha(p.get('merge_commit_sha')), 'pull_sha')
    return {'number': p['number'], 'id': p['id'], 'ref': head['ref'], 'head': head['sha'],
            'merge': p['merge_commit_sha'], 'merged_at': p['merged_at']}


def event_identity(e, env):
    expected = {'GITHUB_EVENT_NAME': 'issues', 'GITHUB_REPOSITORY': REPO,
                'GITHUB_REPOSITORY_ID': str(REPO_ID), 'GITHUB_REF': 'refs/heads/main',
                'GITHUB_ACTOR': OWNER, 'GITHUB_ACTOR_ID': str(OWNER_ID),
                'GITHUB_TRIGGERING_ACTOR': OWNER, 'GITHUB_RUN_ATTEMPT': '1'}
    require(all(env.get(k) == v for k, v in expected.items()), 'workflow_identity')
    require(sha(env.get('GITHUB_SHA')) and re.fullmatch(r'[1-9][0-9]*', env.get('GITHUB_RUN_ID', '')),
            'workflow_sha_run')
    require(type(e) is dict and e.get('action') == 'closed' and repo(e.get('repository')) and
            owner(e.get('sender')), 'event_identity')
    issue = e.get('issue')
    require(type(issue) is dict and type(issue.get('number')) is int and
            issue['number'] == CONTROL_NUMBER and type(issue.get('id')) is int and
            issue['id'] == CONTROL_ID and issue.get('state') == 'closed' and
            issue.get('state_reason') == 'completed' and 'pull_request' not in issue,
            'control_issue')
    return {'control_issue': CONTROL_NUMBER, 'control_issue_id': CONTROL_ID,
            'trusted_main': env['GITHUB_SHA'], 'run_id': env['GITHUB_RUN_ID']}


def select_one(control, backend):
    # Only one bounded page of closed main PRs, no ref or number from Issue text.
    rows = backend.recent_closed()
    require(type(rows) is list and len(rows) <= RECENT_LIMIT, 'recent_list')
    seen_numbers, seen_ids, candidates = set(), set(), []
    for row in rows:
        require(type(row) is dict and positive_int(row.get('number')) and
                positive_int(row.get('id')) and row['number'] not in seen_numbers and
                row['id'] not in seen_ids and row.get('state') == 'closed', 'recent_identity')
        seen_numbers.add(row['number'])
        seen_ids.add(row['id'])
        base, head = row.get('base'), row.get('head')
        require(type(base) is dict and type(head) is dict and
                base.get('ref') == 'main' and repo(base.get('repo')) and
                type(head.get('ref')) is str, 'recent_scope')
        if not BRANCH.fullmatch(head['ref']):
            continue
        # Deleted/fork repository refs can never be our same-repo branch.
        require('repo' in head, 'recent_head_repo')
        hr = head.get('repo')
        if hr is None:
            continue
        require(type(hr) is dict and positive_int(hr.get('id')), 'recent_head_repo')
        if hr['id'] != REPO_ID:
            continue
        require(repo(hr) and sha(head.get('sha')) and 'merged_at' in row, 'recent_head')
        if row['merged_at'] is None:
            continue  # positive closed-unmerged listing
        require(type(row['merged_at']) is str and bool(row['merged_at']), 'recent_merge')
        candidates.append(row)
    # Deterministic oldest PR number first within the fixed recent page.
    for row in sorted(candidates, key=lambda r: r['number']):
        actual = backend.pull(row['number'])
        require(type(actual) is dict and actual.get('merged') is True and
                type(actual.get('merged_by')) is dict, 'recent_merge_readback')
        merger = actual['merged_by']
        require(positive_int(merger.get('id')) and type(merger.get('login')) is str and
                bool(merger['login']), 'recent_merger')
        if merger['id'] != OWNER_ID:
            continue
        identity = pull_identity(actual)
        require(identity['number'] == row['number'] and identity['id'] == row['id'] and
                identity['ref'] == row['head']['ref'] and identity['head'] == row['head']['sha'] and
                identity['merged_at'] == row['merged_at'], 'recent_pull_changed')
        p = {**identity, **control}
        live = backend.remote_ref(full_ref(p))
        if live is None:
            continue  # positive exact absence, never recreate a deleted ref
        require(live == p['head'], 'head_moved')
        live_check(p, backend)
        return p
    return None

def pull_fields(p):
    return {key: p[key] for key in ('number', 'id', 'ref', 'head', 'merge', 'merged_at')}


def full_ref(p):
    return 'refs/heads/' + p['ref']


def live_check(p, backend):
    # Authoritative API identity + all same-base-repository open PR references.
    require(pull_identity(backend.pull(p['number'])) == pull_fields(p), 'pull_changed')
    backend.verify_main(p)
    require(backend.open_heads(p['ref']) == [], 'open_pull_head_reference')
    require(backend.open_bases(p['ref']) == [], 'open_pull_base_reference')
    require(backend.remote_ref(full_ref(p)) == p['head'], 'head_moved_or_missing')


def archive_receipt(env):
    require(re.fullmatch(r'[1-9][0-9]*', env.get('ARCHIVE_ID', '')) is not None and
            DIGEST.fullmatch(env.get('ARCHIVE_DIGEST', '')) is not None, 'archive_receipt')


def file_sha(path):
    h = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def long_tree_prefix(p):
    # The released exact-32 selector remains unchanged in meaning. Longer
    # names are eligible only when the exact original head's restored tree
    # proves this whole suffix; never accept a caller-selected object/ref.
    ref = p['ref']
    require(type(ref) is str and BRANCH.fullmatch(ref), 'pull_ref')
    suffix = ref.removeprefix('dot/auto-cleanup/')
    return suffix if len(suffix) > 32 else None


def require_tree_prefix(p, tree):
    prefix = long_tree_prefix(p)
    require(prefix is not None and sha(tree) and tree.startswith(prefix), 'archive_tree_prefix')
    return tree


def archive_metadata(p, bundle, head_tree=None):
    require(bundle.is_file() and not bundle.is_symlink() and
            0 < bundle.stat().st_size <= MAX_BUNDLE, 'archive_size')
    metadata = {'contract': 'BoardroomOwnedMergedBranchArchive/r1', 'repository': REPO,
            'repository_id': REPO_ID, 'owner_id': OWNER_ID, **p,
            'bundle_ref': 'refs/heads/archive', 'bundle_sha256': file_sha(bundle),
            'bundle_bytes': bundle.stat().st_size, 'retention_days': 90}
    if long_tree_prefix(p) is not None:
        metadata['contract'] = 'BoardroomOwnedMergedBranchArchive/r2'
        metadata['head_tree'] = require_tree_prefix(p, head_tree)
    return metadata


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise Denied('api_redirect')


class Backend:
    def __init__(self, root, token):
        require(bool(token), 'missing_token')
        self.root = root
        self.token = token
        self.bare = root / 'objects.git'
        self.git_env = {**os.environ, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null',
                        'GIT_TERMINAL_PROMPT': '0', 'GIT_CONFIG_COUNT': '3',
                        'GIT_CONFIG_KEY_0': 'http.https://github.com/.extraheader',
                        'GIT_CONFIG_VALUE_0': 'AUTHORIZATION: basic ' + base64.b64encode(
                            ('x-access-token:' + token).encode()).decode(),
                        'GIT_CONFIG_KEY_1': 'core.hooksPath', 'GIT_CONFIG_VALUE_1': '/dev/null',
                        'GIT_CONFIG_KEY_2': 'http.followRedirects', 'GIT_CONFIG_VALUE_2': 'false'}
        # No inherited alternate git object/index/worktree or trace/credential settings.
        for key in tuple(self.git_env):
            if key.startswith('GIT_') and key not in (
                    'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_TERMINAL_PROMPT',
                    'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0',
                    'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1', 'GIT_CONFIG_KEY_2', 'GIT_CONFIG_VALUE_2'):
                del self.git_env[key]

    def api(self, suffix, *, bounded_page=False):
        req = urllib.request.Request(API + suffix, headers={'Authorization': 'Bearer ' + self.token,
            'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28'})
        with urllib.request.build_opener(NoRedirect).open(req, timeout=20) as r:
            require(r.status == 200 and (bounded_page or r.headers.get('Link') is None), 'api_uncertain')
            return strict_json(r.read(MAX_JSON + 1))

    def pull(self, number):
        return self.api('/pulls/' + str(number))

    def recent_closed(self):
        # Ignore pagination deliberately: a single fixed page is the entire scan.
        return self.api('/pulls?' + urllib.parse.urlencode({
            'state': 'closed', 'base': 'main', 'sort': 'updated', 'direction': 'desc',
            'per_page': RECENT_LIMIT}), bounded_page=True)

    def open_heads(self, ref):
        return self.api('/pulls?' + urllib.parse.urlencode(
            {'state': 'open', 'head': OWNER + ':' + ref, 'per_page': 1}))

    def open_bases(self, ref):
        return self.api('/pulls?' + urllib.parse.urlencode(
            {'state': 'open', 'base': ref, 'per_page': 1}))

    def git(self, args, cwd=None):
        result = subprocess.run(['git', *args], cwd=cwd or self.bare, env=self.git_env,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                timeout=120, check=False)
        require(result.returncode == 0, 'git_failed')
        return result.stdout.decode('utf-8', errors='strict').strip()

    def init(self):
        self.git(['init', '--bare', str(self.bare)], self.root)
        self.git(['remote', 'add', 'origin', REMOTE])

    def remote_ref(self, ref):
        output = self.git(['ls-remote', '--refs', 'origin', ref])
        if not output:
            return None
        parts = output.split()
        require(len(parts) == 2 and parts[1] == ref and sha(parts[0]), 'remote_ref_uncertain')
        return parts[0]

    def verify_main(self, p):
        self.git(['fetch', '--no-tags', '--no-recurse-submodules', 'origin',
                  '+refs/heads/main:refs/heads/trusted-main'])
        self.git(['merge-base', '--is-ancestor', p['trusted_main'], 'refs/heads/trusted-main'])
        self.git(['merge-base', '--is-ancestor', p['merge'], 'refs/heads/trusted-main'])

    def make_bundle(self, p, bundle):
        self.git(['fetch', '--no-tags', '--no-recurse-submodules', 'origin',
                  full_ref(p) + ':refs/heads/archive'])
        require(self.git(['rev-parse', 'refs/heads/archive']) == p['head'], 'fetched_head_changed')
        self.git(['bundle', 'create', str(bundle), 'refs/heads/archive'])
        require(0 < bundle.stat().st_size <= MAX_BUNDLE, 'archive_size')
        return self.verify_bundle(p, bundle, 'restore.git')

    def verify_bundle(self, p, bundle, name):
        # Independent *empty* bare repository, no alternate objects or
        # prerequisites. For long names delete repeats this in a new repo,
        # never reusing prepare's objects or trusting an archived tree claim.
        require(name in ('restore.git', 'delete-restore.git'), 'archive_restore_scope')
        verify = self.root / name
        require(not verify.exists() and not verify.is_symlink(), 'archive_restore_not_empty')
        prefix = long_tree_prefix(p)
        if prefix is not None:
            require(bundle.is_file() and not bundle.is_symlink() and
                    0 < bundle.stat().st_size <= MAX_BUNDLE, 'archive_size')
            before = file_sha(bundle)
        self.git(['init', '--bare', str(verify)], self.root)
        self.git(['bundle', 'verify', str(bundle)], verify)
        self.git(['fetch', '--no-tags', str(bundle), 'refs/heads/archive:refs/heads/archive'], verify)
        require(self.git(['rev-parse', 'refs/heads/archive'], verify) == p['head'], 'archive_head')
        self.git(['fsck', '--full', '--strict', '--no-reflogs'], verify)
        if prefix is not None:
            # ^{tree} peels the exact previously verified commit, not a
            # pathname, merge result, API response or the branch suffix.
            tree = require_tree_prefix(p, self.git(['rev-parse', 'refs/heads/archive^{tree}'], verify))
            require(file_sha(bundle) == before, 'archive_changed_during_restore')
            return tree, before
        return None

    def delete_ref(self, p):
        self.git(['push', '--force-with-lease=' + full_ref(p) + ':' + p['head'],
                  'origin', ':' + full_ref(p)])
        require(self.remote_ref(full_ref(p)) is None, 'delete_unverified')


def prepare(control, backend, archive):
    backend.init()
    p = select_one(control, backend)
    if p is None:
        return False
    archive.mkdir(mode=0o700)
    bundle = archive / 'head.bundle'
    proof = backend.make_bundle(p, bundle)
    if long_tree_prefix(p) is not None:
        require(type(proof) is tuple and len(proof) == 2, 'archive_tree_proof')
        metadata = archive_metadata(p, bundle, proof[0])
        require(metadata['bundle_sha256'] == proof[1], 'archive_changed_after_restore')
    else:
        metadata = archive_metadata(p, bundle)
    (archive / 'metadata.json').write_text(json.dumps(metadata, sort_keys=True, indent=2) + '\n')
    # Recheck drift before writing successful step outcome.
    live_check(p, backend)
    return True


def delete(control, backend, archive, env):
    archive_receipt(env)
    selection_sha = env.get('ARCHIVE_SELECTION_SHA256', '')
    require(DIGEST.fullmatch(selection_sha) is not None, 'archive_selection_receipt')
    with (archive / 'metadata.json').open('rb') as f:
        raw_metadata = f.read(MAX_JSON + 1)
    require(hashlib.sha256(raw_metadata).hexdigest() == selection_sha, 'archive_selection_changed')
    metadata = strict_json(raw_metadata)
    require(type(metadata) is dict and positive_int(metadata.get('number')), 'archive_identity')
    # Re-derive from exact live PR, not an arbitrary ref or issue text.
    identity = pull_identity(backend.pull(metadata['number']))
    require(identity['number'] == metadata['number'], 'archive_pull_number')
    p = {**identity, **control}
    bundle = archive / 'head.bundle'
    prefix = long_tree_prefix(p)
    # First compare the exact pinned metadata and byte digest. The stored
    # head_tree is not proof; for r2 independently restore these same bytes
    # and rederive it before any delete, then re-hash the bundle.
    expected = archive_metadata(p, bundle, metadata.get('head_tree') if prefix is not None else None)
    require(metadata == expected and json.dumps(metadata, sort_keys=True) ==
            json.dumps(expected, sort_keys=True), 'archive_changed')
    if prefix is not None:
        proof = backend.verify_bundle(p, bundle, 'delete-restore.git')
        require(type(proof) is tuple and len(proof) == 2, 'archive_tree_proof')
        restored_tree = require_tree_prefix(p, proof[0])
        require(restored_tree == expected['head_tree'], 'archive_tree_changed')
        require(proof[1] == expected['bundle_sha256'] and
                archive_metadata(p, bundle, restored_tree) == expected, 'archive_changed')
    live_check(p, backend)
    backend.delete_ref(p)


def main():
    require(len(sys.argv) == 2 and sys.argv[1] in ('prepare', 'delete'), 'command')
    env = os.environ
    p = event_identity(read_json(Path(env['GITHUB_EVENT_PATH'])), env)
    root = Path(env['RUNNER_TEMP']) / 'boardroom-branch-cleanup'
    if sys.argv[1] == 'prepare':
        root.mkdir(mode=0o700)
    backend = Backend(root, env.get('GH_TOKEN', ''))
    archive = root / 'archive'
    if sys.argv[1] == 'prepare':
        eligible = prepare(p, backend, archive)
        with Path(env['GITHUB_OUTPUT']).open('a', encoding='utf-8') as f:
            f.write('eligible=true\n' if eligible else 'eligible=false\n')
            if eligible:
                f.write('selection_sha256=' + file_sha(archive / 'metadata.json') + '\n')
        print('OWNED_MERGED_BRANCH_ARCHIVE_VERIFIED' if eligible else 'OWNED_MERGED_BRANCH_NONE_IN_WINDOW')
    else:
        delete(p, backend, archive, env)
        print('OWNED_MERGED_BRANCH_DELETE_VERIFIED')


if __name__ == '__main__':
    try:
        main()
    except Denied as exc:
        print('OWNED_MERGED_BRANCH_CLEANUP_DENIED ' + str(exc), file=sys.stderr)
        sys.exit(1)
    except Exception:
        # Never emit response bodies, event payload, credentials or command output.
        print('OWNED_MERGED_BRANCH_CLEANUP_UNCERTAIN', file=sys.stderr)
        sys.exit(1)

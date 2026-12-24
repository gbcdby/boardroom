#!/usr/bin/env python3
"""Run the fixed Linux inventory test entries as an owned, short-lived CI UID.

The runner creates exact-source/dependency archives. Root only creates and
removes the marked account/directories and supervises a capability-free child.
No PID/mount namespace, /proc filter, host policy change, or package install.
"""
import argparse
import ctypes
import grp
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import runpy
import secrets
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import time

MEMORY_ENTRY = 'memory-data'
# Fixed serial roots, exact counts and service phase labels (not an input).
# Original hosted Memory22 remains unchanged. Domain/HTTP add 16 assertions
# using injected/unconfigured readers; actual reader/runtime subprocess lanes
# remain excluded. Each file still requires its own complete raw guard and TAP.
MEMORY_GROUPS = {
    'repo': ('tests/memory-repository-postgres.test.ts', 16),
    'durable': ('tests/memory-durable-head-commit-postgres.test.ts', 6),
    'domain': ('tests/memory-domain-postgres.test.ts', 14),
    'http': ('tests/memory-http-postgres.test.ts', 2),
}
MEMORY_TESTS = {path: count for path, count in MEMORY_GROUPS.values()}
MEMORY_URL = 'postgres://boardroom:boardroom-ci-only@127.0.0.1:55432/boardroom_memory_pg'
MEMORY_GUARD = 'scripts/ci/memory-pg-no-engine.cjs'
MEMORY_PREP = 'scripts/ci/verify-memory-private-service.mjs'
MEMORY_PROTECTED = ('package.json', 'package-lock.json', 'scripts/ci/linux_isolation.py',
                    'scripts/ci/pg_dependency_guard.py', 'scripts/ci/verify-pg-fixture.mjs',
                    MEMORY_PREP, MEMORY_GUARD, *MEMORY_TESTS)
MEMORY_SECONDS = 240
MEMORY_SUPERVISOR_SECONDS = 420
TRANSACTION_ENTRY = 'transaction-data'
TRANSACTION_GROUPS = {
    'after-commit': ('tests/after-commit-postgres.test.ts', 5),
    'read-snapshot': ('tests/database-read-snapshot-postgres.test.ts', 3),
    'work-event': ('tests/work-event-lifecycle-postgres.test.ts', 3),
}
TRANSACTION_TESTS = {path: count for path, count in TRANSACTION_GROUPS.values()}
TRANSACTION_URL = 'postgres://boardroom:boardroom-ci-only@127.0.0.1:55432/boardroom_transaction_pg'
TRANSACTION_PROTECTED = ('package.json', 'package-lock.json', 'scripts/ci/linux_isolation.py',
                         'scripts/ci/pg_dependency_guard.py', 'scripts/ci/verify-pg-fixture.mjs',
                         MEMORY_PREP, MEMORY_GUARD, *TRANSACTION_TESTS,
                         'scripts/ci/identity-pg-batch.mjs', 'tests/helpers/transaction-test-postgres-url.ts',
                         'tests/helpers/identity-fixture.ts', 'tests/helpers/after-commit-cases.ts',
                         'tests/helpers/database-read-snapshot-postgres-cases.ts',
                         'tests/helpers/work-event-lifecycle-cases.ts')
DECISION_ENTRY = 'decision-data'
DECISION_GROUPS = {
    'storage': ('tests/decisions-database-storage-postgres.test.ts', 1),
    'purge': ('tests/decisions-purge-postgres.test.ts', 1),
    'repository': ('tests/decisions-repository-postgres.test.ts', 1),
}
DECISION_TESTS = {path: count for path, count in DECISION_GROUPS.values()}
DECISION_URL = 'postgres://boardroom:boardroom-ci-only@127.0.0.1:55432/boardroom_decision_pg'
DECISION_PROTECTED = ('package.json', 'package-lock.json', 'scripts/ci/linux_isolation.py',
                      'scripts/ci/pg_dependency_guard.py', 'scripts/ci/verify-pg-fixture.mjs',
                      MEMORY_PREP, MEMORY_GUARD, *DECISION_TESTS,
                      'scripts/ci/identity-pg-batch.mjs', 'tests/helpers/transaction-test-postgres-url.ts',
                      'tests/helpers/identity-fixture.ts', 'tests/helpers/decisions-database-storage-cases.ts',
                      'tests/helpers/decisions-purge-cases.ts', 'tests/helpers/decisions-repository-cases.ts',
                      'tests/helpers/decisions-database-fixture.ts', 'tests/helpers/decision-domain-fixture.ts',
                      'src/server/db/driver.ts', 'src/server/tasks/service.ts', 'src/server/tasks/candidate.ts')
READER_ENTRY = 'memory-reader-data'
READER_GROUPS = {
    'reader': ('tests/memory-reader-postgres.test.ts', 4),
    'runtime': ('tests/memory-runtime-postgres.test.ts', 1),
    'stdio': ('tests/memory-stdio-postgres.test.ts', 1),
}
READER_URL = 'postgres://boardroom:boardroom-ci-only@127.0.0.1:55432/boardroom_memory_reader_pg'
READER_GUARD = 'scripts/ci/memory-reader-pg-no-engine.cjs'
READER_PREP = 'scripts/ci/verify-memory-reader-private-service.mjs'
READER_PROTECTED = ('package.json', 'package-lock.json', 'scripts/ci/linux_isolation.py',
                    'scripts/ci/pg_dependency_guard.py', 'scripts/ci/verify-pg-fixture.mjs',
                    READER_PREP, READER_GUARD, 'scripts/ci/memory-reader-spawn-contract.cjs',
                    'scripts/ci/test_memory_reader_pg_data.py', 'scripts/ci/test-memory-reader-spawn-contract.cjs',
                    *(path for path, _ in READER_GROUPS.values()),
                    'tests/helpers/memory-reader-observer.ts', 'tests/helpers/memory-stdio-cases.ts',
                    'tests/helpers/memory-runtime-reader-case.ts',
                    'src/server/memory/injection-reader.ts', 'src/server/memory/injection-reader-child.ts',
                    'src/server/db/pg-client.ts', 'src/server/mcp/stdio.ts',
                    'src/server/memory/runtime.ts', 'src/server/config.ts', 'src/server/environment.ts',
                    'src/server/db/driver.ts', 'src/server/db/drivers/postgres.ts',
                    'src/server/storage/source-client.ts')
# The only owner-control Issue for this lane; workflow_dispatch is always denied.
READER_OWNER_ISSUE = (538, 7255678466)
# Fixed source-owned roster, not a runtime selector or command input. All
# lanes share the same isolation/bounds; keep Memory's existing receipt keys.
DATA_LANES = {
    READER_ENTRY: {'groups': READER_GROUPS, 'url': READER_URL, 'database': 'boardroom_memory_reader_pg',
                   'protected': READER_PROTECTED, 'key': 'memory_reader', 'guard_env': 'BOARDROOM_MEMORY_READER_GUARD_LOG',
                   'guard': READER_GUARD, 'prep': READER_PREP},
    MEMORY_ENTRY: {'groups': MEMORY_GROUPS, 'url': MEMORY_URL, 'database': 'boardroom_memory_pg',
                   'protected': MEMORY_PROTECTED, 'key': 'memory', 'guard_env': 'BOARDROOM_MEMORY_GUARD_LOG'},
    TRANSACTION_ENTRY: {'groups': TRANSACTION_GROUPS, 'url': TRANSACTION_URL, 'database': 'boardroom_transaction_pg',
                        'protected': TRANSACTION_PROTECTED, 'key': 'transaction', 'guard_env': 'BOARDROOM_TRANSACTION_GUARD_LOG'},
    DECISION_ENTRY: {'groups': DECISION_GROUPS, 'url': DECISION_URL, 'database': 'boardroom_decision_pg',
                     'protected': DECISION_PROTECTED, 'key': 'decision', 'guard_env': 'BOARDROOM_DECISION_GUARD_LOG'},
}
DATA_JOBS = {entry: 'postgres-' + entry for entry in DATA_LANES}


def data_protected(entry):
    return DATA_LANES[entry]['protected'] if entry in DATA_LANES else PROTECTED

CANDIDATE_REGRESSION = 'maintenance-pg-regressions'
CANDIDATE_C3 = 'maintenance-ready-readonly'
CANDIDATE_ENTRIES = (CANDIDATE_REGRESSION, CANDIDATE_C3)
CANDIDATE_NATIVE = Path('build/maintenance-platform/maintenance-source-files-linux-x64.node')
C1_TESTS = {
    'c1-private-commit': ('tests/00-maintenance-capture-failures-pg-commit.test.ts', 5),
    'c1-private-cleanup': ('tests/00-maintenance-capture-failures-pg-cleanup.test.ts', 5),
    'c1-private-prefix': ('tests/00-maintenance-capture-failures-pg-prefix.test.ts', 9),
}
C1_TITLES = {
    'c1-private-commit': ('#152 C1 postgres: real COMMIT and close failures reject, then a fresh owner reads actual authority',),
    'c1-private-cleanup': ('#152 C1 postgres: successful callback cannot hide mutex or adapter close failure',),
    'c1-private-prefix': (
        '#152 C1 postgres: unknown S close retains original owner across capture and enter',
        '#152 C1 postgres: original planned prefixes preserve arbitrary original generation and frozen preview semantics',
        '#152 C1 postgres: planned takeover and every successor after first Jq stay outside C1',
    ),
}
C1_ENTRIES = tuple(C1_TESTS)
C1_PG_URL = 'postgres://boardroom:boardroom-ci-only@127.0.0.1:55432/boardroom_c1'
# Accepted per-file minima, not exact receipt counts. #496 run 51586167168
# verified 168/168; backup gained a required pure control (18). The existing
# mutex-lifecycle floor 22 is kept even though observed nested TAP count was 53.
CANDIDATE_TESTS = {
    CANDIDATE_REGRESSION: {
        'tests/maintenance-backup-lifecycle-postgres.test.ts': 18,
        'tests/maintenance-control-sql-postgres.test.ts': 28,
        'tests/maintenance-controller-history-postgres.test.ts': 9,
        'tests/maintenance-mutex-heartbeat-postgres.test.ts': 7,
        'tests/maintenance-source-facts-postgres.test.ts': 23,
        'tests/maintenance-mutex-lifecycle-postgres.test.ts': 22,
        'tests/maintenance-source-audit-postgres.test.ts': 11,
        'tests/maintenance-source-lock-lifecycle-postgres.test.ts': 19,
    },
    CANDIDATE_C3: {'tests/maintenance-ready-revalidation-postgres.acceptance.ts': 1},
}
# Test-scope allowlists, not PR numbers. Dependency/build and product source
# must remain the trusted main tree. The last three regression consumers run
# as unchanged dependents of the first five wrappers and two shared fixtures.
CANDIDATE_DIFF_ALLOWLIST = {
    CANDIDATE_REGRESSION: frozenset([
        'tests/maintenance-backup-lifecycle-postgres.test.ts',
        'tests/maintenance-control-sql-postgres.test.ts',
        'tests/maintenance-controller-history-postgres.test.ts',
        'tests/maintenance-mutex-heartbeat-postgres.test.ts',
        'tests/maintenance-source-facts-postgres.test.ts',
        'tests/fixtures/maintenance-backup-lifecycle.ts',
        'tests/fixtures/maintenance-source-audit-postgres.ts',
    ]),
    CANDIDATE_C3: frozenset([*CANDIDATE_TESTS[CANDIDATE_C3],
                            'tests/fixtures/maintenance-controller-history.ts',
                            'tests/fixtures/postgres-catalog-guard-cluster.ts']),
}
ENTRY_HOSTED_JOBS = {
    **DATA_JOBS,
    'sqlite': 'database-integration',
    'full-suite': 'database-partitions',
    'pg-native': 'database-integration',
    CANDIDATE_REGRESSION: 'candidate-pg',
    CANDIDATE_C3: 'candidate-pg',
    **{entry: 'postgres-regressions' for entry in C1_ENTRIES},
}
ENTRIES = tuple(ENTRY_HOSTED_JOBS)
PRIVATE_PG_ENTRIES = ('pg-native', *CANDIDATE_ENTRIES, *C1_ENTRIES)
LEGACY_ENTRIES = tuple(entry for entry in ENTRIES if entry not in (*CANDIDATE_ENTRIES, *C1_ENTRIES, *DATA_LANES))
FULL_SUITE_PARTITIONS = tuple(f'{index}/16' for index in range(1, 17))
# CI231 reached 2041 passing top-level tests before the old outer 900s limit.
# Keep the full-suite budget separate from supervisor setup and final receipts.
# Linux full-suite steps repeatedly hit the 1200s deadline at about 1204s
# (run 45943477421 Linux 15/16 and run 45975278032 Linux 6/16), so the partitioned
# entry gets a bounded 1440s. The unpartitioned entry keeps its original 1200s.
FULL_SUITE_SECONDS = 1440
UNPARTITIONED_FULL_SUITE_SECONDS = 1200
FULL_SUITE_SUPERVISOR_SECONDS = FULL_SUITE_SECONDS + 120
# Candidate run 51582163006 completed six fixed PG roots in 822.01s
# (138 tests, zero skips/failures) before the old 900s outer cap cut off
# source-audit. Conservative planning: remaining local audit/lock 50.53s
# + 65.50s at 2.5x gives 1112.10s for the serial lane, not a hosted SLO.
# Preserve the individual case timeouts and all fixed TAP/guard/cleanup gates.
CANDIDATE_REGRESSION_SECONDS = 1440
CANDIDATE_REGRESSION_SUPERVISOR_SECONDS = CANDIDATE_REGRESSION_SECONDS + 120
CAP_FIELDS = ('CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb')
PG_URL = 'postgres://boardroom:boardroom-ci-only@127.0.0.1:5432/boardroom_ci'
SYSTEM_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
STAGE_PARENT = Path('/tmp')
MAX_ARCHIVE = 2 * 1024 * 1024 * 1024
WORKSPACE = Path('work/workspace')  # Existing plan fixtures create siblings of cwd.
PG_TOOLS = Path('ci-pg16-tools')
PG_BIN = Path('usr/lib/postgresql/16/bin')
PG_PROGRAMS = ('postgres', 'initdb', 'pg_ctl', 'pg_dump', 'pg_restore', 'psql')
PROTECTED = ('package.json', 'package-lock.json', 'scripts/ci/linux_isolation.py',
             'scripts/ci/pg_dependency_guard.py', 'scripts/ci/candidate-pg-no-sqlite.cjs', 'scripts/build-maintenance-platform.mjs',
             'native/maintenance-source-files.c',
             *(f'native/node-api/v24.22.1/{name}' for name in
               ('SOURCES.json', 'node_api.h', 'node_api_types.h', 'js_native_api.h', 'js_native_api_types.h', 'LICENSE')),
             'scripts/ci/c1-no-sqlite.cjs', 'scripts/ci/c1-guard-canary.cjs',
             'scripts/ci/c1-sqlite-guard-export.cjs', 'scripts/ci/identity-pg-no-sqlite.cjs',
             'scripts/ci/identity-pg-denied-export.cjs', 'scripts/ci/c1-pg-private.mjs',
             'scripts/ci/verify-c1-private-service.mjs', 'tests/fixtures/maintenance-capture-c1-failures.ts', 'tests/fixtures/maintenance-enter.ts',
             'tests/fixtures/maintenance-capture.ts', 'tests/fixtures/maintenance-source-files.ts',
             'tests/fixtures/maintenance-module-copy.ts', 'scripts/ci/maintenance-copy-import.test.mjs',
             'src/server/storage/maintenance/controller-owner.ts', 'src/server/config-error.ts',
             *(path for path, _ in C1_TESTS.values()))


class IsolationError(RuntimeError):
    pass


def require_active_entry(entry):
    # Preserve historical command/evidence readers and owner-specific cleanup,
    # but never allocate a new historical mixed or unqualified candidate run.
    if entry in LEGACY_ENTRIES:
        raise IsolationError('RETIRED/NOT_RUN: historical mixed/native entry')
    if entry not in (*C1_ENTRIES, *CANDIDATE_ENTRIES, *DATA_LANES):
        raise IsolationError('Unknown active PG entry')


def pg_dependency_receipt(source):
    # The fixed controller module is never imported from a candidate or from
    # node_modules. It only parses bounded JSON and regular filesystem entries.
    guard = Path(__file__).resolve().with_name('pg_dependency_guard.py')
    try:
        return runpy.run_path(str(guard))['installed'](source)
    except (OSError, RuntimeError, ValueError) as error:
        raise IsolationError('Engine-free dependency audit refused') from error


def validated_partition(entry, partition):
    if partition is not None and (entry != 'full-suite' or partition not in FULL_SUITE_PARTITIONS):
        raise IsolationError('Unknown fixed full-suite partition')
    return partition


def command_for(entry, partition=None):
    validated_partition(entry, partition)
    if entry == 'sqlite':
        return ("mkdir -p .agent-output/maintenance-native-diagnostics\n"
                "timeout --signal=TERM --kill-after=10s 30s node --test --test-reporter=tap "
                "--test-name-pattern='unknown source file users' tests/maintenance-sqlite.test.ts "
                "2>&1 | tee .agent-output/maintenance-native-diagnostics/sqlite-source-users.tap")
    if entry == 'full-suite':
        # Cost-balanced selection keeps the complete original glob. Each matrix
        # runner owns its PG service/UID and runs one file at a time, avoiding
        # another test entry's concurrent exit in its same-UID source inventory.
        # No scheduling flag reaches nested Node. The unpartitioned entry stays at four.
        script = 'test:ci:linux' + (':' + partition.replace('/', 'of') if partition else '')
        return ("mkdir -p .agent-output/linux-ci-isolation/full-suite\n"
                "node scripts/ci/test-discovery.mjs\n"
                f"npm run {script} 2>&1 | tee .agent-output/linux-ci-isolation/full-suite/full-suite.tap")
    if entry == 'pg-native':
        # Complete /proc stays visible. Only this new UID owns these tests and
        # their private PG children; serial files avoid an unrelated fixture exit.
        return ("mkdir -p .agent-output/maintenance-pg-restart\n"
                "node --test --test-concurrency=1 tests/maintenance-postgres-restart.test.ts "
                "tests/maintenance-postgres-catalog-guard-native.test.ts "
                "tests/maintenance-postgres-r05-native.test.ts "
                "tests/maintenance-postgres-cap01-qualification.test.ts "
                "tests/work-event-wl10-wl11-native.acceptance.ts "
                "2>&1 | tee .agent-output/maintenance-pg-restart/native-restart.log")
    if entry in DATA_LANES:
        lane = DATA_LANES[entry]
        guard_env = lane['guard_env']
        output = f'.agent-output/linux-ci-isolation/{entry}'
        guard = output + '/guard'
        guard_source, prep = lane.get('guard', MEMORY_GUARD), lane.get('prep', MEMORY_PREP)
        options = f'--no-experimental-sqlite --require=$PWD/{guard_source}'
        commands = [f'mkdir -p {output}/tap {output}/service {guard}']
        for label, expression in (
            ('cjs', "require('better-sqlite3')"),
            ('esm', "import('node:sqlite')"),
            ('native', "process.dlopen({},'/nonexistent/fixture.node')"),
            ('child', "require('node:child_process').spawn('/nonexistent/fixture')"),
        ):
            log = f'{guard}/canary-{label}.log'
            commands += [f'install -m 0600 /dev/null {log}', 'set +e',
                         f'{guard_env}="$PWD/{log}" NODE_OPTIONS="{options}" node -e "{expression}"',
                         'canary_rc=$?', 'set -e', 'test "$canary_rc" -eq 97']
        for label, (path, _) in lane['groups'].items():
            def service_command(boundary):
                cmd = f'node {prep} {label}-{boundary} {output}/service/{label}-{boundary}.json'
                if entry != READER_ENTRY:
                    return [cmd]
                log = f'{guard}/{label}-{boundary}.log'
                return [f'install -m 0600 /dev/null {log}',
                        f'{guard_env}="$PWD/{log}" NODE_OPTIONS="{options}" {cmd}']
            base = Path(path).name
            log = f'{guard}/{base}.log'
            commands += [
                *service_command('before'),
                f'install -m 0600 /dev/null {log}', 'set +e',
                f'{guard_env}="$PWD/{log}" NODE_OPTIONS="{options}" ' +
                (f'node --test-reporter=tap {path} ' if entry == READER_ENTRY else
                 f'node --test --test-concurrency=1 --test-reporter=tap {path} ') +
                f'2>&1 | tee {output}/tap/{base}.tap',
                'test_rc=$?', 'set -e',
                *service_command('after'),
                'test "$test_rc" -eq 0',
            ]
        return '\n'.join(commands)
    if entry in C1_ENTRIES:
        path, _ = C1_TESTS[entry]
        output = f'.agent-output/linux-ci-isolation/{entry}/c1'
        return '\n'.join([
            f'mkdir -p {output}',
            f'node scripts/ci/verify-c1-private-service.mjs before {output}/before.json',
            f'install -m 0600 /dev/null {output}/canary.log',
            f'install -m 0600 /dev/null {output}/guard.log',
            'set +e',
            f'BOARDROOM_C1_GUARD_LOG="$PWD/{output}/canary.log" NODE_OPTIONS="--no-experimental-sqlite --require=$PWD/scripts/ci/c1-no-sqlite.cjs" node scripts/ci/c1-guard-canary.cjs',
            'canary_rc=$?', 'set -e', 'test "$canary_rc" -eq 97',
            f'export BOARDROOM_C1_GUARD_LOG="$PWD/{output}/guard.log"',
            'export NODE_OPTIONS="--no-experimental-sqlite --require=$PWD/scripts/ci/c1-no-sqlite.cjs"',
            'set +e',
            f'node --test --test-concurrency=1 --test-reporter=tap {path} 2>&1 | tee {output}/test.tap',
            'test_rc=$?', 'set -e',
            f'node scripts/ci/verify-c1-private-service.mjs after {output}/after.json',
            'exit "$test_rc"',
        ])
    if entry in CANDIDATE_ENTRIES:
        output = f'.agent-output/linux-ci-isolation/{entry}'
        guard = output + '/candidate-guard'
        options = '--no-experimental-sqlite --require=$PWD/scripts/ci/candidate-pg-no-sqlite.cjs'
        commands = [f'mkdir -p {output}/candidate-tap {guard}']
        # Each canary is intercepted by trusted hooks before resolving/loading
        # an actual engine or native file; only exact exit 97 is accepted.
        for label, expression in (
            ('cjs', "require('node:sqlite')"),
            ('esm', "import('better-sqlite3')"),
            ('native', "process.dlopen({},'/nonexistent/fixture.node')"),
        ):
            log = f'{guard}/canary-{label}.log'
            commands += [f'install -m 0600 /dev/null {log}', 'set +e',
                         f'BOARDROOM_CANDIDATE_GUARD_LOG="$PWD/{log}" NODE_OPTIONS="{options}" node -e "{expression}"',
                         'canary_rc=$?', 'set -e', 'test "$canary_rc" -eq 97']
        for path in CANDIDATE_TESTS[entry]:
            base = Path(path).name
            log = f'{guard}/{base}.log'
            commands += [f'install -m 0600 /dev/null {log}',
                         f'BOARDROOM_CANDIDATE_GUARD_LOG="$PWD/{log}" NODE_OPTIONS="{options}" '
                         f'node --test --test-concurrency=1 --test-reporter=tap {path} '
                         f'2>&1 | tee {output}/candidate-tap/{base}.tap']
        return '\n'.join(commands)
    raise IsolationError('Unknown fixed CI entry')


def child_environment(request, stage):
    env = {'PATH': request['node_dir'] + ':/usr/lib/postgresql/16/bin:' + SYSTEM_PATH,
           'HOME': str(stage / 'home'), 'TMPDIR': str(stage / 'tmp'),
           'npm_config_cache': str(stage / 'npm-cache'), 'LANG': 'C.UTF-8',
           'CI': 'true', 'GITHUB_ACTIONS': 'true', 'GITHUB_JOB': ENTRY_HOSTED_JOBS[request['entry']],
           'GITHUB_SHA': request['head'], 'GITHUB_RUN_ID': request['run_id'],
           'GITHUB_RUN_ATTEMPT': request['attempt'], 'GITHUB_WORKSPACE': str(stage / WORKSPACE)}
    partition = validated_partition(request['entry'], request.get('partition'))
    if request['entry'] == 'full-suite':
        if request.get('pg_url') != PG_URL:
            raise IsolationError('Full suite requires the original temporary CI PostgreSQL URL')
        env['AGENT_STUDIO_PG_TEST_URL'] = PG_URL
        if partition is not None:
            env['BOARDROOM_CI_TEST_PARTITION'] = partition
        # TAP is file-buffered. The existing bounded observer also preserves
        # execution-order completion and original process exit before that buffer.
        observer = stage / WORKSPACE / 'scripts/ci'
        env['NODE_OPTIONS'] = ('--test-reporter=tap --test-reporter-destination=stdout '
            f'--test-reporter={observer / "test-execution-reporter.mjs"} --test-reporter-destination=stdout '
            f'--import={observer / "test-process-observer.mjs"}')
    elif request['entry'] == CANDIDATE_REGRESSION:
        if request.get('pg_url') != PG_URL:
            raise IsolationError('Candidate regression requires the temporary CI PostgreSQL service URL')
        env['AGENT_STUDIO_PG_TEST_URL'] = PG_URL
    elif request['entry'] in DATA_LANES:
        lane = DATA_LANES[request['entry']]
        key = lane['key']
        service_id = request.get(key + '_service_id')
        started = request.get(key + '_postmaster_started')
        if (request.get('pg_url') != lane['url'] or not isinstance(service_id, str) or
            not re.fullmatch(r'[0-9]{1,24}', service_id) or not isinstance(started, str) or
            not started.strip() or len(started) > 512 or any(c in started for c in '\r\n\0')):
            raise IsolationError('Fixed data lane requires the exact owned private service receipt')
        env.update(NODE_OPTIONS='--no-experimental-sqlite', AGENT_STUDIO_PG_TEST_URL=lane['url'])
        env['BOARDROOM_' + key.upper() + '_SERVICE_IDENTIFIER'] = service_id
        env['BOARDROOM_' + key.upper() + '_POSTMASTER_STARTED'] = started
    elif request['entry'] in C1_ENTRIES:
        env['NODE_OPTIONS'] = '--no-experimental-sqlite'
        if request.get('pg_url') != C1_PG_URL or not re.fullmatch(r'[0-9]{1,24}', request.get('c1_service_id', '')) or \
           not isinstance(request.get('c1_postmaster_started'), str) or not request['c1_postmaster_started']:
            raise IsolationError('C1 requires the exact owned private service receipt')
        env.update(AGENT_STUDIO_PG_TEST_URL=C1_PG_URL, BOARDROOM_TEST_PG_C1_PRIVATE='1',
                   BOARDROOM_C1_SERVICE_IDENTIFIER=request['c1_service_id'],
                   BOARDROOM_C1_POSTMASTER_STARTED=request['c1_postmaster_started'])
    elif request.get('pg_url') is not None:
        raise IsolationError('Only fixed service-backed PG entries may acquire the temporary CI PostgreSQL service URL')
    if request['entry'] in CANDIDATE_ENTRIES:
        env['NODE_OPTIONS'] = '--no-experimental-sqlite'
        env['BOARDROOM_CANDIDATE_PRESET'] = request['entry']
        native_sha = request.get('candidate_native_sha256')
        if not isinstance(native_sha, str) or not re.fullmatch(r'[0-9a-f]{64}', native_sha):
            raise IsolationError('Missing trusted candidate native fingerprint')
        env['BOARDROOM_CANDIDATE_NATIVE_SHA256'] = native_sha
        env.update(BOARDROOM_CI_CONTROLLER_SHA=request['candidate_admission']['controller_sha'],
                   BOARDROOM_CI_SUBJECT_SHA=request['head'], BOARDROOM_CI_SUBJECT_TREE=request['tree'])
    if request['entry'] in PRIVATE_PG_ENTRIES:
        binary = str(stage / WORKSPACE / PG_TOOLS / PG_BIN)
        env['AGENT_STUDIO_PG_RESTART_BIN'] = binary
        env['PATH'] = request['node_dir'] + ':' + binary + ':' + SYSTEM_PATH
    return env


def digest(path):
    result = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            result.update(block)
    return result.hexdigest()


def candidate_native_digest(workspace, uid, expected=None):
    # Trust only the same-run controller-produced source-FD bridge copied into
    # the exact candidate/stage. Never load a native object for this audit.
    path = workspace / CANDIDATE_NATIVE
    if path.resolve(strict=True) != path:
        raise IsolationError('Candidate native file path changed')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != uid or
                stat.S_IMODE(info.st_mode) != 0o700 or not 64 <= info.st_size <= 16 * 1024 * 1024):
            raise IsolationError('Candidate native file identity or bound')
        with os.fdopen(fd, 'rb', closefd=False) as stream:
            payload = stream.read(16 * 1024 * 1024 + 1)
        after = os.fstat(fd)
        if (len(payload) != info.st_size or after.st_size != info.st_size or
                after.st_mtime_ns != info.st_mtime_ns or after.st_ctime_ns != info.st_ctime_ns or
                payload[:7] != b'\x7fELF\x02\x01\x01' or payload[16:20] != b'\x03\x00\x3e\x00'):
            raise IsolationError('Candidate native file bytes or ELF identity changed')
        value = hashlib.sha256(payload).hexdigest()
        if expected is not None and value != expected:
            raise IsolationError('Candidate native fingerprint differs from trusted prebuild')
        return value
    finally:
        os.close(fd)


def write_json(path, value, owner=None):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = path.with_name(path.name + '.' + secrets.token_hex(6))
    with temporary.open('x', encoding='utf-8') as stream:
        os.chmod(temporary, 0o600)
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write('\n')
    if owner is not None:
        os.chown(temporary, *owner)
    os.replace(temporary, path)


def read_json(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 1024 * 1024:
            raise IsolationError('Invalid owned JSON record')
        with os.fdopen(fd, 'r', closefd=False) as stream:
            return json.load(stream)
    finally:
        os.close(fd)


def real_directory(path):
    if not path.is_absolute() or path.resolve(strict=True) != path or not path.is_dir():
        raise IsolationError(f'Expected a real absolute directory: {path}')
    return path


def pg_tools_snapshot(root, owner=None, deadline=None):
    """Bounded identity of the whole extracted pair, including share/ and private lib/."""
    real_directory(root)
    rows, total = [], 0
    pending = [root]
    while pending:
        path = pending.pop()
        if deadline is not None and time.monotonic() >= deadline:
            raise IsolationError('Private PG transport exhausted the existing dependency-archive budget')
        info = path.lstat()
        if (owner is not None and info.st_uid != owner) or info.st_mode & (stat.S_ISUID | stat.S_ISGID):
            raise IsolationError('Private PG tree has an unowned or privileged member')
        row = {'path': path.relative_to(root).as_posix(), 'mode': stat.S_IMODE(info.st_mode)}
        if stat.S_ISDIR(info.st_mode):
            row['kind'] = 'directory'
            pending.extend(sorted(path.iterdir(), reverse=True))
        elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
            total += info.st_size
            if total > MAX_ARCHIVE:
                raise IsolationError('Private PG tree exceeds the original transport bound')
            row.update(kind='file', bytes=info.st_size, sha256=digest(path))
        elif stat.S_ISLNK(info.st_mode):
            target = os.readlink(path)
            # Preserve the package's exact internal link even when its optional
            # target is absent (for example a separate documentation package).
            # Resolve existing link chains to enforce containment; do not copy
            # a host target, invent missing bytes or omit any package member.
            # The six executables and required share/library paths remain strict
            # in pg_tools_receipt and in the actual child bootstrap below.
            if Path(target).is_absolute() or not path.resolve(strict=False).is_relative_to(root):
                raise IsolationError('Private PG tree has an external symbolic link')
            try:
                path.stat()  # ELOOP/access errors still fail; only absence is permitted.
            except FileNotFoundError:
                pass
            row.update(kind='symlink', target=target)
        else:
            raise IsolationError('Private PG tree contains a special or shared file')
        rows.append(row)
        if len(rows) + len(pending) > 200000:
            raise IsolationError('Private PG tree exceeds the original member bound')
    return sorted(rows, key=lambda item: item['path'])


def pg_tools_receipt(root, owner=None, deadline=None):
    rows = pg_tools_snapshot(root, owner, deadline)
    tools = {}
    for name in PG_PROGRAMS:
        executable = root / PG_BIN / name
        if executable.resolve(strict=True) != executable or not executable.is_file() or not os.access(executable, os.X_OK):
            raise IsolationError('Private PG program is not the exact ordinary executable')
        tools[name] = digest(executable)
    if not (root / 'usr/share/postgresql/16/postgres.bki').is_file() or not (root / PG_BIN.parent / 'lib').is_dir():
        raise IsolationError('Private PG share/library closure is missing')
    return {'members': len(rows), 'bytes': sum(row.get('bytes', 0) for row in rows), 'tools': tools,
            'manifest_sha256': hashlib.sha256(json.dumps(rows, sort_keys=True, separators=(',', ':')).encode()).hexdigest()}


def verify_pg_tools(root, expected, owner=None):
    actual = pg_tools_receipt(root, owner)
    if actual != expected:
        raise IsolationError('Private PG staged bytes, modes, links or complete membership changed')
    return actual


def archive_pg_tools(binary, temporary, archive, deadline=None):
    binary, temporary = real_directory(binary), real_directory(temporary)
    root = binary.parents[4]
    if binary != root / PG_BIN or root.parent != temporary or not root.name.startswith('boardroom-pg16-restart-tools.'):
        raise IsolationError('Private PG input must be the exact prepared tools directory in RUNNER_TEMP')
    deadline = time.monotonic() + 90 if deadline is None else deadline
    receipt = pg_tools_receipt(root, os.getuid(), deadline)
    for name in PG_PROGRAMS:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise IsolationError('Private PG transport exhausted the existing dependency-archive budget')
        version = tool([str(binary / name), '--version'], timeout=min(5, remaining))
        if not re.search(r'\(PostgreSQL\) 16\.15(?:\s|$)', version):
            raise IsolationError('Private PG executable is not PostgreSQL 16.15')
    with tarfile.open(archive, 'x', dereference=False) as tar:
        for row in pg_tools_snapshot(root, os.getuid(), deadline):
            if time.monotonic() >= deadline:
                raise IsolationError('Private PG transport exhausted the existing dependency-archive budget')
            relative = Path(row['path'])
            tar.add(root / relative, arcname=str(PG_TOOLS / relative), recursive=False)
    if archive.stat().st_size > MAX_ARCHIVE or pg_tools_receipt(root, os.getuid(), deadline) != receipt:
        raise IsolationError('Private PG transport changed or exceeded the original archive bound')
    return receipt


def extract_pg_tools(archive, workspace, expected):
    root = workspace / PG_TOOLS
    if root.exists() or root.is_symlink():
        raise IsolationError('Private PG destination already exists in source/dependencies')
    with tarfile.open(archive, 'r') as tar:
        members = tar.getmembers()
        names = set()
        for member in members:
            path = Path(member.name)
            if not path.parts or path.parts[0] != str(PG_TOOLS) or '..' in path.parts or path.is_absolute() \
               or path in names or not (member.isfile() or member.isdir() or member.issym()):
                raise IsolationError('Private PG archive may only populate its new owned directory')
            names.add(path)
            if member.issym():
                target = Path(os.path.normpath(path.parent / member.linkname))
                if Path(member.linkname).is_absolute() or not target.is_relative_to(PG_TOOLS):
                    raise IsolationError('Private PG archive symbolic link escapes its owned directory')
    safe_extract(archive, workspace)
    # data_filter deliberately discards directory modes. Restore only validated
    # ordinary directory modes so the prepared private root identity stays exact.
    for member in members:
        if member.isdir():
            path = workspace / member.name
            real_directory(path)
            os.chmod(path, member.mode & 0o777)
    verify_pg_tools(root, expected)


def stage_directory(run_id, attempt, entry):
    # RUNNER_TEMP may have runner-private ancestors. Never chmod those ancestors.
    return STAGE_PARENT / stage_name(run_id, attempt, entry)


def validate_stage_parent():
    parent = real_directory(STAGE_PARENT)
    info = parent.stat()
    if info.st_uid != 0 or info.st_gid != 0 or stat.S_IMODE(info.st_mode) != 0o1777 or \
       any(not (item.stat().st_mode & stat.S_IXOTH) for item in parent.parents) or \
       os.statvfs(parent).f_flag & (os.ST_NOEXEC | os.ST_RDONLY):
        raise IsolationError('Owned stage requires existing root-owned searchable sticky executable /tmp')


def bootstrap_targets(request, stage):
    environment = child_environment(request, stage)
    targets = {'launcher': (stage / 'launcher.py', os.R_OK),
               'context': (stage / 'child.json', os.R_OK),
               'workspace': (stage / WORKSPACE, os.R_OK | os.W_OK | os.X_OK),
               'dependencies': (stage / WORKSPACE / 'node_modules', os.R_OK | os.X_OK),
               'node': (Path(request['node']), os.R_OK | os.X_OK),
               'python': (Path('/usr/bin/python3'), os.R_OK | os.X_OK)}
    for name in ('home', 'tmp', 'npm-cache'):
        targets[name] = (stage / name, os.R_OK | os.W_OK | os.X_OK)
    for name in ('bash', 'mkdir', 'timeout', 'tee'):
        program = shutil.which(name, path=environment['PATH'])
        targets[name] = (Path(program) if program else None, os.R_OK | os.X_OK)
    if request['entry'] == 'full-suite':
        targets['npm'] = (Path(request['node_dir']) / 'npm', os.R_OK | os.X_OK)
        for name in ('pg_dump', 'pg_restore', 'psql'):
            targets[name] = (Path('/usr/lib/postgresql/16/bin') / name, os.R_OK | os.X_OK)
    if request['entry'] in PRIVATE_PG_ENTRIES:
        root = stage / WORKSPACE / PG_TOOLS
        for name in PG_PROGRAMS:
            targets[name] = (root / PG_BIN / name, os.R_OK | os.X_OK)
        targets['pg-share'] = (root / 'usr/share/postgresql/16/postgres.bki', os.R_OK)
        targets['pg-library'] = (root / PG_BIN.parent / 'lib', os.R_OK | os.X_OK)
    return targets


def path_diagnostics(targets):
    # Observations only: root's access result is never a child authorization proof.
    result = {'observer_uid': os.geteuid(), 'observer_gid': os.getegid(), 'paths': {}}
    for label, (path, required) in targets.items():
        item = {'path': str(path) if path else None, 'required_access': required, 'available': False, 'components': []}
        result['paths'][label] = item
        if path is None:
            item['error'] = 'executable_not_found'
            continue
        item['available'] = os.access(path, required)
        components = [*reversed(path.parents), path]
        try:
            resolved = path.resolve(strict=True)
            item['resolved'] = str(resolved)
            components += [*reversed(resolved.parents), resolved]
        except (OSError, RuntimeError) as error:
            item['resolve_error'] = type(error).__name__
            item['resolve_errno'] = getattr(error, 'errno', None)
        for component in dict.fromkeys(components):
            row = {'path': str(component)}
            try:
                info = component.lstat()
                row.update(uid=info.st_uid, gid=info.st_gid, mode=oct(stat.S_IMODE(info.st_mode)),
                           device=info.st_dev, inode=info.st_ino, symlink=stat.S_ISLNK(info.st_mode))
                row['mount_flags'] = os.statvfs(component).f_flag
            except OSError as error:
                row['errno'] = error.errno
            try:
                acl = os.getxattr(component, 'system.posix_acl_access', follow_symlinks=False)
                row.update(acl_bytes=len(acl), acl_hex=acl[:4096].hex(), acl_truncated=len(acl) > 4096)
            except OSError as error:
                row['acl_errno'] = error.errno
            item['components'].append(row)
    return result


def verify_child_bootstrap(request, stage):
    # Called only after the actual nonroot identity/caps/groups/NNP checks.
    report = path_diagnostics(bootstrap_targets(request, stage))
    report.update(candidate=request['head'], tree=request['tree'], entry=request['entry'], probes=[])
    errors = ['inaccessible:' + label for label, item in report['paths'].items() if not item['available']]
    environment = child_environment(request, stage)
    node = Path(request['node'])
    if not errors:
        selected = shutil.which('node', path=environment['PATH'])
        if not selected or Path(selected).resolve() != node or digest(node) != request['node_sha256']:
            errors.append('prepared_node_identity_changed')
    if not errors and request['entry'] in PRIVATE_PG_ENTRIES:
        try:
            report['private_pg_tools'] = verify_pg_tools(stage / WORKSPACE / PG_TOOLS, request['pg_tools'], os.getuid())
        except (OSError, IsolationError) as error:
            errors.append('private_pg_tools_identity_changed:' + str(error))
    if not errors:
        # Exercise loaders and npm's env-node shebang under the real child identity.
        native = "const D=require('better-sqlite3');const db=new D(':memory:');db.close();console.log('native dependency loaded')"
        if request['entry'] in PRIVATE_PG_ENTRIES or request['entry'] in DATA_LANES:
            # PostgreSQL-only bootstrap does not resolve or load SQLite JS or
            # its native ABI. Historical full-suite probes stay separate.
            native = ("const assert=require('node:assert/strict');"
                      "assert.equal(typeof require('pg').Client,'function');"
                      "console.log('PostgreSQL dependency loaded')")
        elif request['entry'] == 'full-suite':
            # Preserve the historical mixed lane's non-opening ABI probe.
            # The locked driver's resolver handles both shipped prebuilds and local builds.
            native = (
                "const assert=require('node:assert/strict');const path=require('node:path');"
                "assert.equal(typeof require('pg').Client,'function');"
                "assert.equal(typeof require('better-sqlite3'),'function');"
                "const root=path.dirname(require.resolve('better-sqlite3/package.json'));"
                "const binding=require(path.join(root,'lib','binding.js'));"
                "const addon=binding.getBinding();"
                "assert.equal(typeof addon.Database,'function');console.log('native dependency loaded')"
            )
        probes = [('node-version', [str(node), '--version']), ('native-dependency', [str(node), '-e', native])]
        if request['entry'] == 'full-suite':
            probes += [(name, [report['paths'][name]['path'], '--version']) for name in ('npm', 'pg_dump', 'pg_restore', 'psql')]
        if request['entry'] in PRIVATE_PG_ENTRIES:
            probes += [(name, [report['paths'][name]['path'], '--version']) for name in PG_PROGRAMS]
        for label, argv in probes:
            item = {'label': label, 'argv': argv}
            try:
                completed = subprocess.run(argv, cwd=stage / WORKSPACE, env=environment, stdin=subprocess.DEVNULL,
                                           text=True, capture_output=True, timeout=5)
                item.update(exit_code=completed.returncode, stdout=completed.stdout[-2048:], stderr=completed.stderr[-2048:])
                if completed.returncode:
                    errors.append('probe_failed:' + label)
                if request['entry'] in PRIVATE_PG_ENTRIES and label in PG_PROGRAMS and not re.search(r'\(PostgreSQL\) 16\.15(?:\s|$)', completed.stdout):
                    errors.append('private_pg_version_changed:' + label)
            except (OSError, subprocess.TimeoutExpired) as error:
                item.update(error=type(error).__name__, errno=getattr(error, 'errno', None))
                errors.append('probe_failed:' + label)
            report['probes'].append(item)
    report.update(status='BLOCKED' if errors else 'PASS', errors=errors)
    return report


def output_directory(base, relative=Path('.')):
    """Check existing components before creating a child; never follow an output symlink."""
    real_directory(base)
    current = base
    for part in relative.parts:
        if part in ('.', '..') or Path(part).is_absolute():
            raise IsolationError('Invalid relative output directory')
        current = current / part
        if current.exists() or current.is_symlink():
            real_directory(current)
        else:
            current.mkdir(mode=0o700)
    return current


def tool(argv, cwd=None, timeout=30):
    result = subprocess.run(argv, cwd=cwd, env={'PATH': SYSTEM_PATH, 'LC_ALL': 'C'},
                            text=True, capture_output=True, timeout=timeout)
    if result.returncode:
        raise IsolationError(f'{Path(argv[0]).name} exit {result.returncode}: {result.stderr[-2048:]}')
    return result.stdout.strip()


def identity_record():
    fields = dict(line.split(':', 1) for line in Path('/proc/self/status').read_text().splitlines() if ':' in line)
    return {'pid': os.getpid(), 'uid': list(map(int, fields['Uid'].split())),
            'gid': list(map(int, fields['Gid'].split())), 'groups': list(map(int, fields['Groups'].split())),
            'capabilities': {key: fields[key].strip() for key in CAP_FIELDS},
            'no_new_privs': int(fields['NoNewPrivs']), 'pid_namespace': os.readlink('/proc/self/ns/pid')}


def assert_identity(actual, uid, gid, namespace):
    if uid <= 0 or gid <= 0 or actual['uid'] != [uid] * 4 or actual['gid'] != [gid] * 4 or \
       actual['groups'] != [] or actual['no_new_privs'] != 1 or actual['pid_namespace'] != namespace or \
       any(int(actual['capabilities'][key], 16) != 0 for key in CAP_FIELDS):
        raise IsolationError('Actual child identity/capabilities/groups/NNP/PID namespace do not match')


def run_command(argv, cwd, env, timeout=900, grace=5):
    """Keep the actual exit status; only signal/reap the child group we created."""
    started, received = time.monotonic(), []
    old_handlers = {}
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        old_handlers[sig] = signal.signal(sig, lambda number, frame: received.append(number))
    proc, timed_out = None, False
    try:
        proc = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL, start_new_session=True)
        while proc.poll() is None:
            timed_out = time.monotonic() - started >= timeout
            if received or timed_out:
                os.killpg(proc.pid, signal.SIGTERM)
                try:
                    proc.wait(timeout=grace)
                except subprocess.TimeoutExpired:
                    os.killpg(proc.pid, signal.SIGKILL)
                break
            time.sleep(0.05)
        proc.wait(timeout=max(1, grace))
        return {'pid': proc.pid, 'returncode': proc.returncode, 'timed_out': timed_out,
                'signal': received[0] if received else None, 'reaped': True,
                'elapsed_seconds': time.monotonic() - started}
    finally:
        if proc is not None and proc.poll() is None:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait(timeout=5)
        for sig, handler in old_handlers.items():
            signal.signal(sig, handler)


def result_code(command_exit, errors):
    if command_exit is None:
        return 1
    code = 128 - command_exit if command_exit < 0 else command_exit
    return code if code else int(bool(errors))


def safe_extract(archive, destination):
    if archive.stat().st_size > MAX_ARCHIVE:
        raise IsolationError('CI archive exceeds the 2 GiB transport bound')
    try:
        with tarfile.open(archive, 'r') as tar:
            members = tar.getmembers()
            if len(members) > 200000 or sum(member.size for member in members) > MAX_ARCHIVE:
                raise IsolationError('CI archive exceeds the finite extraction bound')
            for member in members:
                path = Path(member.name)
                if path.is_absolute() or '..' in path.parts or '.git' in path.parts or \
                   not (member.isfile() or member.isdir() or member.issym() or member.islnk()):
                    raise IsolationError('Unsafe CI archive member')
                tarfile.data_filter(member, str(destination))
            tar.extractall(destination, members=members, filter='data')
    except (tarfile.TarError, ValueError) as error:
        raise IsolationError(f'Unsafe or incomplete CI archive: {error}') from error


def verify_source_archive(archive, source):
    """Prove the credential-free export contains every tracked blob of this HEAD."""
    entries = tool(['git', 'ls-tree', '-r', '-z', '--full-tree', 'HEAD'], source).split('\0')
    expected = {}
    for entry in filter(None, entries):
        metadata, name = entry.split('\t', 1)
        mode, kind, blob = metadata.split()
        if kind != 'blob':
            raise IsolationError('A gitlink needs an explicit source snapshot contract')
        expected[name] = (mode, blob)
    observed = {}
    with tarfile.open(archive, 'r') as tar:
        for member in tar:
            if member.isdir():
                continue
            if member.issym():
                data, mode = member.linkname.encode(), '120000'
            elif member.isfile():
                data = tar.extractfile(member).read()
                mode = '100755' if member.mode & 0o111 else '100644'
            else:
                raise IsolationError('Unexpected exact-source archive member')
            blob = hashlib.sha1(b'blob ' + str(len(data)).encode() + b'\0' + data).hexdigest()
            observed[member.name] = (mode, blob)
    if observed != expected:
        raise IsolationError('Source archive differs from the complete tracked HEAD tree')
    return {'tracked_blobs': len(expected), 'all_blob_ids_and_modes_match': True}


def archive_artifacts(workspace, archive, uid):
    output, count, total = workspace / '.agent-output', 0, 0
    with tarfile.open(archive, 'w', dereference=False) as tar:
        if not output.exists() and not output.is_symlink():
            return {'files': 0, 'bytes': 0}
        real_directory(output)
        for directory, dirs, files in os.walk(output, followlinks=False):
            for name in sorted(dirs + files):
                path = Path(directory) / name
                info = path.lstat()
                if info.st_uid != uid or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)) or \
                   (stat.S_ISREG(info.st_mode) and info.st_nlink != 1):
                    raise IsolationError('Artifact links, special files, or foreign ownership are retained, not followed')
                if stat.S_ISDIR(info.st_mode):
                    continue
                count, total = count + 1, total + info.st_size
                if count > 100000 or total > MAX_ARCHIVE:
                    raise IsolationError('Artifact collection exceeded its finite bound')
                tar.add(path, arcname=str(path.relative_to(output)), recursive=False)
    return {'files': count, 'bytes': total}


def merge_artifacts(archive, source, history):
    """Nonroot import; retain old differing bytes and the original relative paths."""
    history.mkdir(parents=True, exist_ok=True, mode=0o700)
    output = source / '.agent-output'
    output.mkdir(exist_ok=True, mode=0o700)
    real_directory(output)
    with tempfile.TemporaryDirectory(prefix='collect-', dir=history.parent) as temporary:
        extracted = Path(temporary)
        safe_extract(archive, extracted)
        for path in sorted(extracted.rglob('*')):
            if path.is_dir() and not path.is_symlink():
                continue
            if not path.is_file() or path.is_symlink() or path.stat().st_nlink != 1:
                raise IsolationError('Collected artifact is not an independent regular file')
            relative = path.relative_to(extracted)
            destination = output / relative
            output_directory(output, relative.parent)
            if destination.exists() or destination.is_symlink():
                old = destination.lstat()
                if not stat.S_ISREG(old.st_mode) or old.st_nlink != 1:
                    raise IsolationError('Existing artifact target is not a regular owned file')
                if digest(destination) == digest(path):
                    continue
                prior = history / relative
                output_directory(history, relative.parent)
                if prior.exists():
                    if digest(prior) != digest(destination):
                        prior = prior.with_name(prior.name + '.' + digest(destination)[:12])
                shutil.copyfile(destination, prior, follow_symlinks=False)
            temporary_file = destination.with_name(destination.name + '.' + secrets.token_hex(6))
            shutil.copyfile(path, temporary_file, follow_symlinks=False)
            os.chmod(temporary_file, 0o600)
            os.replace(temporary_file, destination)


def process_rows(uid):
    rows = []
    for path in Path('/proc').iterdir():
        if not path.name.isdecimal():
            continue
        try:
            fields = dict(line.split(':', 1) for line in (path / 'status').read_text().splitlines() if ':' in line)
            uids = list(map(int, fields['Uid'].split()))
            if uid not in uids:
                continue
            tail = (path / 'stat').read_text().rsplit(') ', 1)[1].split()
            rows.append({'pid': int(path.name), 'start_ticks': tail[19], 'state': fields['State'].strip(),
                         'stat_state': tail[0], 'ppid': int(tail[1]), 'uids': uids})
        except (FileNotFoundError, ProcessLookupError):
            pass
    return rows


def zombie(row):
    # Do not treat a changing /proc observation as proof of a terminated child.
    return row['state'].split()[0] == 'Z' and row['stat_state'] == 'Z'


def owned_pidfd(uid, expected):
    fd = os.pidfd_open(expected['pid'])
    try:
        current = next((row for row in process_rows(uid) if row['pid'] == expected['pid']), None)
        if current is None or current['start_ticks'] != expected['start_ticks'] or \
           current['uids'] != [uid] * 4 or expected['uids'] != [uid] * 4:
            raise IsolationError('Owned process identity changed; do not signal or wait')
        return fd, current
    except BaseException:
        os.close(fd)
        raise


def reap_owned_fd(uid, fd, current):
    """Peek before consuming: a Z label or successful signal is not a reap."""
    def fields(value):
        return {name: getattr(value, name) for name in ('si_pid', 'si_uid', 'si_signo', 'si_code', 'si_status')}

    try:
        peek = os.waitid(os.P_PIDFD, fd, os.WEXITED | os.WNOHANG | os.WNOWAIT)
        if peek is None or peek.si_pid != current['pid'] or peek.si_uid != uid or \
           peek.si_signo != signal.SIGCHLD or peek.si_code not in (os.CLD_EXITED, os.CLD_KILLED, os.CLD_DUMPED):
            raise IsolationError('Owned child wait identity or terminal status is unproven')
        consumed = os.waitid(os.P_PIDFD, fd, os.WEXITED | os.WNOHANG)
        if consumed is None or fields(consumed) != fields(peek):
            raise IsolationError('Owned child wait consumption did not match its terminal peek')
        return {'process': current, 'peek': fields(peek), 'consumed': fields(consumed)}
    except ChildProcessError as error:
        raise IsolationError('Owned child has no waitable status; reap is unproven') from error


def reap_owned_process(uid, expected):
    fd, current = owned_pidfd(uid, expected)
    try:
        return reap_owned_fd(uid, fd, current)
    finally:
        os.close(fd)


def stop_owned_processes(uid):
    """Stop the verified new UID; certify only actual, already-terminal reaps."""
    receipt = {'initial': process_rows(uid), 'reaped': [], 'signals': [],
               'remaining': [], 'errors': [], 'reap_only': False}
    reported, attempted = set(), set()

    def failure(row, error):
        message = f"PID {row['pid']} / start {row['start_ticks']}: {error}"
        if message not in reported:
            reported.add(message)
            receipt['errors'].append(message)

    def reap_zombies(rows):
        for row in rows:
            identity = (row['pid'], row['start_ticks'])
            if zombie(row) and identity not in attempted:
                attempted.add(identity)
                try:
                    receipt['reaped'].append(reap_owned_process(uid, row))
                except (OSError, IsolationError) as error:
                    failure(row, error)

    def finish(rows):
        receipt['remaining'] = rows
        proven = {(item['process']['pid'], item['process']['start_ticks']) for item in receipt['reaped']}
        receipt['reap_only'] = not rows and not receipt['errors'] and not receipt['signals'] and \
            all(zombie(row) and (row['pid'], row['start_ticks']) in proven for row in receipt['initial'])
        return receipt

    # The subreaper owns this work: perform and record wait before considering signals.
    reap_zombies(receipt['initial'])
    rows = process_rows(uid)
    if not rows or all(zombie(row) and (row['pid'], row['start_ticks']) in attempted for row in rows):
        return finish(rows)  # Unreapable terminal records remain a failure, without futile signals.
    for sig, seconds in ((signal.SIGTERM, 3), (signal.SIGKILL, 3)):
        for row in process_rows(uid):
            if zombie(row):
                reap_zombies([row])
                continue
            try:
                fd, current = owned_pidfd(uid, row)
                try:
                    if zombie(current):
                        attempted.add((current['pid'], current['start_ticks']))
                        receipt['reaped'].append(reap_owned_fd(uid, fd, current))
                    else:
                        attempt = {'process': current, 'signal': int(sig), 'result': 'requested'}
                        receipt['signals'].append(attempt)
                        signal.pidfd_send_signal(fd, sig)
                        attempt['result'] = 'sent'  # Receipt of exit still requires a separate wait.
                finally:
                    os.close(fd)
            except (OSError, IsolationError) as error:
                failure(row, error)
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            reap_zombies(process_rows(uid))
            rows = process_rows(uid)
            if not rows or all(zombie(row) and (row['pid'], row['start_ticks']) in attempted for row in rows):
                return finish(rows)
            if any(zombie(row) and (row['pid'], row['start_ticks']) not in attempted for row in rows):
                continue  # A later snapshot first saw this exit: reap it without adding a wait.
            time.sleep(0.05)
    # A terminal child first seen at the final boundary still gets one nonblocking
    # attempt. Already unproven identities are never retried to manufacture proof.
    reap_zombies(process_rows(uid))
    return finish(process_rows(uid))


def account_record(name):
    try:
        return pwd.getpwnam(name)
    except KeyError:
        return None


def group_record(name):
    try:
        return grp.getgrnam(name)
    except KeyError:
        return None


def verify_marker(stage, request, state):
    real_directory(stage)
    info = stage.stat()
    if [info.st_dev, info.st_ino] != request['directory_identity'] or state['token'] != request['token'] or \
       state['stage'] != str(stage) or state['name'] != request['name']:
        raise IsolationError('CI marker or directory identity changed; preserve unknown resources')


def cleanup_owned(stage, request, state):
    verify_marker(stage, request, state)
    if state.get('cleanup_complete'):
        return state['cleanup']
    result = {'remaining_processes': [], 'removed_paths': [], 'account_removed': False, 'group_removed': False}
    account, group = account_record(state['name']), group_record(state['name'])
    if account:
        if account.pw_uid != state.get('uid') or account.pw_gid != state.get('gid') or \
           account.pw_dir != str(stage / 'home') or account.pw_gecos != 'boardroom-ci-' + request['token']:
            raise IsolationError('New account ownership no longer matches this job')
        result['process_cleanup'] = stop_owned_processes(account.pw_uid)
        result['remaining_processes'] = result['process_cleanup']['remaining']
        if result['remaining_processes'] or result['process_cleanup']['errors']:
            raise IsolationError('Owned process cleanup is unproven; preserve account and workspace')
    elif state.get('uid') and process_rows(state['uid']):
        raise IsolationError('Account missing but UID has processes; preserve unknown ownership')
    for line in Path('/proc/self/mountinfo').read_text().splitlines():
        mountpoint = line.split()[4]
        if mountpoint == str(stage) or mountpoint.startswith(str(stage) + '/'):
            raise IsolationError('Unexpected mount under owned CI directory; do not recursively delete')
    for name, expected in state.get('owned_directories', {}).items():
        path = stage / name
        if not path.exists() and not path.is_symlink():
            continue
        info = path.lstat()
        if not stat.S_ISDIR(info.st_mode) or [info.st_dev, info.st_ino] != expected:
            raise IsolationError('Owned resource identity changed; preserve it')
        if not shutil.rmtree.avoids_symlink_attacks:
            raise IsolationError('Platform lacks safe fd-relative directory cleanup')
        shutil.rmtree(path)
        result['removed_paths'].append(name)
    if account:
        tool(['/usr/sbin/userdel', state['name']])  # Never -r/-f; only the verified new account.
    result['account_removed'] = account_record(state['name']) is None
    group = group_record(state['name'])  # userdel may already remove its now-empty private group.
    if group:
        if group.gr_gid != state.get('gid') or group.gr_mem:
            raise IsolationError('New group ownership changed')
        tool(['/usr/sbin/groupdel', state['name']])
    result['group_removed'] = group_record(state['name']) is None
    if not result['account_removed'] or not result['group_removed']:
        raise IsolationError('Owned account/group removal did not complete')
    state.update(cleanup_complete=True, cleanup=result)
    write_json(stage / 'state.json', state)
    return result


def child(stage):
    context = read_json(stage / 'child.json')
    request, uid, gid = context['request'], context['uid'], context['gid']
    require_active_entry(request['entry'])
    actual = identity_record()
    assert_identity(actual, uid, gid, request['pid_namespace'])
    if os.stat('/proc/' + str(context['supervisor_pid'])).st_uid != 0:
        raise IsolationError('Root supervisor must remain visible in the same complete /proc')
    workspace = real_directory(stage / WORKSPACE)
    for name in ('work', str(WORKSPACE), 'home', 'tmp', 'npm-cache'):
        info = (stage / name).stat()
        if (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) != (uid, gid, 0o700):
            raise IsolationError('Private work/home/temp/cache ownership is incorrect')
    os.umask(0o077)
    actual.update(candidate=request['head'], tree=request['tree'], entry=request['entry'],
                  cwd=str(workspace), complete_proc=True, supervisor_visible=True,
                  node=request['node'], node_sha256=request['node_sha256'],
                  kernel=os.uname().release, architecture=os.uname().machine)
    if request['entry'] in C1_ENTRIES:
        boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
        if boot != request.get('c1_boot_id') or not re.fullmatch(r'[0-9a-f-]{36}', boot):
            raise IsolationError('C1 hosted VM identity changed')
        actual.update(boot_id=boot, scope='PARTIAL_PG')
    if request['entry'] in CANDIDATE_ENTRIES:
        actual.update(controller_sha=request['candidate_admission']['controller_sha'],
                      subject_sha=request['head'], subject_tree=request['tree'])
    write_json(workspace / '.agent-output/linux-ci-isolation' / request['entry'] / 'child-identity.json', actual)
    bootstrap = verify_child_bootstrap(request, stage)
    write_json(workspace / '.agent-output/linux-ci-isolation' / request['entry'] / 'bootstrap-access.json', bootstrap)
    if bootstrap['status'] != 'PASS':
        raise IsolationError('Nonroot bootstrap setup blocked: ' + ', '.join(bootstrap['errors']))
    os.chdir(workspace)
    os.execve('/bin/bash', ['bash', '--noprofile', '--norc', '-e', '-o', 'pipefail', '-c',
                          command_for(request['entry'], request.get('partition'))], child_environment(request, stage))


def supervise(stage, cleanup_only=False):
    if os.getuid() != 0 or not sys.platform.startswith('linux'):
        raise IsolationError('Only the marked hosted supervisor may initialize/clean an account')
    request = read_json(stage / 'request.json')
    if not cleanup_only:
        require_active_entry(request['entry'])
    if request['runner_uid'] <= 0 or request['runner_gid'] <= 0 or request['entry'] not in ENTRIES or \
       not re.fullmatch(r'[0-9a-f]{32}', request['token']) or request['name'] != job_name(request['run_id'], request['attempt'], request['entry']):
        raise IsolationError('Invalid job-owned request')
    validate_stage_parent()
    if stage != stage_directory(request['run_id'], request['attempt'], request['entry']):
        raise IsolationError('Request is outside the exact job/entry directory')
    if int(os.environ.get('SUDO_UID', '-1')) != request['runner_uid'] or \
       int(os.environ.get('SUDO_GID', '-1')) != request['runner_gid']:
        raise IsolationError('Supervisor must originate from this request runner')
    state_path = stage / 'state.json'
    if state_path.exists():
        if state_path.stat().st_uid != 0:
            raise IsolationError('Root state is not root-owned')
        state = read_json(state_path)
    else:
        state = {'stage': str(stage), 'token': request['token'], 'name': request['name'],
                 'owned_directories': {}, 'cleanup_complete': False}
        verify_marker(stage, request, state)
        if stage.stat().st_uid != request['runner_uid']:
            raise IsolationError('Uninitialized directory is not owned by the runner')
        os.chown(stage, 0, 0)
        os.chmod(stage, 0o711)
        os.chown(stage / 'request.json', 0, 0)
        write_json(state_path, state)
    verify_marker(stage, request, state)
    report = {'entry': request['entry'], 'candidate': request['head'], 'tree': request['tree'],
              'partition': validated_partition(request['entry'], request.get('partition')),
              'command': command_for(request['entry'], request.get('partition')), 'command_exit': None, 'errors': [],
              'archives': request['archives'], 'protected_sha256': request['protected_sha256'],
              'source_snapshot': request.get('source_snapshot'),
              'private_pg_tools': request.get('pg_tools'),
              'cleanup_only': cleanup_only, 'setup_complete': False, 'product_entry_status': 'NOT_RUN'}
    if request['entry'] in CANDIDATE_ENTRIES:
        report['candidate_admission'] = request.get('candidate_admission')
        report['candidate_diff_paths'] = request.get('candidate_diff_paths')
    if (stage / 'result.json').exists():
        report = read_json(stage / 'result.json')
    try:
        if not cleanup_only:
            if request['entry'] in CANDIDATE_ENTRIES:
                admission = request.get('candidate_admission')
                paths = request.get('candidate_diff_paths')
                if not isinstance(admission, dict) or admission.get('preset') != request['entry'] or \
                   admission.get('subject_sha') != request['head'] or admission.get('subject_tree') != request['tree'] or \
                   admission.get('run_id') != int(request['run_id']) or admission.get('run_attempt') != int(request['attempt']) or \
                   not isinstance(paths, list) or not paths or not set(paths) <= CANDIDATE_DIFF_ALLOWLIST[request['entry']]:
                    raise IsolationError('Candidate transport admission/provenance mismatch')
                native_sha = request.get('candidate_native_sha256')
                if not isinstance(native_sha, str) or not re.fullmatch(r'[0-9a-f]{64}', native_sha):
                    raise IsolationError('Missing trusted candidate native fingerprint')
            expected_archives = {'source.tar', 'dependencies.tar'} | ({'pg-tools.tar'} if request['entry'] in PRIVATE_PG_ENTRIES else set())
            if set(request['archives']) != expected_archives or \
               set(request['protected_sha256']) != set(data_protected(request['entry'])):
                raise IsolationError('Only the exact source/dependency archives and candidate fingerprints are allowed')
            if 'uid' in state or account_record(state['name']) or group_record(state['name']):
                raise IsolationError('Entry resources already exist; do not rerun a product command')
            if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
                raise IsolationError('Cannot reap this supervisor\'s orphaned descendants')
            for _ in range(64):
                uid = 40000 + secrets.randbelow(20000)
                try:
                    pwd.getpwuid(uid)
                    continue
                except KeyError:
                    pass
                try:
                    grp.getgrgid(uid)
                    continue
                except KeyError:
                    pass
                if not process_rows(uid):
                    break
            else:
                raise IsolationError('No unused bounded CI UID/GID candidate')
            state.update(uid=uid, gid=uid)
            write_json(state_path, state)
            tool(['/usr/sbin/groupadd', '--gid', str(uid), state['name']])
            # Shadow skips mail creation for --system. CREATE_MAIL_SPOOL is not
            # a login.defs -K key; the explicit, newly allocated UID stays nonroot.
            tool(['/usr/sbin/useradd', '--system', '--uid', str(uid), '--gid', str(uid), '--no-user-group',
                  '--no-create-home', '--no-log-init',
                  '--home-dir', str(stage / 'home'), '--shell', '/usr/sbin/nologin',
                  '--comment', 'boardroom-ci-' + request['token'], state['name']])
            for name in ('work', 'home', 'tmp', 'npm-cache'):
                path = stage / name
                path.mkdir(mode=0o700)
                info = path.stat()
                state['owned_directories'][name] = [info.st_dev, info.st_ino]
                write_json(state_path, state)
            workspace = stage / WORKSPACE
            workspace.mkdir(mode=0o700)
            for name, expected in request['archives'].items():
                archive = stage / name
                if digest(archive) != expected:
                    raise IsolationError('Source/dependency transport hash changed')
                if name == 'pg-tools.tar':
                    extract_pg_tools(archive, workspace, request['pg_tools'])
                else:
                    safe_extract(archive, workspace)
            if request['entry'] in DATA_LANES and any((workspace / name).exists() or (workspace / name).is_symlink()
                                                        for name in ('build', 'dist', str(PG_TOOLS))):
                raise IsolationError('Fixed data requires dependency-only staging, no native tools or web build')
            report['pg_dependency_audit'] = pg_dependency_receipt(workspace)
            if report['pg_dependency_audit'] != request.get('pg_dependency_audit'):
                raise IsolationError('Staged dependency identity changed')
            for directory, dirs, files in os.walk(workspace, followlinks=False):
                for name in dirs + files:
                    os.chown(Path(directory) / name, uid, uid, follow_symlinks=False)
            for name in state['owned_directories']:
                os.chown(stage / name, uid, uid)
                os.chmod(stage / name, 0o700)
            os.chown(workspace, uid, uid)
            os.chmod(workspace, 0o700)
            # Private dependency bytes are copies, never links into writable shared node_modules.
            for name, expected in request['protected_sha256'].items():
                if digest(workspace / name) != expected:
                    raise IsolationError('Exact candidate source fingerprint mismatch')
            if request['entry'] in CANDIDATE_ENTRIES:
                candidate_native_digest(workspace, uid, request['candidate_native_sha256'])
            shutil.copyfile(__file__, stage / 'launcher.py')
            os.chmod(stage / 'launcher.py', 0o444)
            write_json(stage / 'child.json', {'request': request, 'uid': uid, 'gid': uid,
                                            'supervisor_pid': os.getpid()})
            os.chmod(stage / 'child.json', 0o444)
            report['identity'] = {'uid': uid, 'gid': uid, 'name': state['name'], 'private_mode': '0700'}
            report['bootstrap_paths_root_observation'] = path_diagnostics(bootstrap_targets(request, stage))
            report['transport_paths_root_observation'] = path_diagnostics({
                'runner_temp_unused_by_child': (Path(request['runner_temp']), os.X_OK),
                'source_unused_by_child': (Path(request['source']), os.X_OK)})
            argv = ['/usr/bin/setpriv', '--reuid=' + str(uid), '--regid=' + str(uid), '--clear-groups',
                    '--inh-caps=-all', '--ambient-caps=-all', '--bounding-set=-all', '--no-new-privs',
                    '/usr/bin/python3', '-I', str(stage / 'launcher.py'), '--child', str(stage)]
            report['execution'] = run_command(argv, stage, {'PATH': SYSTEM_PATH},
                                              timeout=(MEMORY_SECONDS if request['entry'] in DATA_LANES else
                                                       CANDIDATE_REGRESSION_SECONDS if request['entry'] == CANDIDATE_REGRESSION
                                                       else (FULL_SUITE_SECONDS if request.get('partition')
                                                             else UNPARTITIONED_FULL_SUITE_SECONDS)
                                                       if request['entry'] == 'full-suite' else 900))
            execution = report['execution']
            report['command_exit'] = 124 if execution['timed_out'] else execution['returncode']
            if execution['signal'] and report['command_exit'] == 0:
                report['command_exit'] = 128 + execution['signal']
            access_receipt = workspace / '.agent-output/linux-ci-isolation' / request['entry'] / 'bootstrap-access.json'
            if access_receipt.exists() and access_receipt.stat().st_uid == uid:
                bootstrap = read_json(access_receipt)
                report['setup_complete'] = bootstrap.get('status') == 'PASS' and bootstrap.get('observer_uid') == uid and \
                    bootstrap.get('candidate') == request['head'] and bootstrap.get('tree') == request['tree']
                report['product_entry_status'] = 'exec_attempted' if report['setup_complete'] else 'NOT_RUN'
    except Exception as error:
        report['errors'].append(str(error))
    finally:
        # Root stops only the verified new UID, then reads independent regular artifacts.
        try:
            account = account_record(state['name'])
            if account and account.pw_uid == state.get('uid') and account.pw_gecos == 'boardroom-ci-' + request['token']:
                process_cleanup = stop_owned_processes(account.pw_uid)
                report.setdefault('process_cleanup_observations', []).append(process_cleanup)
                if not process_cleanup['reap_only']:
                    report['errors'].append('Command left active or unproven owned processes; see cleanup observations')
        except Exception as error:
            report['errors'].append('process cleanup: ' + str(error))
        try:
            if (stage / WORKSPACE).exists() and 'uid' in state:
                if process_rows(state['uid']):
                    raise IsolationError('Do not collect mutable artifacts while owned processes remain')
                if request['entry'] in CANDIDATE_ENTRIES and not cleanup_only:
                    try:
                        report['candidate_guard'] = candidate_guard_receipts(stage / WORKSPACE, request, state['uid'])
                    except Exception as error:
                        report['errors'].append('candidate guard: ' + str(error))
                if request['entry'] in CANDIDATE_ENTRIES and not cleanup_only:
                    try:
                        report['candidate_tap'] = candidate_tap_receipts(stage / WORKSPACE, request['entry'], state['uid'])
                    except Exception as error:
                        report['errors'].append('candidate TAP: ' + str(error))
                if request['entry'] in DATA_LANES and not cleanup_only:
                    try:
                        if pg_dependency_receipt(stage / WORKSPACE) != request.get('pg_dependency_audit'):
                            raise IsolationError('Fixed data staged dependencies changed after test')
                        for name, expected in request['protected_sha256'].items():
                            if digest(stage / WORKSPACE / name) != expected:
                                raise IsolationError('Fixed data protected source changed after test')
                        if any((stage / WORKSPACE / name).exists() or (stage / WORKSPACE / name).is_symlink()
                               for name in ('build', 'dist', str(PG_TOOLS))):
                            raise IsolationError('Fixed data unexpected build or native tools after test')
                        report[DATA_LANES[request['entry']]['key'] + '_data'] = data_receipts(request['entry'], stage / WORKSPACE, request, state['uid'])
                    except Exception as error:
                        report['errors'].append('fixed data evidence: ' + str(error))
                if request['entry'] in C1_ENTRIES and not cleanup_only:
                    try:
                        report['c1'] = c1_receipts(stage / WORKSPACE, request, state['uid'])
                    except Exception as error:
                        report['errors'].append('C1 evidence: ' + str(error))
                report['artifacts'] = archive_artifacts(stage / WORKSPACE, stage / 'artifacts.tar', state['uid'])
        except Exception as error:
            report['errors'].append('artifact collection: ' + str(error))
        finally:
            if (stage / 'artifacts.tar').exists():
                os.chown(stage / 'artifacts.tar', request['runner_uid'], request['runner_gid'])
                os.chmod(stage / 'artifacts.tar', 0o600)
        try:
            report['cleanup'] = cleanup_owned(stage, request, state)
        except Exception as error:
            report['errors'].append('resource cleanup: ' + str(error))
        report['cleanup_complete'] = state.get('cleanup_complete', False)
        report['exit_code'] = result_code(report['command_exit'], report['errors'])
        write_json(stage / 'result.json', report, (request['runner_uid'], request['runner_gid']))
        if report['cleanup_complete']:
            os.chown(stage, request['runner_uid'], request['runner_gid'])
            os.chmod(stage, 0o700)
    return report['exit_code']


def stage_name(run_id, attempt, entry):
    return f'boardroom-linux-{run_id}-{attempt}-{entry}'


def job_name(run_id, attempt, entry):
    return 'brci' + hashlib.sha256(f'{run_id}/{attempt}/database-tests/{entry}'.encode()).hexdigest()[:16]


def candidate_diff_paths(entry, raw):
    if entry not in CANDIDATE_ENTRIES or not raw or not raw.endswith('\0'):
        raise IsolationError('Candidate requires a nonempty exact test-only raw diff')
    pieces = raw[:-1].split('\0')
    if len(pieces) % 2:
        raise IsolationError('Unexpected raw candidate diff records')
    paths = []
    for metadata, path in zip(pieces[::2], pieces[1::2]):
        match = re.fullmatch(r':([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([AM])', metadata)
        if not match or path not in CANDIDATE_DIFF_ALLOWLIST[entry] or path in paths:
            raise IsolationError('Candidate diff is outside its fixed test-only scope')
        old_mode, new_mode, old_blob, new_blob, status = match.groups()
        if new_mode != '100644' or new_blob == '0' * 40 or (
                status == 'M' and (old_mode != '100644' or old_blob == '0' * 40 or old_blob == new_blob)) or (
                status == 'A' and (old_mode != '000000' or old_blob != '0' * 40)):
            raise IsolationError('Candidate diff must add/modify ordinary non-executable files only')
        paths.append(path)
    return sorted(paths)


def candidate_tap_summary(text, minimum):
    """Validate Node's actual nested TAP records against its terminal totals.

    This is a completeness check for the fixed owner-reviewed test command,
    not a malicious test-code sandbox or a claim that forged TAP is impossible.
    Node counts suites separately; nested t.test parents are tests themselves.
    """
    pattern = (r'^# tests ([0-9]+)\n# suites ([0-9]+)\n# pass ([0-9]+)\n# fail ([0-9]+)\n'
               r'# cancelled ([0-9]+)\n# skipped ([0-9]+)\n# todo ([0-9]+)\n'
               r'# duration_ms [0-9]+(?:\.[0-9]+)?\n?\Z')
    match = re.search(pattern, text, re.M)
    header = 'TAP version 13\n'
    if not text.startswith(header) or text.count('\n# tests ') != 1 or not match:
        raise IsolationError('Missing or ambiguous terminal TAP summary')
    counts = dict(zip(('tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo'),
                      map(int, match.groups())))
    if counts['tests'] < minimum or counts['pass'] != counts['tests'] or any(
            counts[key] for key in ('fail', 'cancelled', 'skipped', 'todo')):
        raise IsolationError('Candidate TAP requires complete nonzero passes without failure/skip/todo')
    body = text[len(header):match.start()]
    if not body.endswith('\n'):
        raise IsolationError('Missing TAP result body')
    lines = body[:-1].split('\n')

    def reject():
        raise IsolationError('Missing, failed, inconsistent or malformed actual TAP result records')

    def group(index, depth):
        if depth > 128:
            reject()
        indent = '    ' * depth
        diagnostic = indent + '  '
        ordinal, tests, suites = 0, 0, 0
        while index < len(lines):
            line = lines[index]
            plan = re.fullmatch(re.escape(indent) + r'1\.\.([1-9][0-9]*)', line)
            if plan:
                if ordinal != int(plan[1]):
                    reject()
                return index + 1, tests, suites
            marker = indent + '# Subtest: '
            if line.startswith(marker):
                title = line[len(marker):]
                if not title or re.search(r'\s+#\s*(?:skip|todo)\b', title, re.I):
                    reject()
                index += 1
                # A nested group, when emitted, has its own positive plan.
                if index < len(lines) and lines[index].startswith(indent + '    '):
                    index, nested_tests, nested_suites = group(index, depth + 1)
                    tests += nested_tests
                    suites += nested_suites
                ordinal += 1
                # Reject not-ok, skip/todo directives, duplicate/gapped result
                # numbers and result-less Subtest markers. The reporter escapes
                # literal '#' in titles, so exact equality preserves such names.
                if index >= len(lines) or lines[index] != f'{indent}ok {ordinal} - {title}':
                    reject()
                index += 1
                if index >= len(lines) or lines[index] != diagnostic + '---':
                    reject()
                index += 1
                kind, duration = None, False
                while index < len(lines) and lines[index] != diagnostic + '...':
                    field = lines[index]
                    if not duration and re.fullmatch(re.escape(diagnostic) +
                                                         r'duration_ms: [0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?', field):
                        duration = True
                    elif kind is None and field in (diagnostic + "type: 'test'", diagnostic + "type: 'suite'"):
                        kind = field.split("'")[1]
                    else:
                        reject()
                    index += 1
                if index >= len(lines) or not duration:
                    reject()
                index += 1
                if kind == 'suite':
                    suites += 1
                else:
                    tests += 1
            elif line.startswith(indent + '# ') or line == indent + '#':
                # Reporter comments/diagnostics are not test results. Malformed
                # Subtest markers are not silently treated as ordinary comments.
                if line.startswith(indent + '# Subtest:'):
                    reject()
                index += 1
            else:
                reject()
        reject()

    consumed, tests, suites = group(0, 0)
    if consumed != len(lines) or tests != counts['tests'] or suites != counts['suites']:
        reject()
    return counts


def candidate_guard_receipts(workspace, request, uid):
    guard_path = workspace / 'scripts/ci/candidate-pg-no-sqlite.cjs'
    if guard_path.resolve(strict=True) != guard_path or not guard_path.is_file() or \
       guard_path.lstat().st_nlink != 1 or digest(guard_path) != request['protected_sha256']['scripts/ci/candidate-pg-no-sqlite.cjs']:
        raise IsolationError('Candidate guard source identity changed')
    native_sha = request['candidate_native_sha256']
    candidate_native_digest(workspace, uid, native_sha)
    output = workspace / '.agent-output/linux-ci-isolation' / request['entry'] / 'candidate-guard'
    for directory in (workspace / '.agent-output', output.parents[1], output.parent, output):
        real_directory(directory)
        if directory.stat().st_uid != uid:
            raise IsolationError('Candidate guard directory not child-owned')
    def read(name, canary=False):
        fd = os.open(output / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != uid or
                    stat.S_IMODE(info.st_mode) != 0o600 or not 0 < info.st_size <= 1024 * 1024):
                raise IsolationError('Candidate guard file identity or size')
            with os.fdopen(fd, 'rb', closefd=False) as stream:
                payload = stream.read(1024 * 1024 + 1)
            if len(payload) != info.st_size:
                raise IsolationError('Candidate guard evidence bytes changed')
        finally:
            os.close(fd)
        text = payload.decode('ascii')
        rows = text.splitlines()
        if not text.endswith('\n') or not all(re.fullmatch(r'(startup|child|attempt):[1-9][0-9]{0,9}', row) for row in rows):
            raise IsolationError('Malformed candidate guard receipt')
        startup, children, attempts = set(), set(), 0
        for row in rows:
            kind, pid = row.split(':')
            if kind == 'startup':
                if pid in startup:
                    raise IsolationError('Duplicate guard startup')
                startup.add(pid)
            elif kind == 'child':
                if pid not in startup or pid in children:
                    raise IsolationError('Guard child without unique startup')
                children.add(pid)
            else:
                if pid not in startup:
                    raise IsolationError('Guard attempt without startup')
                attempts += 1
        if canary:
            if len(rows) != 2 or len(startup) != 1 or children or attempts != 1 or rows[1] != rows[0].replace('startup:', 'attempt:'):
                raise IsolationError('Candidate guard canary not observed')
        elif attempts or len(startup) < 2 or not children or len(startup - children) < 1:
            raise IsolationError('Candidate guard missing startup/child or observed attempt')
        return {'attempts': attempts, 'startups': len(startup), 'children': len(children),
                'bytes': len(payload), 'sha256': hashlib.sha256(payload).hexdigest()}
    canaries = {label: read('canary-' + label + '.log', True) for label in ('cjs', 'esm', 'native')}
    tests = {path: read(Path(path).name + '.log') for path in CANDIDATE_TESTS[request['entry']]}
    expected = {'canary-' + label + '.log' for label in canaries} | {Path(path).name + '.log' for path in tests}
    if {path.name for path in output.iterdir()} != expected:
        raise IsolationError('Unexpected candidate guard receipt file')
    return {'guard_sha256': request['protected_sha256']['scripts/ci/candidate-pg-no-sqlite.cjs'],
            'native_sha256': native_sha, 'canaries': canaries, 'tests': tests}


def candidate_tap_receipts(workspace, entry, uid):
    output = workspace / '.agent-output/linux-ci-isolation' / entry / 'candidate-tap'
    for directory in (workspace / '.agent-output', output.parents[1], output.parent, output):
        real_directory(directory)
        if directory.stat().st_uid != uid:
            raise IsolationError('Candidate TAP directory is not child-owned')
    rows = {}
    for path, minimum in CANDIDATE_TESTS[entry].items():
        log = output / (Path(path).name + '.tap')
        fd = os.open(log, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != uid or info.st_size > 32 * 1024 * 1024:
                raise IsolationError('Candidate TAP file is not an independent bounded child-owned file')
            with os.fdopen(fd, 'rb', closefd=False) as stream:
                payload = stream.read(32 * 1024 * 1024 + 1)
            if len(payload) != info.st_size:
                raise IsolationError('Candidate TAP byte count changed')
            rows[path] = candidate_tap_summary(payload.decode('utf-8'), minimum) | {
                'sha256': hashlib.sha256(payload).hexdigest(), 'bytes': len(payload)}
        finally:
            os.close(fd)
    return rows


def reader_guard_receipt(payload, name, canary):
    # Actual observed startup/launch/reap graph. No credential or IPC body.
    def reject():
        raise IsolationError('Invalid fixed Memory reader process graph')
    if not payload.endswith(b'\n'):
        reject()
    def valid_pid(value):
        return re.fullmatch(r'[1-9][0-9]{0,6}', value) and int(value) <= 4194304
    startup, launch, reaped, clean, attempts = {}, {}, {}, {}, []
    for line in payload.decode('ascii').splitlines():
        parts = line.split(':')
        if len(parts) < 3 or not valid_pid(parts[1]) or parts[2] not in ('runner','test','stdio','reader'):
            reject()
        kind, pid, role = parts[:3]
        if kind == 'startup' and len(parts) == 5 and pid not in startup and valid_pid(parts[3]) and re.fullmatch(r'[1-9][0-9]{0,19}', parts[4]):
            if role in ('reader','stdio') and parts[3] not in startup:
                reject()
            startup[pid] = (role, parts[3], parts[4])
        elif kind == 'attempt' and len(parts) == 3 and pid in startup and startup[pid][0] == role:
            attempts.append((pid, role))
        elif kind == 'clean' and len(parts) == 3 and pid in startup and startup[pid][0] == role:
            clean[pid] = clean.get(pid, 0) + 1
        elif kind in ('launch','reaped') and len(parts) == (5 if kind == 'launch' else 6):
            child_role, child = parts[3:5]
            target = launch if kind == 'launch' else reaped
            if (pid not in startup or startup[pid][0] != role or
                (kind == 'launch' and clean.get(pid, 0) <= sum(row[0] == pid for row in launch.values())) or
                (kind == 'reaped' and (child not in launch or child not in startup))):
                reject()
            if not valid_pid(child) or child in target or child_role not in ('stdio','reader') or (kind == 'reaped' and (parts[5] not in ('zero','SIGTERM','SIGKILL') or (child_role == 'stdio' and parts[5] != 'zero'))):
                reject()
            target[child] = (pid, role, child_role)
        else:
            reject()
    if any(pid == row[1] for pid,row in startup.items()):
        reject()
    if canary:
        if len(startup) != 1 or len(attempts) != 1 or attempts[0] != (next(iter(startup)), 'runner') or launch or reaped or clean:
            reject()
        return {'startups': 1, 'children': 0, 'attempts': 1}
    if re.fullmatch(r'(reader|runtime|stdio)-(before|after)\.log', name):
        if len(startup) != 1 or next(iter(startup.values()))[0] != 'runner' or attempts or launch or reaped or clean:
            reject()
        return {'startups': 1, 'children': 0, 'attempts': 0}
    expected_readers = {'memory-reader-postgres.test.ts.log': 6, 'memory-runtime-postgres.test.ts.log': 1, 'memory-stdio-postgres.test.ts.log': 1}.get(name)
    if expected_readers is None or attempts or launch != reaped:
        reject()
    by_role = {r: {pid for pid, row in startup.items() if row[0] == r} for r in ('runner','test','reader','stdio')}
    if by_role['runner'] or len(by_role['test']) != 1 or len(by_role['reader']) != expected_readers or len(by_role['stdio']) != (1 if name == 'memory-stdio-postgres.test.ts.log' else 0):
        reject()
    test = next(iter(by_role['test']))
    if startup[test][1] in startup or set(launch) != by_role['reader'] | by_role['stdio']:
        reject()
    expected_clean = {}
    for child, (parent, role, child_role) in launch.items():
        expected_parent = next(iter(by_role['stdio'])) if child_role == 'reader' and by_role['stdio'] else test
        if parent != expected_parent or startup[child][:2] != (child_role, parent) or startup[parent][0] != role or int(startup[child][2]) < int(startup[parent][2]):
            reject()
        expected_clean[parent] = expected_clean.get(parent, 0) + 1
    if clean != expected_clean:
        reject()
    return {'startups': len(startup), 'children': len(startup)-1, 'readers': expected_readers, 'attempts': 0}


def data_receipts(entry, workspace, request, uid):
    lane = DATA_LANES[entry]
    key = lane['key']
    if request.get('entry') != entry:
        raise IsolationError('Fixed data receipt entry mismatch')
    output = workspace / '.agent-output/linux-ci-isolation' / entry
    guard_source = lane.get('guard', MEMORY_GUARD)
    guard_path = workspace / guard_source
    if (guard_path.resolve(strict=True) != guard_path or not guard_path.is_file() or
        guard_path.lstat().st_nlink != 1 or digest(guard_path) != request['protected_sha256'][guard_source]):
        raise IsolationError('Fixed data guard source identity changed')
    guards, taps, services = output / 'guard', output / 'tap', output / 'service'
    for directory in (workspace / '.agent-output', output.parent, output, guards, taps, services):
        real_directory(directory)
        if directory.stat().st_uid != uid:
            raise IsolationError('Fixed data receipt directory ownership changed')

    def bounded(directory, name, limit):
        fd = os.open(directory / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != uid or
                stat.S_IMODE(info.st_mode) != 0o600 or not 0 < info.st_size <= limit):
                raise IsolationError('Fixed data receipt file identity or size')
            with os.fdopen(fd, 'rb', closefd=False) as stream:
                payload = stream.read(limit + 1)
            if len(payload) != info.st_size:
                raise IsolationError('Fixed data receipt evidence bytes changed')
        finally:
            os.close(fd)
        return payload, {'sha256': hashlib.sha256(payload).hexdigest(), 'bytes': len(payload)}

    def guard(name, canary):
        payload, receipt = bounded(guards, name, 65536)
        rows = payload.decode('ascii').splitlines()
        if entry == READER_ENTRY:
            return receipt | reader_guard_receipt(payload, name, canary)
        if not payload.endswith(b'\n') or not all(re.fullmatch(r'(startup|child|attempt):[1-9][0-9]{0,9}', row) for row in rows):
            raise IsolationError('Malformed Fixed data guard receipt')
        if canary:
            if len(rows) != 2 or not rows[0].startswith('startup:') or rows[1] != rows[0].replace('startup:', 'attempt:'):
                raise IsolationError('Fixed data canary did not intercept the exact negative')
            return receipt | {'startups': 1, 'children': 0, 'attempts': 1}
        # Each fixed --test invocation has exactly one parent and one actual
        # file child. Reject missing/extra contexts, attempts and reordered records.
        if (len(rows) != 3 or not rows[0].startswith('startup:') or not rows[1].startswith('startup:') or
            rows[0] == rows[1] or rows[2] != rows[1].replace('startup:', 'child:')):
            raise IsolationError('Fixed data actual file child evidence missing or unexpected guard attempt')
        return receipt | {'startups': 2, 'children': 1, 'attempts': 0}

    canaries = {label: guard('canary-' + label + '.log', True) for label in ('cjs', 'esm', 'native', 'child')}
    tests, readback = {}, {}
    for label, (path, count) in lane['groups'].items():
        base = Path(path).name
        payload, fingerprint = bounded(taps, base + '.tap', 1024 * 1024)
        result = candidate_tap_summary(payload.decode('utf-8'), count)
        if result['tests'] != count or result['suites'] != 0:
            raise IsolationError('Fixed data exact TAP count or suites mismatch')
        tests[path] = {'tap': result | fingerprint, 'guard': guard(base + '.log', False)}
        for boundary in ('before', 'after'):
            phase = label + '-' + boundary
            data, fingerprint = bounded(services, phase + '.json', 16384)
            def unique_object(pairs):
                value = {}
                for key, item in pairs:
                    if key in value:
                        raise IsolationError('Duplicate Fixed data service receipt field')
                    value[key] = item
                return value
            value = json.loads(data.decode('utf-8'), object_pairs_hook=unique_object)
            expected = {'phase': phase, 'status': 'PASS', 'systemIdentifier': request[key + '_service_id'],
                        'postmasterStartedAt': request[key + '_postmaster_started'], 'database': lane['database'],
                        'user': 'boardroom', 'version': '160016', 'autovacuum': 'off', 'fsync': 'on',
                        'prepared_max': '8', 'readonly': 'on', 'otherClients': 0, 'prepared': 0,
                        'databases': [lane['database'], 'postgres', 'template0', 'template1'],
                        'schemas': ['public'], 'roles': ['boardroom'], 'publicObjects': 0}
            if value != expected or any(type(value[k]) is not int for k in ('otherClients', 'prepared', 'publicObjects')):
                raise IsolationError('Fixed data exact service identity or cleanup failed')
            if entry == READER_ENTRY:
                fingerprint['guard'] = guard(phase + '.log', False)
            readback[phase] = fingerprint
    if ({p.name for p in guards.iterdir()} != {'canary-' + label + '.log' for label in canaries} |
            {Path(path).name + '.log' for path in tests} |
            ({phase + '.log' for phase in readback} if entry == READER_ENTRY else set()) or
        {p.name for p in taps.iterdir()} != {Path(path).name + '.tap' for path in tests} or
        {p.name for p in services.iterdir()} != {phase + '.json' for phase in readback}):
        raise IsolationError('Unexpected or missing Fixed data receipt file')
    return {'scope': entry, 'guard_sha256': request['protected_sha256'][guard_source],
            'canaries': canaries, 'tests': tests, 'service_readback': readback}


def memory_data_receipts(workspace, request, uid):
    return data_receipts(MEMORY_ENTRY, workspace, request, uid)


def verify_data_result(entry):
    lane = DATA_LANES[entry]
    key = lane['key']
    source, _, run_id, attempt = hosted_context(entry)
    if (tool(['git', 'rev-parse', 'HEAD'], source) != os.environ.get('GITHUB_SHA') or
        tool(['git', 'status', '--porcelain', '--untracked-files=no'], source) or
        any((source / name).exists() or (source / name).is_symlink() for name in ('build', 'dist', str(PG_TOOLS)))):
        raise IsolationError('Fixed data final trusted source mismatch')
    output = source / '.agent-output/linux-ci-isolation'
    report = read_json(output / entry / 'lifecycle.json')
    cleanup = read_json(output / 'final-cleanup.json')
    transport = read_json(output / entry / 'launcher-transport.json')
    fixture = read_json(source / '.agent-output/maintenance-native-diagnostics/pg-fixture/receipt.json')
    def completed(value):
        return (type(value) is dict and type(value.get('returncode')) is int and value['returncode'] == 0 and
                value.get('timed_out') is False and value.get('signal') is None and value.get('reaped') is True)
    resources = report.get('cleanup', {})
    if (report.get('entry') != entry or report.get('candidate') != os.environ.get('GITHUB_SHA') or
        report.get('tree') != tool(['git', 'rev-parse', 'HEAD^{tree}'], source) or
        report.get('setup_complete') is not True or report.get('cleanup_complete') is not True or
        type(report.get('exit_code')) is not int or report['exit_code'] != 0 or
        type(report.get('command_exit')) is not int or report['command_exit'] != 0 or report.get('errors') != [] or
        report.get('product_entry_status') != 'exec_attempted' or report.get('cleanup_only') is not False or
        report.get('source_snapshot', {}).get('all_blob_ids_and_modes_match') is not True or
        not completed(report.get('execution')) or not completed(transport) or
        resources.get('account_removed') is not True or resources.get('group_removed') is not True or
        resources.get('remaining_processes') != [] or
        set(resources.get('removed_paths', [])) != {'work', 'home', 'tmp', 'npm-cache'} or
        fixture.get('status') != 'PASS' or fixture.get('stage') != 'complete' or
        fixture.get('role') != 'read-only-owned-' + key + '-service-preflight' or fixture.get('ports') != ['127.0.0.1:55432'] or
        cleanup != {'run_id': run_id, 'attempt': attempt, 'checked_entries': [entry], 'errors': [], 'status': 'PASS'}):
        raise IsolationError('Fixed data lifecycle or final cleanup did not pass')
    if entry in (TRANSACTION_ENTRY, DECISION_ENTRY, READER_ENTRY):
        # Independently require the actual child identity and fixture evidence
        # in the imported raw bundle, not just the supervisor's exit code.
        actual = read_json(output / entry / 'child-identity.json')
        identity = report.get('identity', {})
        uid, gid = identity.get('uid'), identity.get('gid')
        if (type(uid) is not int or type(gid) is not int or uid != gid or not 40000 <= uid < 60000 or
            type(actual.get('no_new_privs')) is not int or actual.get('entry') != entry or
            actual.get('candidate') != report['candidate'] or actual.get('tree') != report['tree'] or
            actual.get('architecture') != 'x86_64' or actual.get('complete_proc') is not True or
            actual.get('supervisor_visible') is not True or set(actual.get('capabilities', {})) != set(CAP_FIELDS) or
            fixture.get('readback', {}).get('database') != lane['database'] or
            fixture['readback'].get('user') != 'boardroom' or
            type(fixture['readback'].get('serverVersionNum')) is not int or fixture['readback']['serverVersionNum'] != 160016):
            raise IsolationError('Fixed data raw child or fixture identity mismatch')
        assert_identity(actual, uid, gid, os.readlink('/proc/self/ns/pid'))
    request = {'entry': entry, key + '_service_id': fixture['readback']['systemIdentifier'],
               key + '_postmaster_started': fixture['readback']['postmasterStartedAt'],
               'protected_sha256': {name: digest(source / name) for name in lane['protected']}}
    if (report.get('protected_sha256') != request['protected_sha256'] or
        report.get('pg_dependency_audit') != pg_dependency_receipt(source) or
        report.get(key + '_data') != data_receipts(entry, source, request, os.getuid())):
        raise IsolationError('Fixed data final receipt/source/dependencies changed')
    print(f"{entry}: fixed {sum(count for _, count in lane['groups'].values())} actual PG assertions; not full suite/production qualification")
    return 0


def verify_memory_result():
    return verify_data_result(MEMORY_ENTRY)


def c1_receipts(workspace, request, uid):
    output = workspace / '.agent-output/linux-ci-isolation' / request['entry'] / 'c1'
    for directory in (workspace / '.agent-output', output.parents[1], output.parent, output):
        real_directory(directory)
        if directory.stat().st_uid != uid:
            raise IsolationError('C1 evidence directory not child-owned')
    def bounded(name, limit):
        fd = os.open(output / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != uid or not 0 < info.st_size <= limit:
                raise IsolationError('C1 evidence file identity or bound')
            with os.fdopen(fd, 'rb', closefd=False) as stream:
                payload = stream.read(limit + 1)
            if len(payload) != info.st_size:
                raise IsolationError('C1 evidence changed')
            return payload
        finally:
            os.close(fd)
    path, expected = C1_TESTS[request['entry']]
    tap = bounded('test.tap', 32 * 1024 * 1024)
    text = tap.decode('utf-8')
    counts = candidate_tap_summary(text, expected)
    titles = tuple(line.removeprefix('# Subtest: ') for line in text.splitlines() if line.startswith('# Subtest: '))
    if counts['tests'] != expected or counts['suites'] != 0 or titles != tuple(title.replace('#', r'\#') for title in C1_TITLES[request['entry']]):
        raise IsolationError('C1 exact test count mismatch')
    def guard(name, canary):
        rows = bounded(name, 1024 * 1024).decode('ascii').splitlines()
        if not all(re.fullmatch(r'(startup|child|attempt):[1-9][0-9]*', r) for r in rows):
            raise IsolationError('C1 malformed SQLite guard evidence')
        attempts = sum(r.startswith('attempt:') for r in rows)
        startups = {r.split(':')[1] for r in rows if r.startswith('startup:')}
        children = {r.split(':')[1] for r in rows if r.startswith('child:')}
        if attempts != (1 if canary else 0) or not startups or not children <= startups or \
           (canary and (len(rows) != 2 or not rows[0].startswith('startup:') or rows[1] != rows[0].replace('startup:', 'attempt:'))) or \
           (not canary and not children):
            raise IsolationError('C1 SQLite constructor guard failure')
        return {'attempts': attempts, 'records': len(rows)}
    identity = {'systemIdentifier': request['c1_service_id'], 'postmasterStartedAt': request['c1_postmaster_started']}
    rows = {}
    def unique_pairs(pairs):
        row = {}
        for key, value in pairs:
            if key in row:
                raise IsolationError('C1 duplicate service receipt field')
            row[key] = value
        return row
    for phase in ('before', 'after'):
        row = json.loads(bounded(phase + '.json', 8192), object_pairs_hook=unique_pairs)
        if row != {'phase': phase, 'status': 'PASS', **identity, 'database': 'boardroom_c1',
                   'user': 'boardroom', 'otherClients': 0, 'prepared': 0, 'databases': ['boardroom_c1', 'postgres', 'template0', 'template1']}:
            raise IsolationError('C1 service/cleanup readback mismatch')
        rows[phase] = row
    return {'scope': 'PARTIAL_PG', 'path': path, 'tap': counts | {'sha256': hashlib.sha256(tap).hexdigest()},
            'canary': guard('canary.log', True), 'guard': guard('guard.log', False), 'service': rows}


def candidate_controller(workspace, cleanup=False):
    controller = real_directory(workspace / 'ci-controller')
    launcher = controller / 'scripts/ci/linux_isolation.py'
    if Path(__file__).resolve(strict=True) != launcher or launcher.resolve(strict=True) != launcher:
        raise IsolationError('Only the trusted main controller launcher may run this candidate job')
    real_directory(controller / '.git')
    sha = os.environ.get('GITHUB_SHA', '')
    if not re.fullmatch(r'[0-9a-f]{40}', sha) or tool(['git', 'rev-parse', '--show-toplevel'], controller) != str(controller) or \
       tool(['git', 'rev-parse', 'HEAD'], controller) != sha:
        raise IsolationError('Controller checkout must be exactly platform GITHUB_SHA')
    if cleanup:
        # Do not let unrelated setup damage strand an owned UID. The trusted
        # supervisor's tracked launcher itself still has to match HEAD.
        tool(['git', 'ls-files', '--error-unmatch', '--', 'scripts/ci/linux_isolation.py'], controller)
        tool(['git', 'diff', '--quiet', '--no-ext-diff', '--no-textconv', 'HEAD', '--',
              'scripts/ci/linux_isolation.py'], controller)
    elif tool(['git', 'status', '--porcelain', '--untracked-files=no'], controller):
        raise IsolationError('Controller checkout must be clean before candidate admission')
    return controller


def candidate_receipt(entry, source, temporary, run_id, attempt):
    controller = candidate_controller(real_directory(Path(os.environ['GITHUB_WORKSPACE'])))
    if source != real_directory(controller.parent / 'ci-candidate'):
        raise IsolationError('Candidate checkout must be the fixed real sibling')
    real_directory(source / '.git')
    path = temporary / 'boardroom-candidate-admission.json'
    if path.resolve(strict=True) != path or path.stat().st_uid != os.getuid():
        raise IsolationError('Candidate admission receipt must be a real runner-owned file')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid() or info.st_size > 65536:
            raise IsolationError('Invalid runner-owned candidate admission receipt')
        with os.fdopen(fd, 'rb', closefd=False) as stream:
            raw_receipt = stream.read(65537)
        receipt = json.loads(raw_receipt)
        canonical = (json.dumps(receipt, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')
        if raw_receipt != canonical:
            raise IsolationError('Candidate admission receipt is not the exact canonical record')
    finally:
        os.close(fd)
    expected = {'schema_version': 1, 'repository_id': 1428690613, 'repository': 'gbcdby/boardroom',
                'actor_id': 137158171, 'actor': 'gbcdby', 'run_id': int(run_id), 'run_attempt': int(attempt),
                'preset': entry, 'controller_sha': os.environ['GITHUB_SHA'], 'base_sha': os.environ['GITHUB_SHA']}
    if not isinstance(receipt, dict) or set(receipt) != set(expected) | {'subject_sha', 'subject_tree', 'pr'} or any(
            type(receipt[key]) is not type(value) or receipt[key] != value for key, value in expected.items()) or \
       type(receipt['pr']) is not int or receipt['pr'] <= 0 or any(
            not isinstance(receipt[key], str) or not re.fullmatch(r'[0-9a-f]{40}', receipt[key])
            for key in ('subject_sha', 'subject_tree')):
        raise IsolationError('Candidate admission receipt identity/schema does not match this hosted job')
    for key, value in {'GITHUB_REPOSITORY': expected['repository'], 'GITHUB_REPOSITORY_ID': str(expected['repository_id']),
                       'GITHUB_ACTOR_ID': str(expected['actor_id']), 'GITHUB_ACTOR': expected['actor'],
                       'GITHUB_TRIGGERING_ACTOR': expected['actor'], 'GITHUB_EVENT_NAME': 'workflow_dispatch',
                       'GITHUB_REF': 'refs/heads/main'}.items():
        if os.environ.get(key) != value:
            raise IsolationError('Candidate execution requires the exact owner/main platform context')
    if receipt['subject_sha'] == receipt['base_sha'] or \
       tool(['git', 'rev-parse', '--show-toplevel'], source) != str(source) or \
       tool(['git', 'rev-parse', 'HEAD'], source) != receipt['subject_sha'] or \
       tool(['git', 'rev-parse', 'HEAD^{tree}'], source) != receipt['subject_tree'] or \
       tool(['git', 'status', '--porcelain', '--untracked-files=no'], source):
        raise IsolationError('Selected immutable candidate checkout does not match admission')
    tool(['git', 'merge-base', '--is-ancestor', receipt['base_sha'], receipt['subject_sha']], source)
    raw = tool(['git', 'diff', '--raw', '-z', '--abbrev=40', '--no-renames', '--no-ext-diff',
                '--no-textconv', receipt['base_sha'], receipt['subject_sha'], '--'], source)
    paths = candidate_diff_paths(entry, raw)
    # Production, lock and launcher bytes are already protected by Git diff;
    # explicitly bind the three key execution inputs to the controller too.
    for name in ('package.json', 'package-lock.json', 'scripts/ci/linux_isolation.py',
                 'scripts/ci/pg_dependency_guard.py', 'scripts/ci/candidate-pg-no-sqlite.cjs'):
        if (source / name).resolve(strict=True) != source / name or digest(source / name) != digest(controller / name):
            raise IsolationError('Candidate execution inputs differ from the trusted controller')
    return receipt, paths


def require_owned_pg_issue(job):
    """Revalidate the true bounded event, never spoof workflow_dispatch."""
    expected = {'postgres-memory-reader-data': READER_OWNER_ISSUE, 'postgres-regressions': (519, 7248061001),
                'postgres-memory-data': (520, 7248061300),
                 'postgres-transaction-data': (529, 7250578916),
                 'postgres-decision-data': (532, 7251325114)}.get(job)

    def unique_object(pairs):
        value = {}
        for key, item in pairs:
            if key in value:
                raise ValueError('duplicate event key')
            value[key] = item
        return value

    def invalid_constant(_):
        raise ValueError('invalid JSON constant')

    try:
        with open(os.environ['GITHUB_EVENT_PATH'], 'rb') as stream:
            raw = stream.read(1048577)
        if len(raw) > 1048576:
            raise ValueError('event too large')
        event = json.loads(raw.decode('utf-8'), object_pairs_hook=unique_object,
                           parse_constant=invalid_constant)
    except (OSError, KeyError, UnicodeError, ValueError, RecursionError) as error:
        raise IsolationError('Invalid fixed PG Issue event') from error
    if type(event) is not dict:
        raise IsolationError('Invalid fixed PG Issue event')
    repo, sender, issue = (event.get(key) for key in ('repository', 'sender', 'issue'))
    if (expected is None or os.environ.get('GITHUB_RUN_ATTEMPT') != '1' or
        type(repo) is not dict or type(repo.get('id')) is not int or repo['id'] != 1428690613 or
        type(sender) is not dict or type(sender.get('id')) is not int or sender['id'] != 137158171 or
        sender.get('login') != 'gbcdby' or type(issue) is not dict or
        type(issue.get('number')) is not int or type(issue.get('id')) is not int or
        (issue['number'], issue['id']) != expected or event.get('action') != 'closed' or
        issue.get('state') != 'closed' or issue.get('state_reason') != 'completed' or 'inputs' in event):
        raise IsolationError('Invalid fixed PG Issue identity or mode')


def hosted_context(entry):
    job = os.environ.get('GITHUB_JOB')
    # Only the job that owns an entry may launch it. Both runner jobs need
    # their existing finally/always cleanup even if the entry did not start.
    allowed_job = (job in ENTRY_HOSTED_JOBS.values() if entry == 'cleanup'
                   else job is not None and ENTRY_HOSTED_JOBS.get(entry) == job)
    if not sys.platform.startswith('linux') or os.getuid() == 0 or \
       os.environ.get('GITHUB_ACTIONS') != 'true' or not allowed_job:
        raise IsolationError('This launcher requires the nonroot Linux GitHub Actions job for the fixed entry')
    if job in ('postgres-regressions', *DATA_JOBS.values()):
        if any(os.environ.get(key) != value for key, value in {
            'GITHUB_REPOSITORY': 'gbcdby/boardroom', 'GITHUB_REPOSITORY_ID': '1428690613',
            'GITHUB_REF': 'refs/heads/main', 'GITHUB_ACTOR_ID': '137158171',
            'GITHUB_ACTOR': 'gbcdby', 'GITHUB_TRIGGERING_ACTOR': 'gbcdby',
        }.items()):
            raise IsolationError('Fixed main PG runner requires the exact owner main job')
        event = os.environ.get('GITHUB_EVENT_NAME')
        if job == 'postgres-memory-reader-data' and event != 'issues':
            raise IsolationError('Memory reader lane requires exact owner Issue control')
        if event == 'issues':
            require_owned_pg_issue(job)
        elif event != 'workflow_dispatch':
            raise IsolationError('Fixed main PG runner requires manual or exact owner Issue control')
    run_id, attempt = os.environ.get('GITHUB_RUN_ID', ''), os.environ.get('GITHUB_RUN_ATTEMPT', '')
    if not re.fullmatch(r'[1-9][0-9]{0,19}', run_id) or not re.fullmatch(r'[1-9][0-9]{0,9}', attempt):
        raise IsolationError('Missing exact hosted run identity')
    if job in DATA_JOBS.values() and attempt != '1':
        raise IsolationError('Fixed data requires first owner dispatch attempt')
    source = real_directory(Path(os.environ['GITHUB_WORKSPACE']))
    temporary = real_directory(Path(os.environ['RUNNER_TEMP']))
    if job == 'candidate-pg':
        controller = candidate_controller(source, cleanup=entry == 'cleanup')
        # Recovery must not depend on candidate-path/admission integrity. In
        # the candidate job, recover residual transport to trusted controller.
        source = controller if entry == 'cleanup' else real_directory(source / 'ci-candidate')
    return source, temporary, run_id, attempt


def import_result(stage, source, entry):
    output = source / '.agent-output/linux-ci-isolation' / entry
    output.mkdir(parents=True, exist_ok=True, mode=0o700)
    report = read_json(stage / 'result.json')
    if (stage / 'artifacts.tar').exists():
        merge_artifacts(stage / 'artifacts.tar', source, output / 'prior-artifacts')
    write_json(output / 'lifecycle.json', report)
    if report['cleanup_complete']:
        if stage.stat().st_uid != os.getuid():
            raise IsolationError('Cleaned transport was not returned to its runner')
        shutil.rmtree(stage)
    return report['exit_code']


def frontend(entry):
    if entry != 'cleanup':
        require_active_entry(entry)
    source, temporary, run_id, attempt = hosted_context(entry)
    validate_stage_parent()
    if entry == 'cleanup':
        errors = []
        cleanup_entries = (CANDIDATE_ENTRIES if os.environ.get('GITHUB_JOB') == 'candidate-pg'
                           else C1_ENTRIES if os.environ.get('GITHUB_JOB') == 'postgres-regressions'
                           else tuple(entry for entry, job in DATA_JOBS.items() if job == os.environ.get('GITHUB_JOB'))
                           if os.environ.get('GITHUB_JOB') in DATA_JOBS.values() else LEGACY_ENTRIES)
        for name in cleanup_entries:
            stage = stage_directory(run_id, attempt, name)
            try:
                if stage.exists():
                    subprocess.run(['sudo', '-n', '--', '/usr/bin/python3', '-I', str(Path(__file__).resolve()),
                                    '--cleanup-root', str(stage)], check=False, timeout=45)
                    code = import_result(stage, source, name)
                    if code:
                        errors.append({'entry': name, 'exit_code': code})
                if account_record(job_name(run_id, attempt, name)) or group_record(job_name(run_id, attempt, name)) or stage.exists():
                    errors.append({'entry': name, 'reason': 'Resources retained or account exists without a usable marker'})
            except Exception as error:
                errors.append({'entry': name, 'reason': str(error)})
        write_json(source / '.agent-output/linux-ci-isolation/final-cleanup.json',
                   {'run_id': run_id, 'attempt': attempt, 'checked_entries': list(cleanup_entries),
                    'errors': errors, 'status': 'FAIL' if errors else 'PASS'})
        return int(bool(errors))
    partition = validated_partition(entry, os.environ.get('BOARDROOM_CI_TEST_PARTITION'))
    command_for(entry, partition)
    if shutil.which('sudo') is None:
        raise IsolationError('Hosted account initialization requires existing passwordless sudo')
    head = tool(['git', 'rev-parse', 'HEAD'], source)
    tree = tool(['git', 'rev-parse', 'HEAD^{tree}'], source)
    admission, changed_paths = (candidate_receipt(entry, source, temporary, run_id, attempt)
                                if entry in CANDIDATE_ENTRIES else (None, None))
    expected_head = admission['subject_sha'] if admission is not None else os.environ.get('GITHUB_SHA')
    if head != expected_head or not re.fullmatch(r'[0-9a-f]{40}', head) or \
       tool(['git', 'status', '--porcelain', '--untracked-files=no'], source):
        raise IsolationError('Source must be the clean exact GITHUB_SHA candidate')
    node = Path(shutil.which('node') or '').resolve(strict=True)
    if not node.is_file() or node.stat().st_mode & (stat.S_ISUID | stat.S_ISGID):
        raise IsolationError('Node must be an ordinary prepared executable')
    stage = stage_directory(run_id, attempt, entry)
    request = {'entry': entry, 'head': head, 'tree': tree, 'run_id': run_id, 'attempt': attempt,
               'source': str(source), 'runner_temp': str(temporary), 'runner_uid': os.getuid(), 'runner_gid': os.getgid(),
               'name': job_name(run_id, attempt, entry),
               'token': secrets.token_hex(16), 'pid_namespace': os.readlink('/proc/self/ns/pid'),
               'node': str(node), 'node_dir': str(node.parent), 'node_sha256': digest(node),
               'pg_url': os.environ.get('AGENT_STUDIO_PG_TEST_URL'), 'partition': partition,
               'archives': {}, 'protected_sha256': {}}
    if entry in C1_ENTRIES:
        try:
            fixture = read_json(source / '.agent-output/maintenance-native-diagnostics/pg-fixture/receipt.json')
            readback = fixture['readback']
            if fixture.get('status') != 'PASS' or fixture.get('role') != 'read-only-owned-c1-service-preflight' or \
               fixture.get('stage') != 'complete' or fixture.get('ports') != ['127.0.0.1:55432'] or \
               readback.get('database') != 'boardroom_c1' or readback.get('user') != 'boardroom':
                raise IsolationError('Missing exact C1 service verification')
            boot_id = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
            if not re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', boot_id):
                raise IsolationError('Invalid C1 hosted VM boot identity')
            service_id, started = readback['systemIdentifier'], readback['postmasterStartedAt']
            if not isinstance(service_id, str) or not re.fullmatch(r'[0-9]{1,24}', service_id) or \
               not isinstance(started, str) or not started.strip() or len(started) > 512 or any(c in started for c in '\r\n\0'):
                raise IsolationError('Invalid C1 service identity')
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
            raise IsolationError('Missing or invalid C1 service verification') from error
        request.update(c1_boot_id=boot_id, c1_service_id=service_id, c1_postmaster_started=started)
        # No directory/account/DB mutation before every C1 preflight passes.
        child_environment(request, stage)
    if entry in DATA_LANES:
        lane = DATA_LANES[entry]
        key = lane['key']
        try:
            fixture = read_json(source / '.agent-output/maintenance-native-diagnostics/pg-fixture/receipt.json')
            readback = fixture['readback']
            if (fixture.get('status') != 'PASS' or fixture.get('stage') != 'complete' or
                fixture.get('role') != 'read-only-owned-' + key + '-service-preflight' or
                fixture.get('ports') != ['127.0.0.1:55432'] or
                readback.get('database') != lane['database'] or readback.get('user') != 'boardroom'):
                raise IsolationError('Missing exact fixed data service verification')
            service_id, started = readback['systemIdentifier'], readback['postmasterStartedAt']
            if (not isinstance(service_id, str) or not re.fullmatch(r'[0-9]{1,24}', service_id) or
                not isinstance(started, str) or not started.strip() or len(started) > 512 or any(c in started for c in '\r\n\0')):
                raise IsolationError('Invalid fixed data service identity')
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
            raise IsolationError('Missing or invalid fixed data service verification') from error
        request.update({key + '_service_id': service_id, key + '_postmaster_started': started})
        child_environment(request, stage)
        if any((source / name).exists() or (source / name).is_symlink() for name in ('build', 'dist', str(PG_TOOLS))):
            raise IsolationError('Fixed data does not transport web/native builds')
    request['pg_dependency_audit'] = pg_dependency_receipt(source)
    if admission is not None:
        request['candidate_admission'] = admission
        request['candidate_diff_paths'] = changed_paths
        controller = candidate_controller(real_directory(Path(os.environ['GITHUB_WORKSPACE'])))
        native_sha = candidate_native_digest(controller, os.getuid())
        candidate_native_digest(source, os.getuid(), native_sha)
        request['candidate_native_sha256'] = native_sha
    stage.mkdir(mode=0o700)  # Exclusive: an unfinished entry is recovered, never replayed.
    info = stage.stat()
    request['directory_identity'] = [info.st_dev, info.st_ino]
    # Validate PG scope before creating transport or privileged resources.
    write_json(stage / 'request.json', request)
    child_environment(request, stage)  # Reject wrong PG scope before privileged initialization.
    try:
        tool(['git', 'archive', '--format=tar', '--output=' + str(stage / 'source.tar'), head], source)
        request['source_snapshot'] = verify_source_archive(stage / 'source.tar', source)
        if not (source / 'node_modules').is_dir() or (source / 'node_modules').is_symlink():
            raise IsolationError('Use this job\'s real npm ci dependency tree, not a shared symlink')
        extras = ['node_modules'] + [name for name in ('dist', 'build') if (source / name).is_dir()]
        transport_deadline = time.monotonic() + 90
        # Reject a real engine before packaging; never hide it by filtering.
        tool(['tar', '-cf', str(stage / 'dependencies.tar'), '-C', str(source), *extras], timeout=90)
        archives = ['source.tar', 'dependencies.tar']
        if entry in PRIVATE_PG_ENTRIES:
            request['pg_tools'] = archive_pg_tools(Path(os.environ.get('AGENT_STUDIO_PG_RESTART_BIN', '')), temporary,
                                                   stage / 'pg-tools.tar', transport_deadline)
            archives.append('pg-tools.tar')
        request['archives'] = {name: digest(stage / name) for name in archives}
        request['protected_sha256'] = {name: digest(source / name) for name in data_protected(entry)}
        write_json(stage / 'request.json', request)
        completed = run_command(['sudo', '-n', '--', '/usr/bin/python3', '-I', str(Path(__file__).resolve()),
                                 '--supervise', str(stage)], source, {'PATH': os.environ['PATH']},
                                timeout=(MEMORY_SUPERVISOR_SECONDS if entry in DATA_LANES else
                                         CANDIDATE_REGRESSION_SUPERVISOR_SECONDS if entry == CANDIDATE_REGRESSION
                                         else FULL_SUITE_SUPERVISOR_SECONDS if entry == 'full-suite' else 900), grace=35)
        if not (stage / 'result.json').exists():
            raise IsolationError(f'No supervisor receipt; entry exit {completed["returncode"]}; preserve marker for always cleanup')
        write_json(source / '.agent-output/linux-ci-isolation' / entry / 'launcher-transport.json', completed)
        original_code = import_result(stage, source, entry)
        wrapper_code = 124 if completed['timed_out'] else result_code(completed['returncode'], [])
        if completed['signal'] and wrapper_code == 0:
            wrapper_code = 128 + completed['signal']
        return original_code or wrapper_code
    except Exception as error:
        write_json(source / '.agent-output/linux-ci-isolation' / entry / 'launcher-error.json',
                   {'entry': entry, 'candidate': head, 'tree': tree, 'error': str(error),
                    'preserved_stage': str(stage), 'product_rerun': False})
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('entry', nargs='?', choices=(*ENTRIES, 'cleanup'))
    parser.add_argument('--verify-candidate', action='store_true')
    parser.add_argument('--verify-memory-reader-result', action='store_true')
    parser.add_argument('--verify-memory-result', action='store_true')
    parser.add_argument('--verify-transaction-result', action='store_true')
    parser.add_argument('--verify-decision-result', action='store_true')
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--supervise', type=Path)
    modes.add_argument('--cleanup-root', type=Path)
    modes.add_argument('--child', type=Path)
    args = parser.parse_args()
    try:
        result_entries = [entry for entry, selected in ((READER_ENTRY, args.verify_memory_reader_result), (MEMORY_ENTRY, args.verify_memory_result),
                           (TRANSACTION_ENTRY, args.verify_transaction_result),
                           (DECISION_ENTRY, args.verify_decision_result)) if selected]
        if result_entries:
            entry = result_entries[0]
            if (args.entry != entry or len(result_entries) != 1 or
                args.verify_candidate or args.supervise or args.cleanup_root or args.child):
                raise IsolationError('Only the exact fixed data job verifies its result')
            return verify_data_result(entry)
        if args.verify_candidate:
            if args.entry not in CANDIDATE_ENTRIES or args.supervise or args.cleanup_root or args.child:
                raise IsolationError('Only a fixed candidate entry has a verification-only preflight')
            source, temporary, run_id, attempt = hosted_context(args.entry)
            admission, paths = candidate_receipt(args.entry, source, temporary, run_id, attempt)
            print(json.dumps({'admission': admission, 'changed_paths': paths}, sort_keys=True))
            return 0
        if args.child:
            child(args.child)
        if args.supervise or args.cleanup_root:
            return supervise(args.supervise or args.cleanup_root, cleanup_only=bool(args.cleanup_root))
        if args.entry:
            return frontend(args.entry)
        parser.error('A fixed entry is required')
    except Exception as error:
        print('Linux CI isolation: ' + str(error), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())

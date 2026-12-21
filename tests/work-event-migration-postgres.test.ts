import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from 'pg';
import type { DbRow } from '../src/server/db/driver.ts';
import type { Task } from '../src/shared/tasks.ts';
import { appendAuditEntry } from '../src/server/audit.ts';
import { ownerActor } from '../src/server/authz/actors.ts';
import { copyAllTables, clearTargetTables, BUSINESS_TABLES } from '../src/server/db/migrate-data.ts';
import { readDecisionProjectGraph } from '../src/server/decisions/repository.ts';
import { withM1Cleanup } from '../src/server/db/m1-resources.ts';
import { createRepositories } from '../src/server/db/repositories.ts';
import { createOrgMutationService } from '../src/server/org/mutations.ts';
import { assertPostgresGuardCoverage } from '../src/server/storage/schema-guards.ts';
import { validateWorkEventInvalidations } from '../src/server/tasks/work-event-storage.ts';
import { m1Capture, m1Postgres } from './helpers/m1-fixture.ts';
import { seedDecisionDatabase } from './helpers/decisions-database-fixture.ts';

import { identityFixture } from './helpers/identity-fixture.ts';
import { workEventWl09Cases } from './helpers/work-event-wl09.ts';

const wl09TestUrl = process.env.AGENT_STUDIO_PG_TEST_URL;
for (const wl09 of workEventWl09Cases) {
  test(`postgres: ${wl09.title}`, { skip: wl09TestUrl === undefined }, () => {
    assert.ok(wl09TestUrl, 'a dedicated PostgreSQL test URL is required');
    assert.match(new URL(wl09TestUrl).protocol, /^postgres(?:ql)?:$/);
    return wl09.run(version => identityFixture('postgres', version, wl09TestUrl));
  });
}

// Deliberate opt-in: only an owned disposable PostgreSQL cluster may run this test.
// Refuse a supplied application DSN even when a test DSN is also set.
test('WL10/WL11 PostgreSQL: exact sidecar audit closure, rejected replication, recovery and scoped purge',
  { skip: process.env.BOARDROOM_TEST_WL10_WL11_PG !== '1' }, async () => {
  const dsn = process.env.AGENT_STUDIO_PG_TEST_URL;
  assert.ok(dsn, 'a dedicated disposable PostgreSQL test URL is required');
  assert.equal(process.env.AGENT_STUDIO_PG_CONNECTION_STRING, undefined);
  const url = new URL(dsn);
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol));
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
  assert.equal(url.pathname, '/boardroom_wl', 'require a purpose-built WL10/WL11 database');
  assert.ok(url.port && url.port !== '5432' && !url.search && !url.hash,
    'require an explicit private TCP port and no connection overrides');
  const source = await m1Postgres();
  let target: Awaited<ReturnType<typeof m1Postgres>> | undefined;
  await withM1Cleanup(async () => {
    const destination = target = await m1Postgres();
    assert.notEqual(source.options.pgSchema, destination.options.pgSchema);
    const db = source.db;
    assert.equal(db.kind, 'postgres');
    assert.equal(destination.db.kind, 'postgres');
    const repos = createRepositories(db), at = '2026-11-10T12:00:00.000Z';
    const decision = await seedDecisionDatabase(db);
    const decisionProjectId = decision.slot.projectId;
    const unrelatedAudit = await appendAuditEntry(repos.audit, {
      projectId: decisionProjectId, actor: { kind: 'human', name: 'independent auditor' },
      action: 'task.review_decided', targetKind: 'decision', targetId: 'independent-wl-audit',
      targetName: 'Independent Decision', before: null, after: { fixture: true }, detail: { fixture: true },
    });
    // v21 uses an actual lifecycle producer and the real immutable audit closure.
    // Isolated project lets purge prove that the independent Decision graph survives.
    const eventProject = await repos.projects.create({ name: '工作事件失效迁移来源' });
    const org = createOrgMutationService({ repos, now: () => new Date(at) });
    const member = (await org.addMember({ actor: ownerActor() }, {
      projectId: eventProject.id, kind: 'human', displayName: '迁移来源成员',
    })).member;
    const task: Task = {
      id: 'invalidation-task', projectId: eventProject.id, title: 'WL10/WL11 test task', body: '',
      deliveryKind: 'code', acceptanceText: 'fixture', acceptanceSource: 'explicit', labels: [],
      state: 'done', assigneeMemberId: member.id, reviewerMemberId: null, repoPath: null,
      fixedPoint: null, revision: 1, currentReviewRoundId: null, blockedReason: null,
      author: { kind: 'human', actorId: 'owner', displayName: 'owner' }, createdAt: at, updatedAt: at,
    };
    const lifecycleTask = await repos.tasks.create(task);
    for (const [index, state] of ['pending','delivered','acked'].entries()) {
      const id = `invalidation-event-${index}`;
      await repos.tasks.enqueueWorkEvent({ id, projectId: eventProject.id, recipientMemberId: member.id, taskId: lifecycleTask.id,
        kind: 'task.assigned', eventKey: id, payload: { fixture: state }, deliveryState: 'pending', attempts: 0,
        createdAt: at, firstDeliveredAt: null, lastDeliveredAt: null, ackedAt: null });
      if (state !== 'pending') await repos.tasks.markWorkEventsDelivered(eventProject.id, member.id, [id], at);
      if (state === 'acked') await repos.tasks.acknowledgeWorkEvent(eventProject.id, member.id, id, at);
    }
    await org.removeMember({ actor: ownerActor() }, eventProject.id, member.id);
    const before = await m1Capture(db);
    validateWorkEventInvalidations(before);
    const rows = before.work_event_delivery_invalidations!;
    assert.equal(rows.length, 3);
    assert.equal(BUSINESS_TABLES.length, 59);
    assert.ok(before.decision_records!.length > 0);
    const decisionGraph = await db.readSnapshot(view => readDecisionProjectGraph(view, decisionProjectId));
    for (const variant of ['project','revision','unrelated-audit','missing-marker','all-markers-omitted','orphan'] as const) {
      const broken: Record<string, DbRow[]> = structuredClone(Object.fromEntries(Object.entries(before).map(([name, rows]) => [name, [...rows]])));
      const marker = broken.work_event_delivery_invalidations![0]!;
      if (variant === 'project') marker.project_id = decisionProjectId;
      if (variant === 'revision') { marker.cause_from_revision = 8; marker.cause_to_revision = 9; }
      if (variant === 'unrelated-audit') marker.cause_audit_id = unrelatedAudit.id;
      if (variant === 'missing-marker') broken.work_event_delivery_invalidations!.pop();
      if (variant === 'all-markers-omitted') {
        broken.work_event_delivery_invalidations = [];
        // Model the later same-ID restore: current presence alone cannot prove
        // the old event is eligible or replace the immutable audit closure.
        broken.members!.find(m => m.id === marker.cause_member_id)!.removed_at = null;
      }
      if (variant === 'orphan') marker.work_event_id = 'missing';
      assert.throws(() => validateWorkEventInvalidations(broken), /work_event_storage_invalid/, variant);
    }
    const originalMarker = { ...rows[0]! };
    const writeMarker = async (row: DbRow) => source.db.exec(`INSERT INTO work_event_delivery_invalidations (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`, Object.values(row));
    await source.db.transaction(async () => {
      await source.db.exec('DELETE FROM work_event_delivery_invalidations WHERE work_event_id=?', [originalMarker.work_event_id]);
      await writeMarker({ ...originalMarker, cause_audit_id: unrelatedAudit.id });
    });
    await assert.rejects(copyAllTables(source.db, destination.db), /work_event_storage_invalid/);
    for (const table of BUSINESS_TABLES) assert.deepEqual(await destination.db.query(`SELECT * FROM ${table.name}`), []);
    await source.db.transaction(async () => {
      await source.db.exec('DELETE FROM work_event_delivery_invalidations WHERE work_event_id=?', [originalMarker.work_event_id]);
      await writeMarker(originalMarker);
    });
    await copyAllTables(source.db, destination.db);
    const values=(rows:readonly DbRow[])=>rows.map(r=>JSON.stringify(r)).sort();
    assert.deepEqual(values((await m1Capture(destination.db)).work_event_delivery_invalidations!),values(before.work_event_delivery_invalidations!));
    await assert.rejects(destination.db.exec("UPDATE work_event_delivery_invalidations SET cause_action='restored'"), /immutable/);
    const targetRepos = createRepositories(destination.db), projectId = String(rows[0]!.project_id);
    const preview = await targetRepos.projects.capturePurge(projectId);
    assert.equal(preview.cascade.workEventInvalidations, 3);
    const removed = await targetRepos.projects.purge(projectId, preview.digest);
    assert.equal(removed.workEventInvalidations, 3);
    assert.deepEqual(await destination.db.query('SELECT * FROM work_event_delivery_invalidations'), []);
    assert.deepEqual(values(await destination.db.query('SELECT * FROM decision_records')), values(before.decision_records!));
    assert.deepEqual(await destination.db.readSnapshot(view => readDecisionProjectGraph(view, decisionProjectId)), decisionGraph);
    await clearTargetTables(destination.db);
    for (const table of BUSINESS_TABLES) assert.deepEqual(await destination.db.query(`SELECT * FROM ${table.name}`), []);
    const normalize=(graph:Readonly<Record<string,readonly DbRow[]>>)=>Object.fromEntries(Object.entries(graph).map(([table,rows])=>[table,values(rows)]));
    assert.deepEqual(normalize(await m1Capture(source.db)),normalize(before));
    const control = new Client({ connectionString: dsn, options: `-c search_path=${source.options.pgSchema}` });
    await control.connect();
    try {
      await assertPostgresGuardCoverage(control);
      await control.query(`UPDATE storage_maintenance SET admission='sealed',fence_epoch=1,
        active_migration_id='wl-guard-control',plan_digest=$1,control_root_json='{}',
        mutex_identity_json='{}',journal_record_ref='wl-guard-control',journal_digest=$2,journal_sequence=1
        WHERE singleton=1`, ['1'.repeat(64), '2'.repeat(64)]);
      for (const sql of [
        'INSERT INTO work_event_delivery_invalidations SELECT * FROM work_event_delivery_invalidations LIMIT 1',
        "UPDATE work_event_delivery_invalidations SET cause_action='restored'",
        'DELETE FROM work_event_delivery_invalidations',
      ]) await assert.rejects(control.query(sql), /BOARDROOM_STORAGE_MAINTENANCE/);
      assert.deepEqual(values((await control.query('SELECT * FROM work_event_delivery_invalidations')).rows), values(rows));
    } finally { await control.end(); }
    // Never reuse the sealed fixture. Cleanup drops its owned schema via a separate connection.
  }, [async () => target?.close(), source.close]);
});

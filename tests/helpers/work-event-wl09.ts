import assert from 'node:assert/strict';
import type { identityFixture } from './identity-fixture.ts';
import { migrations } from '../../src/server/db/migrations/index.ts';
import { createOrgMutationService } from '../../src/server/org/mutations.ts';
import { createAuditCompensationService } from '../../src/server/audit-compensation.ts';
import { ownerActor } from '../../src/server/authz/actors.ts';

type Fixture = (version: number) => ReturnType<typeof identityFixture>;

export const workEventWl09Cases = [
  { title: 'WL09 v19→v20→v21 preserves checksums/nonempty rows and old v2 compensation', async run(open: Fixture) {
    const f = await open(19);
    try {
      const project = await f.repos.projects.create({ name: '旧库实际审计' }), org = createOrgMutationService({ repos: f.repos });
      const access = { actor: ownerActor() };
      const added = await org.addMember(access, { projectId: project.id, kind: 'human', displayName: '旧版本人' });
      const removed = await org.removeMember(access, project.id, added.member.id);
      const before = await f.db.query('SELECT * FROM audit_log ORDER BY id');
      await f.db.migrate(migrations.filter(m => m.version <= 20));
      const versions = await f.db.migrationState(), members = await f.db.query('SELECT * FROM members');
      assert.equal(versions.version, 20);
      assert.equal((await f.db.migrate(migrations)).version, 25);
      assert.deepEqual((await f.db.migrationState()).applied.slice(0,20), versions.applied);
      assert.deepEqual(await f.db.query('SELECT * FROM audit_log ORDER BY id'), before);
      assert.deepEqual(await f.db.query('SELECT * FROM members'), members);
      assert.deepEqual(await f.db.query('SELECT * FROM work_event_delivery_invalidations'), []);
      assert.equal((await f.db.migrate(migrations)).applied.length, 0);
      const compensation = createAuditCompensationService({ repos: f.repos });
      const undo = await compensation.revoke(access, project.id, removed.auditId);
      assert.equal((await f.repos.members.get(added.member.id))!.membershipRevision, 3);
      await compensation.revoke(access, project.id, undo.id);
      assert.equal((await f.repos.members.getIncludingRemoved(added.member.id))!.membershipRevision, 4);
    } finally { await f.close(); }
  } },
  { title: 'WL09 failed v21 remains at exact v20 and leaves no sidecar', async run(open: Fixture) {
    const f = await open(20);
    try {
      const before = await f.db.migrationState(), v21 = migrations.find(m => m.version === 21)!;
      const bad = { ...v21, up: v21.up + '\nSELECT missing_v21_function();', upPostgres: v21.upPostgres + '\nSELECT missing_v21_function();' };
      await assert.rejects(f.db.migrate([...migrations.filter(m => m.version < 21), bad]));
      assert.deepEqual(await f.db.migrationState(), before);
      await assert.rejects(f.db.query('SELECT * FROM work_event_delivery_invalidations'));
    } finally { await f.close(); }
  } },
] as const;

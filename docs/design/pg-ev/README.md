# S9 / T-EV7 PostgreSQL-native candidate

Status: design proposal, not executable or product acceptance. Scope authority: [PostgreSQL-only acceptance](../postgres-only-acceptance.md); requirements [#367](https://github.com/gbcdby/boardroom/issues/367), [#385](https://github.com/gbcdby/boardroom/issues/385), [#153](https://github.com/gbcdby/boardroom/issues/153), [#152](https://github.com/gbcdby/boardroom/issues/152).

[Exact independently reviewed PG-EV r2 design draft](design-r2.md), SHA256 `aa4f09866d67a1a334fc553a4d9767130800ef921b4448520bd788eb784f9c0c`, is retained verbatim. Its §6 described model work as NOT_RUN when drafted. The later [worker-tla R8 handoff](tla/HANDOFF.md) records only the scoped abstract-model checks; actual PG tests in §5 remain NOT_RUN and implementation NOT_ASSESSED. No change to CAP01 or legacy archived evidence, no actual legacy migration or engine use, B/PUT/terminal, or business-ticket closure.

## Bounded model evidence

| Artifact | Exact SHA-256 |
|---|---|
| [PGEV.tla](tla/model/PGEV.tla) | `86f7cf1316b1095129c5d45a39dbc6bbf8bdcd292d6da6e1838e6070743bea97` |
| [verification.json](tla/verification.json) | `c8c93575d5c7fb0e4155cebc00645fa73894432ca1c34f66031a7eb1ad4ae393` |
| [HANDOFF.md](tla/HANDOFF.md) | `cc2cc0e410d9be5538e593bc71a6bae4f866c2220623c0a684ef7d28eb6d4ba4` |
| Separately archived PG-EV-R2-model-R8-evidence.zip | `a7acb8efdab123c3d4e485a76c9f34ffe844714f0727fe42dbe812d8e0dfab5a` |

Pinned official TLC 2.19 / v1.7.4 jar SHA256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`. Fixed R8 baseline 9 initial states, 95,857 generated, 37,665 distinct, 0 queued, search depth 23; all 8 named invariants with deadlock on PASS_WITHIN_SCOPE. Deliberate defects 23/23 intended counterexamples, negated reachability checks 21/21 intended witness counterexamples. R8 adds independent no-op admission history checks as well as prior recovery qualifiers and unknown/denied-authority and pre-A separation; all 45 profiles rerun. Independent model review REQ/STD PASS, not a product review or implementation release. This verifies the explicitly bounded design abstraction only. The full archive includes exact input snapshots, manifests, logs, results, indexed hashes and pinned tool; it is not committed here. Earlier R4/R7 archives remain unmodified.

Run using the matching worker-tla version and official jar (archived runner SHA256 `ca5811a8cae5d31961185b0ba53868f3ea885a1ee614150d873d61044ff18f5a`; check before reuse):
```bash
python3 -B .agents/skills/worker-tla/scripts/run_tlc.py \
  --manifest docs/design/pg-ev/tla/verification.json \
  --profile baseline --jar /absolute/path/tla2tools.jar --out /new/absolute/evidence-dir
```

No fairness/liveness claim, no actual catalog/DDL/lock/ArtifactStore/canonical byte identity proof, no A/K composition or unbounded concurrency claim. The current implementation must independently establish required closed authority, same-transaction physical evidence and atomic commit; unsupported authority remains BLOCKED. Real tests and release remain unverified.

## Current implementation boundary

The detached read-only catalog observation component is implemented; actual catalog facts from isolated PostgreSQL are distinct from qualification of a production source. See [closed-authority proof obligations (O2 R2)](o2-authority-proof-r2.md) and [source pins](source-pins.txt). The current product is **BLOCKED_AUTHORITY**: no public migration execution, Commit B, PUT, terminal activation or new release.

### O2 native mechanism evidence (not authority)

Both following PostgreSQL-only owned Linux ARM64 fixtures ran on exact main `8f010e8fd200fa1902cb22ca72343f96185f8d81` / tree `4e00b1bbf86637ea8c54af873dec0f03f7546d46`, using the signed PGDG `postgresql-16 16.15-1.pgdg12+2` arm64 package (SHA256 `80f3df32523274f7f26efb4240cc4a8dc5d132f4dc44b483fb77bfd05237c702`). No legacy engine, actual user source, B/PUT/terminal or production action was involved; private fixture cleanup was verified.

| Scoped actual evidence | Exact raw TAP SHA256 | Separately archived receipt SHA256 |
| --- | --- | --- |
| N1b existing H04 native mechanism + same-transaction first SRE observation, 10/10 without skip | `b6c9b209bc549fbe395ee02ed203baba7800307a6e05766887a574a2802378f0` | `d497fce4291ca38fac523f7095db3f5a33e0dd08b7e66bd05cebcfe19ff6cb7b` (`h04-n1b-native-proof.zip`) |
| Exact H04 direct catalog declared facts and isolated SRE/adversary/termination primitive, 1/1 without skip | `9d0e0ebdbc8a77e649df86ff32345dda12f6c38abcfca2c3d418ef386d7c34c9` | `1aeba748ca5fa125515d81b4ad4b8f9a1bea92c9e1a9abf0b37beef4e23fe89c` (`h04-o2-direct-adversary-proof.zip`) |

The first receipt records the actual fixed H04 helper tests and source-control RC/RW first SRE, stable same-session PID/XID and exact 64 granted catalog locks (11 cluster-shared), followed by native rollback with no remaining SRE. The second matches the frozen direct-dependencies manifest's declared catalog fields, native ACLs and bound PL/pgSQL handlers; it also observes the extracted PL/pgSQL library mapped in that owned backend. This is not qualification of the original native binary/runtime profile, which remains **UNRELEASED**.

Actual separate actors' schema creation, cross-database role creation and membership grant each received `55P03` while SRE was held. However, a privileged actor in the same disposable cluster **successfully terminated the owned control backend despite SRE**. Its transaction aborted without COMMIT; fresh observations confirmed no old backend/locks, no adversary marker and unchanged synthetic head/authority. This is an actual counterexample to treating catalog locks as a closed external authority barrier, not a pass for the N2 closed-lease/COMMIT boundary.

The next missing input is an independently accepted, real external role/connection/host admission provider together with the same-native-transaction atomic commit fence. Detached snapshots, the tested locks, a matching catalog manifest or an advisory/heartbeat check cannot substitute. O2 remains `BLOCKED_AUTHORITY`; native-owner qualification, full strict #152 source requalification and continuous commit-boundary protection remain `NOT_RUN`/unproven. The archival observations do not change the limited historical CAP01 release or the frozen design/model, and do not release a product path.

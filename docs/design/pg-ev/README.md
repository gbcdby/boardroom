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

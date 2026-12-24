------------------------------ MODULE PGEV ------------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
Owners == {1,2}
Requests == {1,2}
Keys == {1,2}
Kinds == {"noop","repair","missing-column","mismatch"}
Phases == {"idle","locked","expected","journal","first","second","observed","physical","final","committed","done"}
Replies == {"none","failed","blocked","noop","unknown","success","recovered","stale"}
VARIABLE s
vars == <<s>>
Init ==
  \E kind \in Kinds, op \in {"A","K"}, predecessor \in BOOLEAN :
    /\ (op = "A" => kind = "repair" /\ predecessor)
    /\ s = [kind |-> kind, op |-> op, predecessor |-> predecessor, phase |-> "idle",
      owner |-> 0, req |-> 0, committedReq |-> 0,
      epoch |-> 0, boundEpoch |-> 0, head |-> 0, boundHead |-> 0,
      closed |-> FALSE, closureProof |-> "unknown", identity |-> FALSE, guard |-> TRUE, journalSafe |-> TRUE, noOpAdmissionSafe |-> FALSE,
      external |-> 0, attacked |-> FALSE, finalAttack |-> FALSE, attackKind |-> "none", stageSafe |-> TRUE,
      durable |-> {}, exp |-> 0, ja |-> 0, actual |-> 0, physical |-> FALSE,
      planDigest |-> 1, artifactDigest |-> 2,
      db |-> IF kind = "noop" THEN Keys ELSE {}, staged |-> {},
      anchor |-> 0, effects |-> 0, authority |-> FALSE,
      committedSafe |-> FALSE, committedExact |-> FALSE,
      reply |-> "none", fk |-> FALSE, exemptions |-> TRUE,
      terminal |-> FALSE, b |-> FALSE, put |-> FALSE,
      secondFailed |-> FALSE, retried |-> FALSE, lost |-> FALSE,
      recoveryHead |-> 0, recoveryReq |-> 0, recoveryAnchor |-> 0, recoveryFresh |-> FALSE, recoverySource |-> FALSE, recoveryFence |-> FALSE]
Acquire ==
  /\ s.phase = "idle" /\ s.effects = 0 /\ s.epoch < 2
  /\ \E o \in Owners, r \in Requests, id \in BOOLEAN, h \in 0..1, closure \in {"closed","unknown","denied"} :
      /\ s' = [s EXCEPT !.owner=o, !.req=r, !.identity=id,
       !.closed=closure="closed", !.closureProof=closure, !.guard=TRUE, !.epoch=@+1, !.boundEpoch=s.epoch+1,
       !.boundHead=h, !.phase="locked", !.reply="none",
       !.actual=0, !.physical=FALSE, !.staged={}, !.exp=0, !.ja=0,
       !.retried=s.epoch>0 /\ r=s.req]
ValidAdmission == s.identity /\ s.closureProof="closed" /\ s.closed /\ s.guard /\ s.boundEpoch=s.epoch /\
    s.boundHead=s.head /\ s.external=0 /\ s.predecessor /\ s.kind \in {"noop","repair"}
WriteAdmission == ValidAdmission \/ (Fault="WrongIdentity" /\ ~s.identity /\ s.boundHead=s.head /\ s.closed /\ s.guard /\ s.predecessor) \/
    (Fault="OpenAuthority" /\ s.identity /\ s.boundHead=s.head /\ ~s.closed /\ s.closureProof#"closed" /\ s.guard /\ s.predecessor /\ s.kind="repair") \/
    (Fault="PreAAdmission" /\ ~s.predecessor /\ s.identity /\ s.closed /\ s.guard /\ s.boundHead=s.head /\ s.kind="repair")
NoOp ==
  /\ s.phase="locked" /\ s.kind="noop" /\ s.op="K" /\ (ValidAdmission \/ (Fault="PreANoop" /\ ~s.predecessor /\ s.identity /\ s.closed /\ s.guard /\ s.boundHead=s.head) \/ (Fault="NoOpTrustBypass" /\ s.predecessor /\ ~s.identity /\ s.closed /\ s.guard /\ s.boundHead=s.head))
  /\ s' = [s EXCEPT !.phase="done", !.reply="noop", !.noOpAdmissionSafe=ValidAdmission /\ s.op="K" /\ s.kind="noop" /\ s.db=Keys, !.closed=FALSE, !.durable=IF Fault="NoOpEffect" THEN @ \cup {"payload"} ELSE @]
Reject ==
  /\ s.phase="locked" /\ ~ValidAdmission
  /\ ~(s.kind="repair" /\ WriteAdmission) /\ ~(Fault="PreANoop" /\ s.kind="noop" /\ ~s.predecessor /\ s.identity /\ s.closed /\ s.guard /\ s.boundHead=s.head)
  /\ s' = [s EXCEPT !.phase="done", !.reply=IF s.kind="missing-column" \/ ~s.predecessor \/ ~s.closed THEN "blocked" ELSE "failed", !.closed=FALSE]
PrepareExpected ==
  /\ s.phase="locked" /\ s.kind="repair"
  /\ WriteAdmission
  /\ s' = [s EXCEPT !.phase="expected", !.exp=1, !.artifactDigest=IF Fault="DigestCollision" THEN s.planDigest ELSE 2, !.durable=@ \cup {"expected","payload"}]
DurableJA ==
  /\ s.phase="expected" /\ WriteAdmission
  /\ s' = [s EXCEPT !.phase="journal", !.ja=IF Fault="WrongJA" THEN 2 ELSE s.exp,
       !.durable=@ \cup {"journal"}, !.journalSafe=s.journalSafe /\ ValidAdmission, !.anchor=IF Fault="EarlyAnchor" THEN 1 ELSE @]
Stage1 ==
  /\ s.phase="journal" /\ WriteAdmission
  /\ s' = [s EXCEPT !.phase="first", !.staged={1}, !.stageSafe=ValidAdmission]
Stage2 ==
  /\ s.phase="first" /\ WriteAdmission
  /\ s' = [s EXCEPT !.phase="second", !.staged=Keys, !.stageSafe=s.stageSafe /\ ValidAdmission]
ObserveActual ==
  /\ s.phase="second"
  /\ \E actual \in {1,2}: s' = [s EXCEPT !.phase="observed", !.actual=actual]
PublishPhysical ==
  /\ s.phase="observed"
  /\ \E ok \in BOOLEAN:
     s' = [s EXCEPT !.phase="physical", !.physical=ok,
       !.durable=IF ok THEN @ \cup {"physical"} ELSE @]
FinalRead ==
  /\ s.phase="physical"
  /\ s' = [s EXCEPT !.phase="final"]
Adversary ==
  /\ s.phase \in {"locked","expected","journal","first","second","observed","physical","final"}
  /\ ~s.attacked
  /\ \E change \in {"schema","role","guard"} :
     s' = [s EXCEPT !.attacked=TRUE, !.finalAttack=s.phase="final", !.attackKind=change,
        !.external=IF ((Fault="LateDDL" /\ change="schema") \/ (Fault="LateRole" /\ change="role")) /\ s.phase="final" THEN 1 ELSE @,
        !.guard=IF change="guard" THEN FALSE ELSE @,
        !.closed=IF change="guard" THEN FALSE ELSE @]
Abort ==
  /\ s.phase \in {"expected","journal","first","second","observed","physical","final"}
  /\ s' = [s EXCEPT !.phase=IF s.epoch<2 /\ s.external=0 THEN "idle" ELSE "done",
      !.staged={}, !.closed=FALSE, !.reply="failed",
      !.secondFailed=s.phase="first" \/ s.secondFailed,
      !.db=IF Fault="LeakFirst" /\ s.phase="first" THEN {1} ELSE @]
ExactEvidence ==
  /\ s.exp=1 /\ s.ja=s.exp /\ s.actual=s.exp
  /\ s.physical /\ {"expected","payload","journal","physical"} \subseteq s.durable
  /\ s.planDigest # s.artifactDigest
Commit ==
  /\ s.phase="final" /\ s.staged=Keys
  /\ (ValidAdmission \/ (Fault="WrongIdentity" /\ ~s.identity /\ s.boundHead=s.head /\ s.closed /\ s.guard) \/
     (Fault \in {"LateDDL","LateRole"} /\ s.finalAttack /\ s.external=1 /\ s.identity /\ s.boundHead=s.head /\ s.guard) \/
     (Fault="LateGuard" /\ s.finalAttack /\ ~s.guard /\ s.identity /\ s.boundHead=s.head))
  /\ (ExactEvidence \/ Fault="WrongJA" \/ Fault="WrongActual" \/ Fault="DigestCollision")
  /\ s' = [s EXCEPT !.phase="committed", !.db=Keys, !.staged={},
     !.anchor=s.ja, !.authority=TRUE, !.effects=@+1, !.head=@+1,
     !.committedReq=s.req, !.committedSafe=ValidAdmission,
     !.committedExact=ExactEvidence, !.closed=FALSE,
     !.fk=Fault="FalseComplete", !.exemptions=Fault#"FalseComplete",
     !.terminal=Fault="UnlockB", !.b=Fault="UnlockB", !.put=Fault="UnlockB"]
Reply ==
  /\ s.phase="committed"
  /\ \E lost \in BOOLEAN:
     s'=[s EXCEPT !.phase="done", !.lost=lost, !.reply=IF lost THEN "unknown" ELSE "success"]
Successor ==
  /\ s.phase="done" /\ s.effects=1 /\ s.head=1 /\ s.reply="unknown"
  /\ s'=[s EXCEPT !.head=2]
Recover ==
  /\ s.phase="done" /\ s.reply="unknown"
  /\ \E o \in Owners, r \in Requests, freshEvidence \in BOOLEAN, sourceOK \in BOOLEAN, fenceOK \in BOOLEAN, observedAnchor \in {1,2}:
      LET exact == (r=s.committedReq \/ Fault="WrongRecoveryRequest") /\ (s.head=1 \/ Fault="WrongRecoveryHead")
           /\ ((observedAnchor=s.anchor /\ s.anchor=1) \/ Fault="WrongRecoveryAnchor") /\ (freshEvidence \/ Fault="NoFreshRecovery")
           /\ (sourceOK \/ Fault="WrongRecoverySource") /\ (fenceOK \/ Fault="WrongRecoveryFence")
          IN s'=[s EXCEPT !.owner=o, !.req=r,
           !.reply=IF exact THEN "recovered" ELSE "stale",
           !.recoveryHead=s.head, !.recoveryReq=r, !.recoveryAnchor=observedAnchor, !.recoveryFresh=freshEvidence, !.recoverySource=sourceOK, !.recoveryFence=fenceOK,
           !.effects=IF exact /\ Fault="Duplicate" THEN @+1 ELSE @]
Done == /\ s.phase="done" /\ UNCHANGED s
Next == Acquire \/ NoOp \/ Reject \/ PrepareExpected \/ DurableJA \/ Stage1 \/ Stage2 \/
 ObserveActual \/ PublishPhysical \/ FinalRead \/ Adversary \/ Abort \/ Commit \/ Reply \/
 Successor \/ Recover \/ Done
Spec == Init /\ [][Next]_vars
TypeOK == /\ s.kind \in Kinds /\ s.phase \in Phases /\ s.reply \in Replies
          /\ s.owner \in {0} \cup Owners /\ s.req \in {0} \cup Requests
          /\ s.db \subseteq Keys /\ s.staged \subseteq Keys /\ s.epoch \in 0..2
          /\ s.head \in 0..2 /\ s.effects \in 0..2
PGSourceFence == /\ (s.effects>0 => s.committedSafe) /\ (s.staged#{} => s.stageSafe) /\ s.journalSafe
PGExactEvidence == s.anchor#0 => s.committedExact /\ s.anchor=1
PGAtomicKeys == s.kind#"noop" => ((s.effects=0 => s.db={}) /\ (s.effects>0 => s.db=Keys))
PGNoOpSideEffects == s.reply="noop" => s.noOpAdmissionSafe /\ s.predecessor /\ s.db=Keys /\ s.effects=0 /\ s.durable={} /\ s.head=0 /\ ~s.authority /\ s.anchor=0
PGUnknownRecovery == /\ s.effects<=1 /\ (s.reply \in {"success","recovered"} => s.effects=1 /\ s.anchor=1 /\ s.authority /\ s.req=s.committedReq)
                     /\ (s.reply="recovered" => s.recoveryHead=1 /\ s.recoveryHead=s.head /\ s.recoveryReq=s.committedReq /\ s.recoveryAnchor=1 /\ s.recoveryAnchor=s.anchor /\ s.recoveryFresh /\ s.recoverySource /\ s.recoveryFence)
PGExemptionsAndTerminal == ~s.fk /\ s.exemptions /\ ~s.terminal /\ ~s.b /\ ~s.put
PGAuthorityAtomic == /\ (s.authority <=> s.effects>0) /\ (s.anchor#0 <=> s.effects>0)
                     /\ (s.effects>0 => "journal" \in s.durable)
NoWitnessNoOp == s.reply#"noop"
NoWitnessCommitA == ~(s.op="A" /\ s.effects=1)
NoWitnessCommitK == ~(s.op="K" /\ s.effects=1)
NoWitnessRollback == ~(s.secondFailed /\ s.effects=0 /\ s.db={} /\ "journal" \in s.durable)
NoWitnessRecovery == s.reply#"recovered"
NoWitnessStale == s.reply#"stale"
NoWitnessLateAttack == ~s.finalAttack
NoWitnessBlockedAttackCommit == ~(s.effects=1 /\ s.finalAttack /\ s.attackKind \in {"schema","role"})
NoWitnessGuardAbort == ~(s.finalAttack /\ s.attackKind="guard" /\ s.reply="failed" /\ s.effects=0)
NoWitnessStaleHead == ~(s.phase="done" /\ s.reply="failed" /\ s.boundHead#s.head /\ s.identity /\ s.predecessor /\ s.closureProof="closed")
NoWitnessMissingColumn == ~(s.kind="missing-column" /\ s.reply="blocked" /\ s.identity /\ s.predecessor /\ s.boundHead=s.head /\ s.closureProof="closed" /\ s.durable={})
NoWitnessPreA == ~(s.op="K" /\ ~s.predecessor /\ s.kind="repair" /\ s.reply="blocked" /\ s.durable={} /\ s.identity /\ s.boundHead=s.head /\ s.closureProof="closed")
NoWitnessPreANoop == ~(s.op="K" /\ ~s.predecessor /\ s.kind="noop" /\ s.reply="blocked" /\ s.durable={} /\ s.identity /\ s.boundHead=s.head /\ s.closureProof="closed")
NoWitnessMismatch == ~(s.kind="mismatch" /\ s.reply="failed" /\ s.identity /\ s.predecessor /\ s.boundHead=s.head /\ s.closureProof="closed" /\ s.durable={})
NoWitnessUnknownAuthority == ~(s.closureProof="unknown" /\ s.reply="blocked" /\ s.identity /\ s.predecessor /\ s.boundHead=s.head /\ s.kind="repair" /\ s.durable={})
NoWitnessDeniedAuthority == ~(s.closureProof="denied" /\ s.reply="blocked" /\ s.identity /\ s.predecessor /\ s.boundHead=s.head /\ s.kind="repair" /\ s.durable={})
NoWitnessStaleSuccessor == ~(s.reply="stale" /\ s.recoveryHead=2 /\ s.recoveryReq=s.committedReq /\ s.recoveryAnchor=1 /\ s.recoveryFresh /\ s.recoverySource /\ s.recoveryFence)
NoWitnessBlockedRoleCommit == ~(s.effects=1 /\ s.finalAttack /\ s.attackKind="role")
NoWitnessNoOpInvalidTrust == ~(s.op="K" /\ s.kind="noop" /\ s.predecessor /\ ~s.identity /\ s.closureProof="closed" /\ s.boundHead=s.head /\ s.reply="failed" /\ s.durable={} /\ ~s.noOpAdmissionSafe)
NoWitnessNoOpUnknownAuthority == ~(s.op="K" /\ s.kind="noop" /\ s.predecessor /\ s.identity /\ s.closureProof="unknown" /\ s.boundHead=s.head /\ s.reply="blocked" /\ s.durable={} /\ ~s.noOpAdmissionSafe)
NoWitnessRetry == ~(s.retried /\ s.effects=1)
=============================================================================

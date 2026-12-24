----------------------------- MODULE FreshInit -----------------------------
EXTENDS Naturals, FiniteSets, TLC
CONSTANT Fault
VARIABLE s
Actors == {1,2}
NoID == "none"
ActualID == "actual-v18-id"
OldID == "legacy-id"
AllocToken == "fresh-generation-1"
OldToken == "preexisting-resource"
Init == s = [mode |-> "fresh", reservation |-> FALSE, claims |-> {}, intent |-> "exact", conflict |-> FALSE, restarted |-> FALSE, allocUnknown |-> FALSE, pg |-> FALSE, root |-> FALSE,
 pgToken |-> NoID, rootToken |-> NoID, receiptToken |-> NoID, aborted |-> FALSE,
 schema |-> FALSE, id |-> NoID, finalizedId |-> NoID, receipt |-> NoID, pending |-> {}, unknown |-> FALSE,
 authority |-> NoID, provenance |-> NoID, commits |-> 0, readback |-> FALSE,
 locator |-> FALSE, locatorID |-> NoID, staleAttempt |-> FALSE, ingress |-> FALSE, cancel |-> "none", fence |-> FALSE,
 proof |-> FALSE, cleanup |-> "none", released |-> FALSE, retried |-> FALSE]
 \/ s = [mode |-> "ordinary", reservation |-> FALSE, claims |-> {}, intent |-> "exact", conflict |-> FALSE, restarted |-> FALSE, allocUnknown |-> FALSE, pg |-> FALSE, root |-> FALSE,
 pgToken |-> NoID, rootToken |-> NoID, receiptToken |-> NoID, aborted |-> FALSE,
 schema |-> FALSE, id |-> NoID, finalizedId |-> NoID, receipt |-> NoID, pending |-> {}, unknown |-> FALSE,
 authority |-> NoID, provenance |-> NoID, commits |-> 0, readback |-> FALSE,
 locator |-> FALSE, locatorID |-> NoID, staleAttempt |-> FALSE, ingress |-> TRUE, cancel |-> "none", fence |-> FALSE,
 proof |-> FALSE, cleanup |-> "none", released |-> FALSE, retried |-> FALSE]
Fresh == s.mode = "fresh"
Unfenced == ~s.fence
NoAuthority == s.authority = NoID
Reserve == /\ Fresh /\ ~s.reservation /\ Unfenced
           /\ s' = [s EXCEPT !.reservation = TRUE, !.claims = {1}]
AllocatePG == /\ Fresh /\ s.reservation /\ ~s.pg /\ Unfenced /\ ~s.allocUnknown
              /\ s' = [s EXCEPT !.pg = TRUE, !.pgToken = IF Fault = "WrongAllocation" THEN OldToken ELSE AllocToken]
AllocateRoot == /\ Fresh /\ s.reservation /\ ~s.root /\ Unfenced /\ ~s.allocUnknown
                /\ s' = [s EXCEPT !.root = TRUE, !.rootToken = AllocToken]
LoseAllocationReply == /\ Fresh /\ s.reservation /\ (s.pg \/ s.root) /\ ~s.schema /\ ~s.allocUnknown /\ Unfenced
                       /\ s' = [s EXCEPT !.allocUnknown = TRUE]
VerifyAllocation == /\ Fresh /\ s.allocUnknown
                    /\ s' = [s EXCEPT !.allocUnknown = FALSE]
Schema == /\ Fresh /\ s.pg /\ ~s.schema /\ Unfenced /\ ~s.allocUnknown
          /\ s' = [s EXCEPT !.schema = TRUE, !.id = ActualID]
FinalizeTarget == /\ Fresh /\ s.schema /\ s.id = ActualID /\ s.pgToken = AllocToken /\ s.rootToken = AllocToken
                  /\ s.finalizedId = NoID /\ Unfenced
                  /\ s' = [s EXCEPT !.finalizedId = s.id]
RootReady == /\ Fresh /\ s.pg /\ s.root /\ s.receipt = NoID /\ Unfenced
             /\ (s.finalizedId = ActualID \/ Fault = "OldReceipt")
             /\ s' = [s EXCEPT !.receipt = IF Fault = "OldReceipt" THEN OldID ELSE s.finalizedId, !.receiptToken = AllocToken]
Admit(i) == /\ Fresh /\ s.receipt # NoID /\ NoAuthority /\ Unfenced /\ ~s.unknown
            /\ i \notin s.pending
            /\ s' = [s EXCEPT !.pending = @ \cup {i}]
(* Actual transaction commits atomically with bound provenance, not reply delivery.
   Admission alone never grants durable activation. *)
NativeCommit(i) == /\ Fresh /\ i \in s.pending /\ (Unfenced \/ Fault = "StaleActivation")
                   /\ s.receipt = s.id /\ s.id = ActualID /\ s.pg /\ s.root /\ s.pgToken = AllocToken /\ s.rootToken = AllocToken /\ s.receiptToken = AllocToken
                   /\ (NoAuthority \/ (Fault = "DualCommit" /\ s.commits < 2))
                   /\ s' = [s EXCEPT !.authority = s.id,
                      !.provenance = IF Fault = "HistoricalFallback" THEN OldID ELSE s.receipt,
                      !.commits = @ + 1, !.pending = @ \ {i}, !.unknown = TRUE,
                      !.readback = FALSE]
Abort(i) == /\ Fresh /\ i \in s.pending
            /\ s' = [s EXCEPT !.pending = @ \ {i}, !.unknown = TRUE, !.aborted = TRUE]
(* Exact readback of a resolved native outcome, no replay. No lookup of old authority. *)
Readback == /\ Fresh /\ s.unknown /\ s.pending = {}
            /\ s' = [s EXCEPT !.unknown = FALSE, !.readback = ~NoAuthority]
DeriveLocator == /\ Fresh /\ ~s.locator /\ s.root /\ s.pg
                 /\ ((~NoAuthority /\ s.readback /\ ~s.unknown) \/ Fault = "PrematurePointer")
                 /\ s' = [s EXCEPT !.locator = TRUE, !.locatorID = IF Fault = "WrongLocator" THEN OldID ELSE s.authority]
Serve == /\ Fresh /\ ~s.ingress
         /\ ((s.locator /\ s.locatorID = s.id /\ ~NoAuthority /\ s.readback /\ ~s.unknown /\ s.root /\ s.pg) \/ Fault = "PrematureIngress")
         /\ s' = [s EXCEPT !.ingress = TRUE]
StaleAttempt == /\ Fresh /\ s.fence /\ s.receipt # NoID /\ ~s.staleAttempt
                /\ s' = [s EXCEPT !.staleAttempt = TRUE,
                      !.pending = IF Fault = "StaleActivation" THEN @ \cup {1} ELSE @]
Retry == /\ Fresh /\ ~s.retried /\ s.reservation
         /\ s' = [s EXCEPT !.retried = TRUE]
ConflictAttempt == /\ Fresh /\ s.reservation /\ ~s.conflict
                   /\ s' = [s EXCEPT !.conflict = TRUE,
                       !.claims = IF Fault = "DualAllocation" THEN @ \cup {2} ELSE @,
                       !.intent = IF Fault = "WrongRetry" THEN "changed" ELSE @]
Restart == /\ Fresh /\ s.reservation /\ ~s.restarted
           /\ s' = [s EXCEPT !.restarted = TRUE]
CancelRequest == /\ Fresh /\ s.reservation /\ s.cancel = "none"
                 /\ s' = [s EXCEPT !.cancel = "requested"]
CancelReject == /\ Fresh /\ s.cancel = "requested" /\ ~NoAuthority /\ ~s.unknown /\ s.pending = {}
                /\ s' = [s EXCEPT !.cancel = "rejected"]
EffectiveCancel == /\ Fresh /\ s.cancel = "requested" /\ NoAuthority /\ ~s.fence
                   /\ ((s.pending = {} /\ ~s.unknown) \/ (Fault = "CancelWhileUnknown" /\ s.unknown) \/ (Fault = "CancelWhileInFlight" /\ s.pending # {}))
                   /\ s' = [s EXCEPT !.fence = TRUE, !.cancel = "effective"]
(* Positive absence proof after durable fence; mutant illustrates read/commit/delete race. *)
AbsenceProof == /\ Fresh /\ ~s.proof /\ NoAuthority /\ s.pending = {} /\ ~s.unknown /\ ~s.allocUnknown
                /\ (s.fence \/ (Fault = "RacyCleanup" /\ s.cancel = "requested"))
                /\ s' = [s EXCEPT !.proof = TRUE]
BeginClean == /\ Fresh /\ s.proof /\ s.cleanup = "none"
              /\ (s.fence \/ Fault = "RacyCleanup")
              /\ s' = [s EXCEPT !.cleanup = "pending"]
(* physical effect versus caller knowledge; uncertain cleanup never releases claims *)
CleanKnown == /\ Fresh /\ s.cleanup = "pending"
              /\ s' = [s EXCEPT !.pg = FALSE, !.root = FALSE, !.cleanup = "known", !.released = TRUE]
CleanUnknown == /\ Fresh /\ s.cleanup = "pending"
                /\ s' \in { [s EXCEPT !.cleanup = "unknown"],
                             [s EXCEPT !.cleanup = "unknown", !.pg = FALSE, !.root = FALSE] }
ResolveCleanup == /\ Fresh /\ s.cleanup = "unknown" /\ ~s.pg /\ ~s.root /\ s.fence
                  /\ s' = [s EXCEPT !.cleanup = "known", !.released = TRUE]
UnsafeUnknownRelease == /\ Fresh /\ Fault = "UnknownCleanup" /\ s.cleanup = "unknown" /\ ~s.released
                        /\ s' = [s EXCEPT !.released = TRUE, !.fence = FALSE]
Next == Reserve \/ AllocatePG \/ AllocateRoot \/ LoseAllocationReply \/ VerifyAllocation \/ Schema \/ FinalizeTarget \/ RootReady
        \/ (\E i \in Actors: Admit(i) \/ NativeCommit(i) \/ Abort(i))
        \/ Readback \/ DeriveLocator \/ Serve \/ StaleAttempt \/ Retry \/ ConflictAttempt \/ Restart \/ CancelRequest \/ CancelReject
        \/ EffectiveCancel \/ AbsenceProof \/ BeginClean \/ CleanKnown \/ CleanUnknown
        \/ ResolveCleanup \/ UnsafeUnknownRelease
        \/ ((s.mode = "ordinary" \/ s.ingress \/ s.cleanup \in {"known","unknown"} \/ s.allocUnknown) /\ UNCHANGED s)
Spec == Init /\ [][Next]_s
TypeOK == /\ s.mode \in {"fresh","ordinary"}
          /\ s.claims \subseteq Actors /\ s.intent \in {"exact","changed"} /\ s.conflict \in BOOLEAN /\ s.restarted \in BOOLEAN /\ s.allocUnknown \in BOOLEAN
          /\ s.reservation \in BOOLEAN /\ s.pg \in BOOLEAN /\ s.root \in BOOLEAN /\ s.schema \in BOOLEAN
          /\ s.pgToken \in {NoID,AllocToken,OldToken} /\ s.rootToken \in {NoID,AllocToken} /\ s.receiptToken \in {NoID,AllocToken} /\ s.aborted \in BOOLEAN
          /\ s.finalizedId \in {NoID, ActualID}
          /\ s.id \in {NoID, ActualID} /\ s.receipt \in {NoID, ActualID, OldID}
          /\ s.pending \subseteq Actors /\ s.unknown \in BOOLEAN
          /\ s.authority \in {NoID, ActualID} /\ s.provenance \in {NoID, ActualID, OldID}
          /\ s.commits \in 0..2 /\ s.readback \in BOOLEAN /\ s.locator \in BOOLEAN /\ s.locatorID \in {NoID,ActualID,OldID} /\ s.staleAttempt \in BOOLEAN /\ s.ingress \in BOOLEAN
          /\ s.cancel \in {"none","requested","rejected","effective"} /\ s.fence \in BOOLEAN
          /\ s.proof \in BOOLEAN /\ s.cleanup \in {"none","pending","unknown","known"}
          /\ s.released \in BOOLEAN /\ s.retried \in BOOLEAN
ExactAllocation == /\ (s.pg => s.pgToken = AllocToken) /\ (s.root => s.rootToken = AllocToken)
                   /\ (s.receipt # NoID => (s.pgToken = AllocToken /\ s.rootToken = AllocToken /\ s.receiptToken = AllocToken))
UniqueReservation == /\ s.claims = (IF s.reservation THEN {1} ELSE {}) /\ s.intent = "exact"
FinalizedAfterNative == s.finalizedId # NoID => (s.schema /\ s.id = ActualID /\ s.finalizedId = s.id)
ReceiptBindsActual == s.receipt # NoID => (s.schema /\ s.id = ActualID /\ s.receipt = s.id /\ s.finalizedId = s.id /\ s.reservation)
SingleAuthority == /\ s.commits <= 1 /\ ((s.commits = 1) <=> ~NoAuthority)
BoundProvenance == ~NoAuthority => (s.authority = s.id /\ s.provenance = s.receipt /\ s.receipt = ActualID)
Visibility == Fresh => (/\ (s.locator => (~NoAuthority /\ s.readback /\ ~s.unknown /\ s.root /\ s.pg))
                        /\ (s.ingress => (s.locator /\ s.locatorID = s.id /\ ~NoAuthority /\ s.readback /\ ~s.unknown)))
LocatorMatches == s.locator => (s.locatorID = s.id /\ s.locatorID = ActualID)
NoCommitAfterCancel == s.fence => NoAuthority
CancelExclusion == s.fence => (NoAuthority /\ s.pending = {} /\ ~s.unknown /\ s.cancel = "effective")
FenceIrreversible == s.cancel = "effective" => s.fence
ProofRequiresFence == s.proof => s.fence
UnknownAllocationQuarantine == s.allocUnknown => (s.finalizedId = NoID /\ s.receipt = NoID /\ NoAuthority /\ ~s.proof /\ ~s.released)
UnknownRetains == s.unknown => (s.pg /\ s.root /\ ~s.released /\ ~s.fence)
NoDeleteCommitted == ~NoAuthority => (s.pg /\ s.root /\ ~s.released)
CleanupRequiresProof == s.cleanup # "none" => (s.fence /\ s.proof /\ NoAuthority /\ ~s.unknown)
UnknownCleanupQuarantine == s.cleanup = "unknown" => (s.fence /\ ~s.released)
ReleasedProved == s.released => (s.cleanup = "known" /\ ~s.pg /\ ~s.root /\ s.fence /\ NoAuthority)
OrdinaryUnaffected == s.mode = "ordinary" => (s.ingress /\ ~s.reservation /\ ~s.pg /\ ~s.root /\ ~s.schema /\ s.id = NoID /\ s.receipt = NoID /\ s.pending = {} /\ ~s.unknown /\ NoAuthority /\ s.provenance = NoID /\ s.commits = 0 /\ ~s.locator /\ ~s.fence /\ s.cancel = "none" /\ s.cleanup = "none")
WCommit == ~(Fresh /\ s.ingress /\ s.commits = 1 /\ s.retried /\ s.restarted)
WUnknownCommit == ~(Fresh /\ s.unknown /\ s.commits = 1 /\ ~s.ingress)
WCancelFirst == ~(s.fence /\ s.cleanup = "known" /\ s.retried /\ s.staleAttempt /\ NoAuthority)
WCommitFirst == ~(s.commits = 1 /\ s.cancel = "rejected" /\ s.ingress)
WCancelPending == ~(s.cancel = "requested" /\ s.pending # {} /\ ~s.fence)
WUnknownCancelPending == ~(s.cancel = "requested" /\ s.unknown /\ ~s.fence)
WUnknownCleanup == ~(s.cleanup = "unknown" /\ s.fence /\ ~s.released)
WOrdinary == ~(s.mode = "ordinary" /\ s.ingress)
WTwoAttempts == ~(Cardinality(s.pending) = 2)
WAbortRecovery == ~(Fresh /\ s.receipt # NoID /\ s.aborted /\ s.retried /\ ~s.unknown /\ s.fence /\ s.cleanup = "known")
WPGFirst == ~(Fresh /\ s.pg /\ ~s.root /\ s.schema)
WRootFirst == ~(Fresh /\ s.root /\ ~s.pg)
WAllocationUnknown == ~(s.allocUnknown /\ (s.pg \/ s.root) /\ ~s.ingress /\ ~s.released)
WConflict == ~(s.conflict /\ s.claims = {1} /\ s.intent = "exact")
WSchemaRestart == ~(s.schema /\ s.restarted /\ s.finalizedId = NoID /\ s.receipt = NoID)
WUnknownCleanupRetained == ~(s.cleanup = "unknown" /\ s.pg /\ s.root /\ s.fence /\ ~s.released)
WCommitReadback == ~(Fresh /\ s.commits = 1 /\ s.readback /\ ~s.unknown /\ s.locator /\ s.ingress)
=============================================================================

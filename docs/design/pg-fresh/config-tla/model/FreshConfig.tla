------------------------------ MODULE FreshConfig ------------------------------
EXTENDS Naturals, FiniteSets, TLC
CONSTANT Fault
VARIABLE s
Workers == {1,2}
Keys == {1,2}
Scopes == {1,2}
Actors == {"owner","reader"}
None == <<"none",0,0,0,0,0,0>>
(* actor,key,target scope,expected predecessor,normalized intent/digest token,role target,config valid token *)
Commands == {
 <<"owner",1,1,0,1,1,1>>, <<"owner",2,1,0,2,1,1>>,
 <<"owner",1,1,0,2,1,1>>, <<"owner",2,1,1,2,1,1>>,
 <<"owner",1,2,0,1,2,1>>, <<"owner",2,2,1,2,2,1>>,
 <<"owner",1,2,0,1,1,1>>, <<"reader",1,1,0,1,1,1>>,
 <<"reader",2,2,0,1,2,1>>, <<"owner",2,1,0,1,1,0>>
}
Key(r)==r[2]
Target(r)==r[3]
Expected(r)==r[4]
Intent(r)==r[5]
Role(r)==r[6]
ConfigOK(r)==r[7]=1
Op(r)==IF Expected(r)=0 THEN "create" ELSE "save"
AllowedWrite(r)==r[1]="owner" /\ s.revoked # Target(r)
AllowedRead(a,t)==(a="owner" /\ s.revoked # t) \/ (a="reader" /\ t=2)
RoleOK(r)==Role(r)=Target(r) /\ s.roleChanged # Target(r)
Version(r,rev)==<<Target(r),rev,Intent(r),Role(r)>>
NoReceipt==[cmd |-> None,w |-> 0,rev |-> 0]
Receipt(r,w,rev)==[cmd |-> r,w |-> w,rev |-> rev]
HasReceipt(r)==s.receipts[Key(r)]#NoReceipt
Exact(r)==HasReceipt(r) /\ s.receipts[Key(r)].cmd=r
Event(w,r,rev)==[w |-> w,cmd |-> r,rev |-> rev,before |-> s.head[Target(r)],
                 authorized |-> AllowedWrite(r),roleOK |-> RoleOK(r),configOK |-> ConfigOK(r)]
Init==s=[phase |-> [w \in Workers |-> "idle"], req |-> [w \in Workers |-> None],
         outcome |-> [w \in Workers |-> "none"], preparedAuth |-> [w \in Workers |-> FALSE], preparedRole |-> [w \in Workers |-> FALSE], head |-> [t \in Scopes |-> 0],
         versions |-> {}, effects |-> {}, audit |-> {}, receipts |-> [k \in Keys |-> NoReceipt],
         revoked |-> 0, roleChanged |-> 0, disclosures |-> {}, absenceProofs |-> {}, deniedReplay |-> {}, deniedOriginal |-> {}, historyRead |-> {},
         legacyAttempt |-> FALSE, runAttempt |-> FALSE, legacyEffect |-> FALSE, runEffect |-> FALSE,
         overwritten |-> FALSE]

Start(w,r)== /\ s.phase[w]="idle"
             /\ s'=[s EXCEPT !.phase[w]="prepared",!.req[w]=r,!.preparedAuth[w]=AllowedWrite(r),!.preparedRole[w]=RoleOK(r)]
Revoke(t)== /\ s.revoked=0 /\ s'=[s EXCEPT !.revoked=t]
RoleChange(t)== /\ s.roleChanged=0 /\ s'=[s EXCEPT !.roleChanged=t]
TransportLost(w)== /\ s.phase[w]="prepared"
                   /\ s'=[s EXCEPT !.phase[w]="lost"]
Abort(w)== /\ s.phase[w] \in {"prepared","lost"}
           /\ s'=[s EXCEPT !.phase[w]=IF s.phase[w]="lost" THEN "unknown" ELSE "done",
                         !.outcome[w]=IF s.phase[w]="lost" THEN "unknown" ELSE "aborted"]

(* Atomic native recheck at commit; request/predecessor may have been prepared earlier. *)
Commit(w)== /\ s.phase[w] \in {"prepared","lost"}
 /\ LET r==s.req[w]
        k==Key(r)
        t==Target(r)
        authorized==AllowedWrite(r) \/ (Fault="UnauthorizedWrite" /\ r[1]="reader") \/ (Fault="RevokedWrite" /\ s.preparedAuth[w])
        roleOK==RoleOK(r) \/ (Fault="RoleDrift" /\ s.preparedRole[w]) \/ (Fault="WrongRole" /\ Role(r)#Target(r))
        configOK==ConfigOK(r) \/ Fault="UnsupportedConfig"
        rejectPhase==IF s.phase[w]="lost" THEN "unknown" ELSE "done"
        existing==HasReceipt(r)
        actualOtherReplay==Exact(r) /\ s.receipts[k].w#w
        replay==existing /\ (Exact(r) \/ Fault="WrongReplay")
        stale==s.head[t]#Expected(r)
        dup==Fault="Duplicate" /\ Exact(r)
        rev==Expected(r)+1
        ev==Event(w,r,rev)
        nextPhase==IF s.phase[w]="lost" THEN "unknown" ELSE "reply"
    (* Deliberately ordered decisions: auth before inspecting receipt outcome;
       exact replay before conflict; role/config checks before native CAS. *)
    IN IF ~authorized /\ ~(Fault="RevokedReplay" /\ actualOtherReplay) THEN
             s'=[s EXCEPT !.phase[w]=rejectPhase,!.outcome[w]=IF rejectPhase="unknown" THEN "unknown" ELSE "denied",
                 !.deniedReplay=IF actualOtherReplay THEN @ \cup {w} ELSE @]
       ELSE IF replay /\ ~dup THEN
             s'=[s EXCEPT !.phase[w]=nextPhase,!.outcome[w]=IF nextPhase="unknown" THEN "unknown" ELSE "replay"]
       ELSE IF existing /\ ~dup THEN
             s'=[s EXCEPT !.phase[w]=rejectPhase,!.outcome[w]=IF rejectPhase="unknown" THEN "unknown" ELSE "conflict"]
       ELSE IF ~roleOK THEN
             s'=[s EXCEPT !.phase[w]=rejectPhase,!.outcome[w]=IF rejectPhase="unknown" THEN "unknown" ELSE "role-denied"]
       ELSE IF ~configOK THEN
             s'=[s EXCEPT !.phase[w]=rejectPhase,!.outcome[w]=IF rejectPhase="unknown" THEN "unknown" ELSE "config-denied"]
       ELSE IF stale /\ Fault#"StaleCAS" /\ ~dup THEN
             s'=[s EXCEPT !.phase[w]=rejectPhase,!.outcome[w]=IF rejectPhase="unknown" THEN "unknown" ELSE "stale"]
       ELSE
             s'=[s EXCEPT !.phase[w]=nextPhase,!.outcome[w]=IF nextPhase="unknown" THEN "unknown" ELSE "new",
                 !.head[t]=rev,!.versions=@ \cup {Version(r,rev)},!.effects=@ \cup {ev},
                 !.audit=IF Fault="NoAudit" THEN @ ELSE @ \cup {w},
                 !.receipts[k]=IF Fault="ReceiptOmitted" THEN @ ELSE Receipt(r,w,rev)]
(* Actual commit and reply are separate. Losing reply does not create another effect. *)
LoseReply(w)== /\ s.phase[w]="reply"
               /\ s'=[s EXCEPT !.phase[w]="unknown",!.outcome[w]="unknown"]
Resolve(w)== /\ s.phase[w] \in {"reply","unknown"}
 /\ LET r==s.req[w]
        readOK==AllowedWrite(r)
        exact==Exact(r)
        otherReplay==exact /\ s.receipts[Key(r)].w#w
        originalResponse==exact /\ s.receipts[Key(r)].w=w
        permit==(readOK \/ (Fault="RevokedReplay" /\ otherReplay) \/ (Fault="RevokedOriginalResponse" /\ originalResponse)) /\ (exact \/ (Fault="WrongReplay" /\ HasReceipt(r)))
        disclosure==[w |-> w,cmd |-> r,record |-> s.receipts[Key(r)],
                     authorized |-> readOK,exact |-> exact,fromUnknown |-> s.phase[w]="unknown",
                     freshReadback |-> s.phase[w]="unknown" /\ Fault#"NoFreshReadback"]
    IN IF permit THEN
          s'=[s EXCEPT !.phase[w]="done",!.outcome[w]=IF s.phase[w]="unknown" THEN "recovered" ELSE "success",
                  !.disclosures=@ \cup {disclosure}]
       ELSE s'=[s EXCEPT !.phase[w]="done",
                  !.outcome[w]=IF ~readOK THEN "denied" ELSE IF HasReceipt(r) THEN "conflict" ELSE IF s.phase[w]="unknown" THEN "recovered-abort" ELSE "aborted",
                  !.deniedOriginal=IF ~readOK /\ originalResponse THEN @ \cup {w} ELSE @,
                  !.deniedReplay=IF ~readOK /\ otherReplay THEN @ \cup {w} ELSE @,
                  !.absenceProofs=IF readOK /\ ~HasReceipt(r) /\ s.phase[w]="unknown"
                     THEN @ \cup {[w |-> w,cmd |-> r,fresh |-> Fault#"NoFreshAbortReadback",nativeEnded |-> TRUE,absent |-> ~HasReceipt(r)]} ELSE @]
ReadHistory(a,t)== /\ s.historyRead={}
                   /\ LET authorized==AllowedRead(a,t)
                          shown==authorized \/ Fault="WrongReadScope"
                      IN s'=[s EXCEPT !.historyRead={[actor |-> a,scope |-> t,authorized |-> authorized,shown |-> shown]}]
LegacyAttempt== /\ ~s.legacyAttempt
                /\ s'=[s EXCEPT !.legacyAttempt=TRUE,!.legacyEffect=(Fault="LegacyBypass")]
RunAttempt== /\ ~s.runAttempt
             /\ s'=[s EXCEPT !.runAttempt=TRUE,!.runEffect=(Fault="RunBypass")]
BlindUnknown== /\ Fault="BlindUnknown"
               /\ \E w \in Workers:
                    /\ s.phase[w]="unknown" /\ Exact(s.req[w])
                    /\ LET r==s.req[w] ev==Event(w,r,Expected(r)+1)
                       IN s'=[s EXCEPT !.effects=@ \cup {ev},!.phase[w]="reply"]
HistoricalOverwrite== /\ Fault="Overwrite" /\ ~s.overwritten /\ s.versions#{}
                      /\ \E v \in s.versions:
                           s'=[s EXCEPT !.overwritten=TRUE,!.versions=(@\{v}) \cup {<<v[1],v[2],3,v[4]>>}]
Next== \/ \E w \in Workers,r \in Commands: Start(w,r)
       \/ \E w \in Workers: TransportLost(w) \/ Abort(w) \/ Commit(w) \/ LoseReply(w) \/ Resolve(w)
       \/ \E t \in Scopes: Revoke(t) \/ RoleChange(t)
       \/ \E a \in Actors,t \in Scopes: ReadHistory(a,t)
       \/ LegacyAttempt \/ RunAttempt \/ HistoricalOverwrite \/ BlindUnknown
       \/ (\A w \in Workers:s.phase[w]="done") /\ UNCHANGED s
Spec==Init /\ [][Next]_s

TypeOK== /\ s.phase \in [Workers -> {"idle","prepared","lost","unknown","reply","done"}]
         /\ s.req \in [Workers -> Commands \cup {None}]
         /\ s.head \in [Scopes -> 0..2]
         /\ s.revoked \in 0..2 /\ s.roleChanged \in 0..2
OneKeyEffect==\A e,f \in s.effects: Key(e.cmd)=Key(f.cmd) => e=f
NoStaleCAS==\A e \in s.effects: e.before=Expected(e.cmd) /\ e.rev=e.before+1
AuthorizedRole==\A e \in s.effects: e.authorized /\ e.roleOK /\ e.configOK
ImmutableVersions== /\ s.versions={Version(e.cmd,e.rev):e \in s.effects}
                    /\ \A v,u \in s.versions:(v[1]=u[1] /\ v[2]=u[2]) => v=u
                    /\ \A t \in Scopes: LET revs=={v[2]:v \in {x \in s.versions:x[1]=t}}
                                         IN revs=1..s.head[t]
AtomicReceiptAudit== /\ s.audit={e.w:e \in s.effects}
                     /\ \A e \in s.effects:s.receipts[Key(e.cmd)]=Receipt(e.cmd,e.w,e.rev)
                     /\ \A k \in Keys:s.receipts[k]#NoReceipt =>
                         \E e \in s.effects:Key(e.cmd)=k /\ Receipt(e.cmd,e.w,e.rev)=s.receipts[k]
NoScopeReplay== /\ \A d \in s.disclosures:d.authorized /\ d.exact /\ d.record.cmd=d.cmd /\ (d.fromUnknown => d.freshReadback)
                /\ \A h \in s.historyRead:h.shown => h.authorized
                /\ \A a \in s.absenceProofs:a.fresh /\ a.nativeEnded /\ a.absent
NoLegacyOrRunEffect==~s.legacyEffect /\ ~s.runEffect

WCreateSave==~(s.head[1]=2 /\ Cardinality(s.effects)=2)
WTwoScopes==~(s.head[1]=1 /\ s.head[2]=1)
WReplay==~(Cardinality(s.effects)=1 /\ Cardinality(s.disclosures)=2 /\ s.req[1]=s.req[2])
WStaleLoser==~(Cardinality(s.effects)=1 /\ Key(s.req[1])#Key(s.req[2]) /\ Target(s.req[1])=Target(s.req[2]) /\ Expected(s.req[1])=Expected(s.req[2]) /\ "stale" \in {s.outcome[w]:w \in Workers})
WConflict==~(Cardinality(s.effects)=1 /\ "conflict" \in {s.outcome[w]:w \in Workers})
WRevokedReplay==~(Cardinality(s.effects)=1 /\ \E w \in s.deniedReplay:
                      s.outcome[w]="denied" /\ Exact(s.req[w]) /\ s.receipts[Key(s.req[w])].w#w /\ s.revoked=Target(s.req[w]))
WOriginalResponseDenied==~(Cardinality(s.effects)=1 /\ \E w \in s.deniedOriginal:
                      s.outcome[w]="denied" /\ Exact(s.req[w]) /\ s.receipts[Key(s.req[w])].w=w /\ s.revoked=Target(s.req[w]))
WRoleDriftDenied==~(\E w \in Workers:s.outcome[w]="role-denied" /\ s.preparedRole[w] /\ s.roleChanged=Target(s.req[w]))
WRevokedWriteDenied==~(\E w \in Workers:s.outcome[w]="denied" /\ s.preparedAuth[w] /\ s.revoked=Target(s.req[w]) /\ s.effects={})
WUnsupportedConfig==~("config-denied" \in {s.outcome[w]:w \in Workers})
WUnknownRecovered==~(Cardinality(s.effects)=1 /\ \E d \in s.disclosures:d.fromUnknown /\ d.record.w=d.w)
WAbortedUnknown==~(s.effects={} /\ \E a \in s.absenceProofs:a.fresh /\ a.absent /\ a.nativeEnded)
WScopedHistoryDeny==~(\E h \in s.historyRead:h.actor="reader" /\ h.scope=1 /\ ~h.shown)
WScopedHistoryAllow==~(\E h \in s.historyRead:h.actor="reader" /\ h.scope=2 /\ h.shown)
WLegacyRunDenied==~(s.legacyAttempt /\ s.runAttempt /\ ~s.legacyEffect /\ ~s.runEffect)
=============================================================================

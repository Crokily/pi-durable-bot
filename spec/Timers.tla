------------------------------- MODULE Timers -------------------------------
(***************************************************************************)
(* Timed wakes and routines, as src/gateway/timers.ts and                  *)
(* src/gateway/routines.ts keep them in bot_timers, bot_routines and       *)
(* bot_routine_runs. One routine, which wakes the bot with a note         *)
(* (Work = "note"), runs a command (Work = "run"), or starts a child       *)
(* (Work = "child"), and the process may die at any point.                 *)
(*                                                                        *)
(* A time of the routine is claimed in one transaction: next_at moves to  *)
(* the next time after now, and a run row is written: "woke" and a        *)
(* pending wake for a note, "running" for a command or a child, or        *)
(* "skipped" while the routine was still busy. So a crash never loses or  *)
(* repeats a time: every time before next_at is in exactly one run, and a  *)
(* run that starts late is for all the times that passed (TimesOnce,      *)
(* LateRun).                                                              *)
(*                                                                        *)
(* A routine is busy while its command or child works, or while its note  *)
(* wake is not fired yet: a run row "woke" with a pending timer. A child   *)
(* keeps the routine busy after its run row ended, until the child ends.   *)
(* A time is skipped only while it was busy (SkipWhileBusy).               *)
(*                                                                        *)
(* A failed run (a non-zero exit, a timeout, a command or child that      *)
(* could not start) sets failing and writes one pending wake, unless      *)
(* failing is already set; a run that succeeds clears it. So a failure    *)
(* streak wakes the bot once (FailureOnce, FailingFlag).                  *)
(*                                                                        *)
(* A wake fires like a timer: the bot gets it under timer:<id>, then the  *)
(* row is marked fired. pi-durable keeps one submission per ID, so a      *)
(* crash between the two gives the bot the same wake again, not a second  *)
(* one (taken). The agent's wake is not modelled: that it runs is the      *)
(* waker's (Debounce.tla, Inbox.tla).                                      *)
(*                                                                        *)
(* Assumptions:                                                           *)
(* - Time is whole ticks, and a routine's times are Every, 2*Every, ...   *)
(*   from when it was added. The model starts with the routine added at 0. *)
(* - The clock stops at Horizon, so the model is finite.                  *)
(* - After a crash, a child that started and did not end still works, as  *)
(*   pi-durable keeps children across a restart; a command does not.      *)
(* - A run the settle at the start marks stopped keeps no end time in the *)
(*   database; the model keeps when the crash stopped it, to check the    *)
(*   skip, in ended.                                                      *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    Every,      \* the routine's period
    Work,       \* "note", "run" or "child"
    Horizon,    \* the clock stops here
    MaxCrashes,
    MaxTimers   \* enough for every run to have its wake

ASSUME Every > 0 /\ Horizon >= Every /\ Work \in {"note", "run", "child"} /\ MaxTimers >= Horizon \div Every + 1

Outcomes == IF Work = "run" THEN {"exit", "failed"} ELSE IF Work = "child" THEN {"child", "error"} ELSE {}
Successes == IF Work = "run" THEN {"exit"} ELSE {"child"}
Failures == {"failed", "error"}

VARIABLES
    now,        \* the clock
    nextAt,     \* durable: bot_routines.next_at
    failing,    \* durable: bot_routines.failing
    runs,       \* durable: bot_routine_runs, in order: [due, times, started, result, ended]
    timers,     \* durable: bot_timers: [run, kind, created, state, firedAt]; a timer's ID is its index
    working,    \* in memory: the command runs, or the child is being started
    childWorks, \* in memory: the child the routine started works
    childEnd,   \* 0 while the child works, else when it ended
    taken,      \* the agent's wakes: pi-durable keeps one submission per ID
    deliveries, \* history: how often each wake was given
    crashes

vars == <<now, nextAt, failing, runs, timers, working, childWorks, childEnd, taken, deliveries, crashes>>

Init ==
    /\ now = 0
    /\ nextAt = Every
    /\ failing = 0
    /\ runs = <<>>
    /\ timers = <<>>
    /\ working = FALSE
    /\ childWorks = FALSE
    /\ childEnd = 0
    /\ taken = {}
    /\ deliveries = [k \in 1..MaxTimers |-> 0]
    /\ crashes = 0

Max(S) == CHOOSE x \in S : \A y \in S : y <= x

\* The running run, if one runs.
HasRunning == \E i \in 1..Len(runs) : runs[i].result = "running"
LastRunning == CHOOSE i \in 1..Len(runs) : runs[i].result = "running"
ChildStarted == \E i \in 1..Len(runs) : runs[i].result = "child"

\* A note wake that is not fired blocks its routine, also while it is delivered and not recorded.
PendingNoteWake == \E k \in 1..Len(timers) : timers[k].kind = "note" /\ timers[k].state # "fired"

\* A second passes.
Tick ==
    /\ now < Horizon
    /\ now' = now + 1
    /\ UNCHANGED <<nextAt, failing, runs, timers, working, childWorks, childEnd, taken, deliveries, crashes>>

\* routinesDue claims a time: next_at moves past now, and the run is kept, in one transaction. A note adds its wake in
\* the same transaction; a command or a child starts after it.
Due ==
    /\ now >= nextAt
    /\ LET times == (now - nextAt) \div Every + 1
           next == nextAt + times * Every
           busy == working \/ childWorks \/ PendingNoteWake
           result == IF busy THEN "skipped" ELSE IF Work = "note" THEN "woke" ELSE "running"
       IN /\ nextAt' = next
          /\ runs' = Append(runs, [due |-> nextAt, times |-> times, started |-> now, result |-> result, ended |-> IF result = "running" THEN 0 ELSE now])
          /\ timers' = IF result = "woke" THEN Append(timers, [run |-> Len(runs) + 1, kind |-> "note", created |-> now, state |-> "pending", firedAt |-> 0]) ELSE timers
          /\ working' = IF result = "running" THEN TRUE ELSE working
    /\ UNCHANGED <<now, failing, childWorks, childEnd, taken, deliveries, crashes>>

\* A command ended, or a child started or could not start: the run row is updated, and a failed run wakes the bot once
\* until a run succeeds. A child keeps the routine busy after this, until EndChild.
Finish(outcome) ==
    /\ HasRunning
    /\ working
    /\ outcome \in Outcomes
    /\ LET i == LastRunning
           bad == outcome \in Failures
       IN /\ runs' = [runs EXCEPT ![i].result = outcome, ![i].ended = now]
          /\ working' = FALSE
          /\ childWorks' = (outcome = "child") \/ childWorks
          /\ childEnd' = IF outcome = "child" THEN 0 ELSE childEnd
          /\ IF bad
                THEN IF failing = 0
                        THEN /\ failing' = 1
                             /\ timers' = Append(timers, [run |-> i, kind |-> "failure", created |-> now, state |-> "pending", firedAt |-> 0])
                        ELSE /\ failing' = failing /\ timers' = timers
                ELSE /\ failing' = 0 /\ timers' = timers
    /\ UNCHANGED <<now, nextAt, taken, deliveries, crashes>>

\* The child ended: it keeps the routine busy no more.
EndChild ==
    /\ Work = "child"
    /\ ChildStarted
    /\ childWorks
    /\ childWorks' = FALSE
    /\ childEnd' = now
    /\ UNCHANGED <<now, nextAt, failing, runs, timers, working, taken, deliveries, crashes>>

\* The agent gets the wake, then the row is marked fired. The ID is the timer's, so a second delivery is the same wake.
Deliver(k) ==
    /\ k \in 1..MaxTimers
    /\ k <= Len(timers)
    /\ timers[k].state = "pending"
    /\ timers' = [timers EXCEPT ![k].state = "delivering"]
    /\ taken' = taken \cup {k}
    /\ deliveries' = [deliveries EXCEPT ![k] = @ + 1]
    /\ UNCHANGED <<now, nextAt, failing, runs, working, childWorks, childEnd, crashes>>

Record(k) ==
    /\ k \in 1..MaxTimers
    /\ k <= Len(timers)
    /\ timers[k].state = "delivering"
    /\ timers' = [timers EXCEPT ![k].state = "fired", ![k].firedAt = now]
    /\ UNCHANGED <<now, nextAt, failing, runs, working, childWorks, childEnd, taken, deliveries, crashes>>

\* The process dies: a running run is stopped at the start (settleRoutines), a wake delivered but not recorded is
\* given again, and the in-memory work is gone, but a started child goes on.
Crash ==
    /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ runs' = [i \in 1..Len(runs) |-> IF runs[i].result = "running" THEN [runs[i] EXCEPT !.result = "stopped", !.ended = now] ELSE runs[i]]
    /\ timers' = [k \in 1..Len(timers) |-> IF timers[k].state = "delivering" THEN [timers[k] EXCEPT !.state = "pending"] ELSE timers[k]]
    /\ working' = FALSE
    /\ UNCHANGED <<now, nextAt, failing, childWorks, childEnd, taken, deliveries>>

Next == Tick \/ Due \/ EndChild \/ (\E outcome \in Outcomes : Finish(outcome)) \/ Crash \/ (\E k \in 1..MaxTimers : Deliver(k) \/ Record(k))

Spec == Init /\ [][Next]_vars
        /\ WF_vars(Tick)
        /\ WF_vars(Due)
        /\ WF_vars(EndChild)
        /\ WF_vars(\E outcome \in Outcomes : Finish(outcome))
        /\ \A k \in 1..MaxTimers : WF_vars(Deliver(k)) /\ WF_vars(Record(k))

\* Every time before next_at is in exactly one run, in order, and next_at is the next time.
TimesOnce ==
    /\ (Len(runs) = 0 => nextAt = Every)
    /\ (Len(runs) > 0 => runs[1].due = Every)
    /\ \A i \in 1..(Len(runs) - 1) : runs[i].due + runs[i].times * Every = runs[i + 1].due
    /\ (Len(runs) > 0 => runs[Len(runs)].due + runs[Len(runs)].times * Every = nextAt)

\* A run that starts late is for every time up to when it started, and says how many.
LateRun == \A i \in 1..Len(runs) : runs[i].started >= runs[i].due /\ runs[i].times = (runs[i].started - runs[i].due) \div Every + 1

\* The next time is after the last claim.
NextAfterClaim == (Len(runs) = 0) \/ nextAt > runs[Len(runs)].started

\* One run at a time, and one note wake.
OneAtATime ==
    /\ Cardinality({i \in 1..Len(runs) : runs[i].result = "running"}) <= 1
    /\ Cardinality({k \in 1..Len(timers) : timers[k].kind = "note" /\ timers[k].state # "fired"}) <= 1

\* A time is skipped only while the routine was busy: a run still ran, a note wake was not fired, or a child still
\* worked. A run's busy time is [started, ended], ended 0 while it goes on; a wake's is from created to firedAt; a
\* child's is from its start to childEnd.
SkipWhileBusy ==
    \A i \in 1..Len(runs) :
        runs[i].result = "skipped" =>
            \E j \in 1..(i - 1) :
                \/ runs[j].started <= runs[i].started /\ (runs[j].ended = 0 \/ runs[j].ended >= runs[i].started)
                \/ Work = "child" /\ runs[j].result = "child" /\ (childEnd = 0 \/ childEnd >= runs[i].started)
                \/ \E k \in 1..Len(timers) : timers[k].run = j /\ timers[k].kind = "note" /\ timers[k].created <= runs[i].started /\ (timers[k].firedAt = 0 \/ timers[k].firedAt >= runs[i].started)

\* Two failure wakes are in two failure streaks: a successful run is between them.
FailureOnce ==
    \A k, l \in 1..Len(timers) :
        k < l /\ timers[k].kind = "failure" /\ timers[l].kind = "failure" =>
            \E m \in (timers[k].run + 1)..(timers[l].run - 1) : runs[m].result \in Successes

\* failing is set exactly while the last ended run failed.
Ended == {i \in 1..Len(runs) : runs[i].result \in {"exit", "failed", "child", "error"}}
FailingFlag == failing = IF Ended = {} THEN 0 ELSE IF runs[Max(Ended)].result \in Failures THEN 1 ELSE 0

\* A wake is for the run that made it.
WakeForRun ==
    \A k \in 1..Len(timers) :
        /\ (timers[k].kind = "note" => runs[timers[k].run].result = "woke")
        /\ (timers[k].kind = "failure" => runs[timers[k].run].result \in Failures)

\* A wake the bot got is one wake: a second delivery of its ID changes nothing.
TakenOnce == \A k \in 1..MaxTimers : (k \in taken) <=> (deliveries[k] >= 1)

\* In the end every wake is fired and taken.
AllSettled == <>[](\A k \in 1..MaxTimers : k > Len(timers) \/ timers[k].state = "fired")
AllTaken == <>[](\A k \in 1..MaxTimers : k > Len(timers) \/ k \in taken)

=============================================================================

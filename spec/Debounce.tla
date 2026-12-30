------------------------------ MODULE Debounce ------------------------------
(***************************************************************************)
(* The grouping of src/gateway/waker.ts. Per place, the waker waits until  *)
(* Quiet after the last event, but never longer than Max after the first,  *)
(* then decides on the whole group at once. An event that mentions the bot,*)
(* is in a DM, or answers the bot (its button, menu, command or form was   *)
(* used) ends the wait when it comes, with itself in the group. So does    *)
(* every event in a call, which people speak in. An event                  *)
(* Pots has no word for, in a DM, waits as others do.                      *)
(* In a call that the bot's own model judges, a group waits as long as     *)
(* that model said, unless it has a word that it named. The bot's own      *)
(* words end that. This model does not show that wait.                     *)
(* Nor does it show what comes after a decision in a call that the bot is  *)
(* needed: while the person who said the words speaks on, the group waits  *)
(* up to 10 seconds, counted from its first words. New words join it and   *)
(* are decided with it; a wake for anything else takes it along. Nor that  *)
(* a wake in a call takes with it the edits of its messages that came      *)
(* while the judge decided: it shows the newest words of each message, so  *)
(* they are told.                                                          *)
(* Time is in whole seconds.                                               *)
(*                                                                         *)
(* Assumptions: a timer fires when it is due (a busy process can fire it a *)
(* little later; the model does not show that delay). The channel of such *)
(* an event runs: before it does, the event waits as others do, which      *)
(* Arrive models.                                                          *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    Places,
    Quiet,      \* settings.debounceMs, in seconds
    Max,        \* settings.debounceMaxMs, in seconds
    MaxEvents,  \* how many events arrive in a behavior
    LastArrival \* events arrive only until this time, so every group is due before the end

ASSUME Quiet > 0 /\ Max >= Quiet

Min(a, b) == IF a < b THEN a ELSE b

NoGroup == [first |-> 0, last |-> 0, n |-> 0]
NoWake == [first |-> 0, last |-> 0, n |-> 0, at |-> 0, atOnce |-> FALSE]

VARIABLES
    now,
    arrived,   \* events so far, in all places
    group,     \* per place: the events that wait (n = 0: none)
    lastWake,  \* per place: the last group the waker decided on (n = 0: none yet); atOnce: a mention, a DM or an answer ended it
    decided    \* events in decided groups, in all places

vars == <<now, arrived, group, lastWake, decided>>

Init ==
    /\ now = 0
    /\ arrived = 0
    /\ group = [p \in Places |-> NoGroup]
    /\ lastWake = [p \in Places |-> NoWake]
    /\ decided = 0

Waiting(p) == group[p].n > 0

\* When the timer of a waiting group fires: "Math.min(debounceMs, first + debounceMaxMs - now)" after the last event.
Due(p) == Min(group[p].last + Quiet, group[p].first + Max)

\* Waker.add: the first event of a place starts a group, the next ones join it and move its timer.
Arrive(p) ==
    /\ arrived < MaxEvents
    /\ now <= LastArrival
    /\ arrived' = arrived + 1
    /\ group' = [group EXCEPT ![p] = IF Waiting(p) THEN [@ EXCEPT !.last = now, !.n = @ + 1] ELSE [first |-> now, last |-> now, n |-> 1]]
    /\ UNCHANGED <<now, lastWake, decided>>

\* Waker.add, for an event that mentions the bot, is in a DM and is not one Pots has no word for, or answers the bot (its
\* button, menu, command or form was used), or is in a call: it joins the waiting group, or starts one, and the whole group is decided now.
ArriveAtOnce(p) ==
    /\ arrived < MaxEvents
    /\ now <= LastArrival
    /\ arrived' = arrived + 1
    /\ LET g == IF Waiting(p) THEN [group[p] EXCEPT !.last = now, !.n = @ + 1] ELSE [first |-> now, last |-> now, n |-> 1]
       IN /\ lastWake' = [lastWake EXCEPT ![p] = [first |-> g.first, last |-> g.last, n |-> g.n, at |-> now, atOnce |-> TRUE]]
          /\ decided' = decided + g.n
    /\ group' = [group EXCEPT ![p] = NoGroup]
    /\ UNCHANGED now

\* Waker.#flush: the timer fires and the whole group is decided at once.
Flush(p) ==
    /\ Waiting(p)
    /\ now = Due(p)
    /\ lastWake' = [lastWake EXCEPT ![p] = [first |-> group[p].first, last |-> group[p].last, n |-> group[p].n, at |-> now, atOnce |-> FALSE]]
    /\ decided' = decided + group[p].n
    /\ group' = [group EXCEPT ![p] = NoGroup]
    /\ UNCHANGED <<now, arrived>>

\* A second passes. A due timer fires before the clock moves on. The clock stops once nothing can arrive and nothing
\* waits, so the state space is finite.
Tick ==
    /\ now <= LastArrival + Max
    /\ \A p \in Places : Waiting(p) => now < Due(p)
    /\ now' = now + 1
    /\ UNCHANGED <<arrived, group, lastWake, decided>>

Next == (\E p \in Places : Arrive(p) \/ ArriveAtOnce(p) \/ Flush(p)) \/ Tick

Spec == Init /\ [][Next]_vars /\ WF_vars(Tick) /\ \A p \in Places : WF_vars(Flush(p))

\* While a group waits, the first event is at most Max old and the last at most Quiet old.
WaitLimits == \A p \in Places : Waiting(p) => now - group[p].first <= Max /\ now - group[p].last <= Quiet

\* A group is decided Quiet after its last event, or Max after its first, whichever comes first, and never before; a
\* group that a mention, a DM or an answer ended, when that event came.
WakeTiming ==
    \A p \in Places : lastWake[p].n > 0 =>
        lastWake[p].at = IF lastWake[p].atOnce THEN lastWake[p].last ELSE Min(lastWake[p].last + Quiet, lastWake[p].first + Max)

\* Groups of a place follow each other: the next group starts no earlier than the last one was decided.
GroupsInOrder == \A p \in Places : Waiting(p) /\ lastWake[p].n > 0 => group[p].first >= lastWake[p].at

RECURSIVE WaitingEvents(_)
WaitingEvents(S) == IF S = {} THEN 0 ELSE LET p == CHOOSE x \in S : TRUE IN group[p].n + WaitingEvents(S \ {p})

\* Every event is in exactly one group: decided, or waiting.
EveryEventOnce == arrived = decided + WaitingEvents(Places)

\* In the end nothing waits.
AllDecided == <>[](\A p \in Places : ~Waiting(p))

=============================================================================

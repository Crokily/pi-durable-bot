------------------------------- MODULE Timers -------------------------------
(***************************************************************************)
(* Timed wakes and routines, as src/gateway/timers.ts,                     *)
(* src/gateway/routines.ts and src/agent/children.ts keep them across      *)
(* Pots SQLite (bot_timers, bot_routines, bot_routine_runs) and            *)
(* pi-durable (wake submissions and live children).                        *)
(*                                                                         *)
(* Models:                                                                 *)
(* - A stopped period while the gateway is down: the clock still advances  *)
(*   and a child in pi-durable may end or work again (the agent starts     *)
(*   before the timers, src/bot/bot.ts Bot.#open), and on start            *)
(*   settleRoutines + routinesDue run BEFORE pending wakes are delivered   *)
(*   (timers.ts start, bug #183).                                          *)
(* - Claim vs. start as separate steps (timers.ts routinesDue,             *)
(*   execute, startChild; children.ts start): committing the "running"     *)
(*   row in SQLite happens before launching a command or committing a      *)
(*   child in pi-durable, and committing a child in pi-durable happens     *)
(*   before Pots marks the run row "child", with crash points between      *)
(*   every step.                                                           *)
(* - Serial delivery under one lock in due_at order with retries on        *)
(*   failure before or after pi-durable accepts the wake (timers.ts fire,  *)
(*   fireDue).                                                             *)
(* - Standalone timed wakes (pots wake): future due_at, --id (request_id)  *)
(*   dedupe, and cancellation (timers.ts add, cancel); and the wakes of    *)
(*   one-time links and of a channel's connection                          *)
(*   (src/gateway/connections.ts), written in their own transaction        *)
(*   without the timers' lock (PageAddWake).                               *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    Every,           \* routine period (> 0)
    Work,            \* "note", "run", "child", or "none" (standalone wakes only)
    Horizon,         \* clock stops here so the state space is finite
    MaxCrashes,      \* maximum process crashes
    MaxDeliverFails, \* maximum delivery errors (before or after submission)
    WakeReqs,        \* set of standalone --id request keys (e.g. {} or {"r1", "r2"})
    MaxTimers        \* upper bound on bot_timers rows

ASSUME /\ Every > 0
       /\ Horizon >= Every
       /\ Work \in {"note", "run", "child", "none"}
       /\ MaxTimers >= 1

Max(S) == CHOOSE x \in S : \A y \in S : y <= x

Successes == IF Work = "run" THEN {"exit"} ELSE IF Work = "child" THEN {"child"} ELSE {}
Failures  == IF Work = "run" THEN {"failed"} ELSE IF Work = "child" THEN {"error"} ELSE {}
EndedResults == {"exit", "failed", "child", "error"}

VARIABLES
    now,            \* wall clock (0..Horizon)
    gateway,        \* "up", "down", or "starting" (between settleRoutines and routinesDue)
    nextAt,         \* durable (Pots SQLite): bot_routines.next_at
    failing,        \* durable (Pots SQLite): bot_routines.failing (0 or 1)
    runs,           \* durable (Pots SQLite): seq of [due, times, started, result, ended]
    timers,         \* durable (Pots SQLite): seq of [kind, run, req, dueAt, created, state, firedAt, cancelledAt]
    fiber,          \* in-memory FiberMap entry: [active, run, phase]
    children,       \* durable (pi-durable): seq of [run, started, ended] (ended = 0 while live)
    delivering,     \* in-memory lock holder for fireDue: 0 (free) or timer ID k
    deliverPhase,   \* "idle", "sending", or "submitted"
    wakes,          \* durable (pi-durable): set of timer IDs accepted under timer:<id>
    runWoken,       \* history: distinct pi-durable submissions per routine run index
    reqWoken,       \* history: distinct pi-durable submissions per standalone request_id
    missedNoteDues, \* history: due times missed during a stop while an older note wake was still pending
    crashes,
    deliverFails

vars == <<now, gateway, nextAt, failing, runs, timers, fiber, children,
          delivering, deliverPhase, wakes, runWoken, reqWoken, missedNoteDues,
          crashes, deliverFails>>

NoFiber == [active |-> FALSE, run |-> 0, phase |-> "none"]

LockFree == delivering = 0

LiveChild == \E c \in 1..Len(children) : children[c].ended = 0

PendingNoteTimer ==
    \E k \in 1..Len(timers) :
        timers[k].kind = "note" /\ timers[k].state = "pending"

RoutineBusy ==
    CASE Work = "run"   -> fiber.active
      [] Work = "child" -> fiber.active \/ LiveChild
      [] Work = "note"  -> PendingNoteTimer
      [] OTHER          -> FALSE

Init ==
    /\ now = 0
    /\ gateway = "up"
    /\ nextAt = Every
    /\ failing = 0
    /\ runs = <<>>
    /\ timers = <<>>
    /\ fiber = NoFiber
    /\ children = <<>>
    /\ delivering = 0
    /\ deliverPhase = "idle"
    /\ wakes = {}
    /\ runWoken = [i \in 1..MaxTimers |-> 0]
    /\ reqWoken = [r \in WakeReqs |-> 0]
    /\ missedNoteDues = {}
    /\ crashes = 0
    /\ deliverFails = 0

\* Wall clock advances while gateway is up or down (models stopped periods too).
Tick ==
    /\ now < Horizon
    /\ gateway \in {"up", "down"}
    /\ now' = now + 1
    /\ UNCHANGED <<gateway, nextAt, failing, runs, timers, fiber, children,
                   delivering, deliverPhase, wakes, runWoken, reqWoken,
                   missedNoteDues, crashes, deliverFails>>

\* MAX_DUE_TIMES is 1000 in routines.ts. Use two so three due times cross the cap.
MaxDueTimes == 2

\* Core routinesDue transaction (timers.ts routinesDue).
ClaimRoutineAction ==
    LET elapsed == (now - nextAt) \div Every + 1
        next  == nextAt + elapsed * Every
        times == IF elapsed > MaxDueTimes THEN MaxDueTimes ELSE elapsed
        runId == Len(runs) + 1
    IN  /\ nextAt' = next
        /\ IF RoutineBusy
              THEN /\ runs' = Append(runs, [due |-> nextAt, times |-> times, started |-> now, result |-> "skipped", ended |-> now])
                   /\ UNCHANGED <<timers, fiber>>
              ELSE IF Work = "note"
                      THEN /\ Len(timers) < MaxTimers
                           /\ runs' = Append(runs, [due |-> nextAt, times |-> times, started |-> now, result |-> "woke", ended |-> now])
                           /\ timers' = Append(timers, [kind |-> "note", run |-> runId, req |-> "none",
                                                        dueAt |-> nextAt, created |-> now, state |-> "pending",
                                                        firedAt |-> 0, cancelledAt |-> 0])
                           /\ UNCHANGED fiber
                      ELSE \* Work \in {"run", "child"}: claim commits "running" row before launching work
                           /\ runs' = Append(runs, [due |-> nextAt, times |-> times, started |-> now, result |-> "running", ended |-> 0])
                           /\ fiber' = [active |-> TRUE, run |-> runId, phase |-> "claimed"]
                           /\ UNCHANGED timers

\* Normal tick-driven routinesDue while gateway is up and lock is free.
Due ==
    /\ gateway = "up"
    /\ LockFree
    /\ Work # "none"
    /\ nextAt <= now
    /\ Len(runs) < MaxTimers
    /\ ClaimRoutineAction
    /\ UNCHANGED <<now, gateway, failing, children, delivering, deliverPhase,
                   wakes, runWoken, reqWoken, missedNoteDues, crashes, deliverFails>>

\* Separate step after claim: launch command (timers.ts execute).
LaunchRun ==
    /\ gateway = "up"
    /\ Work = "run"
    /\ fiber.active
    /\ fiber.phase = "claimed"
    /\ fiber' = [fiber EXCEPT !.phase = "running"]
    /\ UNCHANGED <<now, gateway, nextAt, failing, runs, timers, children,
                   delivering, deliverPhase, wakes, runWoken, reqWoken,
                   missedNoteDues, crashes, deliverFails>>

\* Command finishes and commits result + optional failure wake under lock (timers.ts finish).
FinishRun(outcome) ==
    /\ gateway = "up"
    /\ LockFree
    /\ Work = "run"
    /\ fiber.active
    /\ fiber.phase = "running"
    /\ outcome \in {"exit", "failed"}
    /\ LET i == fiber.run
       IN  /\ runs' = [runs EXCEPT ![i].result = outcome, ![i].ended = now]
           /\ fiber' = NoFiber
           /\ IF outcome = "failed"
                 THEN IF failing = 0
                         THEN /\ Len(timers) < MaxTimers
                              /\ failing' = 1
                              /\ timers' = Append(timers, [kind |-> "failure", run |-> i, req |-> "none",
                                                           dueAt |-> now, created |-> now, state |-> "pending",
                                                           firedAt |-> 0, cancelledAt |-> 0])
                         ELSE /\ UNCHANGED <<failing, timers>>
                 ELSE /\ failing' = 0
                      /\ UNCHANGED timers
    /\ UNCHANGED <<now, gateway, nextAt, children, delivering, deliverPhase,
                   wakes, runWoken, reqWoken, missedNoteDues, crashes, deliverFails>>

\* Separate step after claim: children.start commits in pi-durable (children.ts start)
\* BEFORE Pots SQLite updates bot_routine_runs! Crash between this and FinishChild leaves
\* a live child in pi-durable and a "running" row in Pots (settled to "stopped" on restart).
LaunchChildOk ==
    /\ gateway = "up"
    /\ Work = "child"
    /\ fiber.active
    /\ fiber.phase = "claimed"
    /\ ~LiveChild
    /\ children' = Append(children, [run |-> fiber.run, started |-> now, ended |-> 0])
    /\ fiber' = [fiber EXCEPT !.phase = "child_committed"]
    /\ UNCHANGED <<now, gateway, nextAt, failing, runs, timers, delivering, deliverPhase,
                   wakes, runWoken, reqWoken, missedNoteDues, crashes, deliverFails>>

\* children.start sees an earlier child already live in pi-durable -> returns { working } (children.ts start),
\* also when the model the routine chose was refused since: that refusal is said after this look.
LaunchChildBusy ==
    /\ gateway = "up"
    /\ Work = "child"
    /\ fiber.active
    /\ fiber.phase = "claimed"
    /\ LiveChild
    /\ fiber' = [fiber EXCEPT !.phase = "child_busy"]
    /\ UNCHANGED <<now, gateway, nextAt, failing, runs, timers, children, delivering, deliverPhase,
                   wakes, runWoken, reqWoken, missedNoteDues, crashes, deliverFails>>

\* children.start fails (model refused / held / cap / error) without creating a child (children.ts start,
\* timers.ts startChild). The check of the routine's model, before the commit, has a deadline
\* (src/agent/agent.ts routineChildModel): a provider that does not answer refuses the model, so this step or
\* LaunchChildBusy always comes (Fairness).
LaunchChildError ==
    /\ gateway = "up"
    /\ Work = "child"
    /\ fiber.active
    /\ fiber.phase = "claimed"
    /\ ~LiveChild
    /\ fiber' = [fiber EXCEPT !.phase = "child_error"]
    /\ UNCHANGED <<now, gateway, nextAt, failing, runs, timers, children, delivering, deliverPhase,
                   wakes, runWoken, reqWoken, missedNoteDues, crashes, deliverFails>>

\* Pots finishes a child start commit under lock (timers.ts startChild, finish).
FinishChild ==
    /\ gateway = "up"
    /\ LockFree
    /\ Work = "child"
    /\ fiber.active
    /\ fiber.phase \in {"child_committed", "child_busy", "child_error"}
    /\ LET i == fiber.run
       IN  /\ fiber' = NoFiber
           /\ CASE fiber.phase = "child_committed" ->
                       /\ runs' = [runs EXCEPT ![i].result = "child", ![i].ended = now]
                       /\ failing' = 0
                       /\ UNCHANGED timers
                [] fiber.phase = "child_busy" ->
                       \* skipChild (timers.ts skipChild)
                       /\ runs' = [runs EXCEPT ![i].result = "skipped", ![i].ended = now]
                       /\ UNCHANGED <<failing, timers>>
                [] fiber.phase = "child_error" ->
                       /\ runs' = [runs EXCEPT ![i].result = "error", ![i].ended = now]
                       /\ IF failing = 0
                             THEN /\ Len(timers) < MaxTimers
                                  /\ failing' = 1
                                  /\ timers' = Append(timers, [kind |-> "failure", run |-> i, req |-> "none",
                                                               dueAt |-> now, created |-> now, state |-> "pending",
                                                               firedAt |-> 0, cancelledAt |-> 0])
                             ELSE UNCHANGED <<failing, timers>>
    /\ UNCHANGED <<now, gateway, nextAt, children, delivering, deliverPhase,
                   wakes, runWoken, reqWoken, missedNoteDues, crashes, deliverFails>>

\* A child in pi-durable ends its work. Children run in the bot's process, but the agent
\* starts before the timers (bot.ts Bot.#open), so a child can end while the timers are down.
EndChild ==
    /\ Work = "child"
    /\ LiveChild
    /\ LET c == CHOOSE idx \in 1..Len(children) : children[idx].ended = 0
       IN  children' = [children EXCEPT ![c].ended = now]
    /\ UNCHANGED <<now, gateway, nextAt, failing, runs, timers, fiber,
                   delivering, deliverPhase, wakes, runWoken, reqWoken,
                   missedNoteDues, crashes, deliverFails>>

\* A message comes to a routine's child that had ended its work, and it works again
\* (children.ts isWorking). The routine's next child may already work by then:
\* children.start checks only for a child that works when it starts one (children.ts start).
ChildWorksAgain ==
    /\ Work = "child"
    /\ \E c \in 1..Len(children) :
          /\ children[c].ended # 0
          /\ children' = [children EXCEPT ![c].ended = 0]
    /\ UNCHANGED <<now, gateway, nextAt, failing, runs, timers, fiber,
                   delivering, deliverPhase, wakes, runWoken, reqWoken,
                   missedNoteDues, crashes, deliverFails>>

\* Standalone timed wake: pots wake --id <req> at dueAt (timers.ts add).
\* Repeating the same request_id returns the existing row without inserting a second one.
\* Pots' own idle cache wake (src/bot/idle-cache.ts) is one too: Timers.add, due now, with the
\* request ID prompt-cache:<when the main conversation's cache entry ends>, so a look that comes
\* again in the same idle stretch sets no second wake. Its checks happen before AddWake in the
\* process, outside the timers; one delivered after the entry ended says so in its text.
AddWake(req, dueAt) ==
    /\ gateway = "up"
    /\ LockFree
    /\ req \in WakeReqs
    /\ dueAt \in now..Horizon
    /\ IF \E k \in 1..Len(timers) : timers[k].req = req
          THEN UNCHANGED timers
          ELSE /\ Len(timers) < MaxTimers
               /\ timers' = Append(timers, [kind |-> "wake", run |-> 0, req |-> req,
                                            dueAt |-> dueAt, created |-> now, state |-> "pending",
                                            firedAt |-> 0, cancelledAt |-> 0])
    /\ UNCHANGED <<now, gateway, nextAt, failing, runs, fiber, children,
                   delivering, deliverPhase, wakes, runWoken, reqWoken,
                   missedNoteDues, crashes, deliverFails>>

\* A wake written by a one-time link (src/pages/links.ts, addWakeIn in timers.ts): the row goes
\* into bot_timers in the page's own SQLite transaction, with the link's change, deduped by its
\* request ID as AddWake is. It does not take the timers' lock, so it may come while a wake is
\* being delivered, and also while the gateway starts (a link's store finishing work at start).
\* The notice that follows the commit (Timers.changed) is not modeled: it only makes the timers
\* look sooner; they read the table again at least every CHECK_MS and at each start, which
\* StartDeliver's fairness stands for. So a crash between the commit and the notice leaves a
\* pending row that is delivered as any other.
PageAddWake(req, dueAt) ==
    /\ gateway \in {"up", "starting"}
    /\ req \in WakeReqs
    /\ dueAt \in now..Horizon
    /\ IF \E k \in 1..Len(timers) : timers[k].req = req
          THEN UNCHANGED timers
          ELSE /\ Len(timers) < MaxTimers
               /\ timers' = Append(timers, [kind |-> "wake", run |-> 0, req |-> req,
                                            dueAt |-> dueAt, created |-> now, state |-> "pending",
                                            firedAt |-> 0, cancelledAt |-> 0])
    /\ UNCHANGED <<now, gateway, nextAt, failing, runs, fiber, children,
                   delivering, deliverPhase, wakes, runWoken, reqWoken,
                   missedNoteDues, crashes, deliverFails>>

\* Cancel any pending wake under lock, including a routine note or failure notice (timers.ts cancel).
CancelWake(k) ==
    /\ gateway = "up"
    /\ LockFree
    /\ k \in 1..Len(timers)
    /\ timers[k].state = "pending"
    /\ timers' = [timers EXCEPT ![k].state = "cancelled", ![k].cancelledAt = now]
    /\ UNCHANGED <<now, gateway, nextAt, failing, runs, fiber, children,
                   delivering, deliverPhase, wakes, runWoken, reqWoken,
                   missedNoteDues, crashes, deliverFails>>

\* Pending timers that are due right now.
DuePending == {k \in 1..Len(timers) : timers[k].state = "pending" /\ timers[k].dueAt <= now}

\* Earliest due pending timer (ORDER BY due_at, tie-broken by row id k).
EarliestDuePending ==
    CHOOSE k \in DuePending :
        \A j \in DuePending :
            timers[k].dueAt < timers[j].dueAt \/ (timers[k].dueAt = timers[j].dueAt /\ k <= j)

\* fireDue acquires lock and starts delivering the earliest due pending timer (timers.ts fireDue).
StartDeliver ==
    /\ gateway = "up"
    /\ LockFree
    /\ DuePending # {}
    /\ delivering' = EarliestDuePending
    /\ deliverPhase' = "sending"
    /\ UNCHANGED <<now, gateway, nextAt, failing, runs, timers, fiber, children,
                   wakes, runWoken, reqWoken, missedNoteDues, crashes, deliverFails>>

\* Helper: submit timer k to pi-durable with dedupe key timer:k (like Inbox.tla:162-181).
SubmitToPiDurable(k) ==
    IF k \in wakes
       THEN UNCHANGED <<wakes, runWoken, reqWoken>>
       ELSE /\ wakes' = wakes \cup {k}
            /\ IF timers[k].kind = "wake"
                  THEN /\ reqWoken' = [reqWoken EXCEPT ![timers[k].req] = @ + 1]
                       /\ UNCHANGED runWoken
                  ELSE /\ runWoken' = [runWoken EXCEPT ![timers[k].run] = @ + 1]
                       /\ UNCHANGED reqWoken

\* config.fireTimer delivers timer k to pi-durable and returns ok (timers.ts fire).
DeliverSubmit ==
    /\ gateway = "up"
    /\ delivering # 0
    /\ deliverPhase = "sending"
    /\ SubmitToPiDurable(delivering)
    /\ deliverPhase' = "submitted"
    /\ UNCHANGED <<now, gateway, nextAt, failing, runs, timers, fiber, children,
                   delivering, missedNoteDues, crashes, deliverFails>>

\* Pots marks bot_timers fired and releases lock (timers.ts fire, fireDue).
RecordFired ==
    /\ gateway = "up"
    /\ delivering # 0
    /\ deliverPhase = "submitted"
    /\ timers' = [timers EXCEPT ![delivering].state = "fired", ![delivering].firedAt = now]
    /\ delivering' = 0
    /\ deliverPhase' = "idle"
    /\ UNCHANGED <<now, gateway, nextAt, failing, runs, fiber, children,
                   wakes, runWoken, reqWoken, missedNoteDues, crashes, deliverFails>>

\* Delivery fails BEFORE pi-durable accepts the wake: lock released, row stays pending for retry (timers.ts fire, fireDue).
DeliverFailBefore ==
    /\ gateway = "up"
    /\ delivering # 0
    /\ deliverPhase = "sending"
    /\ deliverFails < MaxDeliverFails
    /\ deliverFails' = deliverFails + 1
    /\ delivering' = 0
    /\ deliverPhase' = "idle"
    /\ UNCHANGED <<now, gateway, nextAt, failing, runs, timers, fiber, children,
                   wakes, runWoken, reqWoken, missedNoteDues, crashes>>

\* Delivery fails AFTER pi-durable accepted the wake (like Inbox.tla:175-181): row stays pending,
\* lock released, and the retry uses the same timer ID k so pi-durable dedupes it.
DeliverFailAfter ==
    /\ gateway = "up"
    /\ delivering # 0
    /\ deliverPhase = "sending"
    /\ delivering \notin wakes
    /\ deliverFails < MaxDeliverFails
    /\ deliverFails' = deliverFails + 1
    /\ SubmitToPiDurable(delivering)
    /\ delivering' = 0
    /\ deliverPhase' = "idle"
    /\ UNCHANGED <<now, gateway, nextAt, failing, runs, timers, fiber, children,
                   missedNoteDues, crashes>>

\* Process dies at any point: in-memory fibers and lock are lost; SQLite and pi-durable survive.
Crash ==
    /\ gateway = "up"
    /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ gateway' = "down"
    /\ fiber' = NoFiber
    /\ delivering' = 0
    /\ deliverPhase' = "idle"
    /\ UNCHANGED <<now, nextAt, failing, runs, timers, children,
                   wakes, runWoken, reqWoken, missedNoteDues, deliverFails>>

\* Gateway starts (timers.ts start): settleRoutines marks interrupted "running" rows "stopped",
\* then moves to "starting" so routinesDue runs BEFORE pending wakes can fire.
Start ==
    /\ gateway = "down"
    /\ runs' = [i \in 1..Len(runs) |->
                  IF runs[i].result = "running"
                     THEN [runs[i] EXCEPT !.result = "stopped", !.ended = now]
                     ELSE runs[i]]
    /\ missedNoteDues' = IF Work = "note" /\ PendingNoteTimer /\ nextAt <= now
                            THEN missedNoteDues \cup {nextAt}
                            ELSE missedNoteDues
    /\ gateway' = "starting"
    /\ UNCHANGED <<now, nextAt, failing, timers, fiber, children,
                   delivering, deliverPhase, wakes, runWoken, reqWoken,
                   crashes, deliverFails>>

\* Startup step (timers.ts start): routinesDue claims/skips missed times BEFORE schedule/fireDue!
StartupRoutinesDue ==
    /\ gateway = "starting"
    /\ gateway' = "up"
    /\ IF Work # "none" /\ nextAt <= now /\ Len(runs) < MaxTimers
          THEN ClaimRoutineAction
          ELSE UNCHANGED <<nextAt, runs, timers, fiber>>
    /\ UNCHANGED <<now, failing, children, delivering, deliverPhase,
                   wakes, runWoken, reqWoken, missedNoteDues, crashes, deliverFails>>

Next ==
    \/ Tick
    \/ Due
    \/ LaunchRun
    \/ \E o \in {"exit", "failed"} : FinishRun(o)
    \/ LaunchChildOk
    \/ LaunchChildBusy
    \/ LaunchChildError
    \/ FinishChild
    \/ EndChild
    \/ ChildWorksAgain
    \/ \E r \in WakeReqs : \E d \in now..Horizon : AddWake(r, d)
    \/ \E r \in WakeReqs : \E d \in now..Horizon : PageAddWake(r, d)
    \/ \E k \in 1..MaxTimers : CancelWake(k)
    \/ StartDeliver
    \/ DeliverSubmit
    \/ RecordFired
    \/ DeliverFailBefore
    \/ DeliverFailAfter
    \/ Crash
    \/ Start
    \/ StartupRoutinesDue

Fairness ==
    /\ WF_vars(Tick)
    /\ WF_vars(Start)
    /\ WF_vars(StartupRoutinesDue)
    /\ WF_vars(Due)
    /\ WF_vars(LaunchRun)
    /\ WF_vars(\E o \in {"exit", "failed"} : FinishRun(o))
    /\ WF_vars(LaunchChildOk \/ LaunchChildBusy \/ LaunchChildError)
    /\ WF_vars(FinishChild)
    /\ WF_vars(EndChild)
    /\ WF_vars(StartDeliver)
    /\ WF_vars(DeliverSubmit)
    /\ WF_vars(RecordFired)

Spec == Init /\ [][Next]_vars /\ Fairness

\* ======================== INVARIANTS ========================

\* Every routine time before next_at is in exactly one run, regardless of the reported count.
\* The next due time is the first scheduled time strictly after the claim.
TimesOnce ==
    Work # "none" =>
        /\ (Len(runs) = 0 => nextAt = Every)
        /\ (Len(runs) > 0 => runs[1].due = Every)
        /\ \A i \in 1..Len(runs) :
               LET next == IF i = Len(runs) THEN nextAt ELSE runs[i + 1].due
               IN  next = (runs[i].started \div Every + 1) * Every

\* The run reports how many times fell due, up to the cap on due_times.
LateRun ==
    \A i \in 1..Len(runs) :
        /\ runs[i].started >= runs[i].due
        /\ LET count == (runs[i].started - runs[i].due) \div Every + 1
           IN  runs[i].times = IF count < MaxDueTimes THEN count ELSE MaxDueTimes

\* Next scheduled time is strictly after the last claim.
NextAfterClaim == (Len(runs) = 0) \/ nextAt > runs[Len(runs)].started

\* At most one running row and at most one pending note wake. Two of a routine's children can
\* work at once (ChildWorksAgain), but a routine starts no child while one works: OneChildStart.
OneAtATime ==
    /\ Cardinality({i \in 1..Len(runs) : runs[i].result = "running"}) <= 1
    /\ Cardinality({k \in 1..Len(timers) : timers[k].kind = "note" /\ timers[k].state = "pending"}) <= 1

\* A run whose row says "child" has its child in pi-durable.
RunHasChild ==
    \A i \in 1..Len(runs) : runs[i].result = "child" => \E c \in 1..Len(children) : children[c].run = i

\* Bug #183: a missed time claimed on startup while an older --note wake was still pending
\* is skipped instead of creating a second wake.
NoDoubleNoteAfterStop ==
    \A i \in 1..Len(runs) :
        runs[i].due \in missedNoteDues => runs[i].result = "skipped"

\* A time is skipped only while busy: a running command/fiber, a live child in pi-durable
\* (even if its Pots run row was settled to "stopped" after a crash), or a pending note wake.
SkipWhileBusy ==
    \A i \in 1..Len(runs) :
        runs[i].result = "skipped" =>
            \/ \E j \in 1..(i - 1) :
                   runs[j].started <= runs[i].started /\ (runs[j].ended = 0 \/ runs[j].ended >= runs[i].started)
            \/ \E c \in 1..Len(children) :
                   children[c].started <= runs[i].ended /\ (children[c].ended = 0 \/ children[c].ended >= runs[i].started)
            \/ \E k \in 1..Len(timers) :
                   timers[k].kind = "note" /\ timers[k].run < i
                   /\ timers[k].created <= runs[i].started
                   /\ (timers[k].firedAt = 0 \/ timers[k].firedAt >= runs[i].started)
                   /\ (timers[k].cancelledAt = 0 \/ timers[k].cancelledAt >= runs[i].started)

\* Helper: previous ended runs before i.
PrevEnded(i) == {j \in 1..(i - 1) : runs[j].result \in EndedResults}

\* Run i started a new failure streak (so it MUST insert exactly one failure wake).
StartsFailureStreak(i) ==
    /\ runs[i].result \in Failures
    /\ (PrevEnded(i) = {} \/ runs[Max(PrevEnded(i))].result \in Successes)

\* Every eligible run has exactly one wake row; non-eligible runs have zero.
\* Cannot pass vacuously if wake insertion is dropped.
WakeForRun ==
    /\ \A i \in 1..Len(runs) :
           LET noteTimers == {k \in 1..Len(timers) : timers[k].kind = "note" /\ timers[k].run = i}
               failTimers == {k \in 1..Len(timers) : timers[k].kind = "failure" /\ timers[k].run = i}
           IN  /\ Cardinality(noteTimers) = IF runs[i].result = "woke" THEN 1 ELSE 0
               /\ Cardinality(failTimers) = IF StartsFailureStreak(i) THEN 1 ELSE 0
    /\ \A k \in 1..Len(timers) :
           /\ (timers[k].kind = "note" => runs[timers[k].run].result = "woke")
           /\ (timers[k].kind = "failure" => StartsFailureStreak(timers[k].run))

\* Two failure wakes always have a successful run between them.
FailureOnce ==
    \A k, l \in 1..Len(timers) :
        k < l /\ timers[k].kind = "failure" /\ timers[l].kind = "failure" =>
            \E m \in (timers[k].run + 1)..(timers[l].run - 1) : runs[m].result \in Successes

\* failing flag matches whether the last ended run failed.
Ended == {i \in 1..Len(runs) : runs[i].result \in EndedResults}
FailingFlag ==
    failing = IF Ended = {} THEN 0 ELSE IF runs[Max(Ended)].result \in Failures THEN 1 ELSE 0

\* Distinct pi-durable submissions per logical wake (like Inbox.tla:240):
\* at most one submission per routine run and per standalone --id request.
TakenOnce ==
    /\ \A i \in 1..MaxTimers : runWoken[i] <= 1
    /\ \A r \in WakeReqs : reqWoken[r] <= 1

\* Standalone --id dedupe: at most one row per request_id.
RequestIdUnique ==
    \A r \in WakeReqs :
        Cardinality({k \in 1..Len(timers) : timers[k].req = r}) <= 1

\* No timer is ever delivered or marked fired before its due_at.
NotBeforeDue ==
    /\ (delivering # 0 => now >= timers[delivering].dueAt)
    /\ \A k \in 1..Len(timers) : timers[k].firedAt > 0 => timers[k].firedAt >= timers[k].dueAt

\* A standalone wake cancelled strictly before its due time is never delivered.
CancelledBeforeDueNeverTaken ==
    \A k \in 1..Len(timers) :
        timers[k].state = "cancelled" /\ timers[k].cancelledAt < timers[k].dueAt =>
            k \notin wakes /\ reqWoken[timers[k].req] = 0

\* A routine starts no child while one of its children works.
OneChildStart == [][Len(children') > Len(children) => ~LiveChild]_vars

\* ======================== LIVENESS ========================

\* Every timer eventually settles to fired or cancelled.
AllSettled ==
    <>[](\A k \in 1..MaxTimers : k > Len(timers) \/ timers[k].state \in {"fired", "cancelled"})

\* WakeForRun checks that each eligible run creates its wake. Every wake must be taken
\* unless cancelled. A cancellation after a lost reply cannot undo an earlier submission.
AllTaken ==
    <>[](\A k \in 1..MaxTimers :
             k > Len(timers)
             \/ timers[k].state = "cancelled"
             \/ (k \in wakes /\
                 IF timers[k].kind = "wake" THEN reqWoken[timers[k].req] = 1
                                            ELSE runWoken[timers[k].run] = 1))

=============================================================================

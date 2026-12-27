------------------------------- MODULE Inbox -------------------------------
(***************************************************************************)
(* The inbox and the waker, src/gateway/inbox.ts and                       *)
(* src/gateway/waker.ts: an event is on disk before the adapter            *)
(* acknowledges it, is logged once, and is decided in the end, also when   *)
(* the process dies at any point and the platform delivers events again.   *)
(*                                                                         *)
(* A wake stays on disk if the bot cannot take it in six tries. Other      *)
(* wakes can go ahead. The gateway tries it again at its next start.       *)
(*                                                                         *)
(* All events are in one place. When the waker decides is in Debounce.tla; *)
(* here it may decide on its batch at any time, with any reason (the      *)
(* reason depends on the judge and on what the agent works on, which can  *)
(* change between two runs).                                               *)
(*                                                                         *)
(* Before it records a wake, the waker reads the events' text and waits    *)
(* for their files (src/gateway/files.ts); before it asks the judge, for   *)
(* the images the judge may see, all at once, and then reads the log.      *)
(* Each wait is in memory and ends at most 10 seconds after it starts,     *)
(* whatever a download does (fails, stalls, is stopped); what did not      *)
(* come is left out, and what a file came to is kept for the wake. So      *)
(* here it is part of the time between Flush and RecordWake. So is the     *)
(* wait for someone in a call who speaks on. The code decides the groups   *)
(* of a place one after the other, except that others go ahead of one that *)
(* waits for a speaker, or take it along as one group; the model lets      *)
(* groups overlap and flushes at any time, which includes all of that.     *)
(*                                                                         *)
(* Some events the log decides as it writes them, with no wake (LogOnly): *)
(* the bot's own, deletes, a click that opened a form, receipts of the     *)
(* bot's messages, changes in the platform's own records, what was past    *)
(* when it came (a reaction the person has changed since, or what was said *)
(* before in the thread of a new message), and the unlisted ones, whose    *)
(* person, place and thread are not in their channel's wakeFrom; an edit   *)
(* or another change to a message the log keeps is                         *)
(* judged by the list as it is then, as a new message is. Of an unlisted  *)
(* event the log keeps no text, and the inbox row loses its raw data in   *)
(* the same transaction (Unlisted). So does the inbox row of an event     *)
(* whose platform data holds a copy of an unlisted person's message, such *)
(* as the one a reply answers (Quoting); the log keeps that data with the *)
(* copy cut, and the event goes on as any other.                          *)
(*                                                                         *)
(* A set of presses on the single-use buttons of one message (Once).      *)
(* Only a listed press counts. Store marks all but the first of those as  *)
(* later presses in the inbox.                                            *)
(* Apply logs them but does not pass them to the waker, also on replay.   *)
(*                                                                         *)
(* Not modelled: what an event says. Apply writes every event; the log     *)
(* code (src/gateway/log.ts) also drops a message it already has and an    *)
(* edit older than the edit it has (edited_at), marking the inbox row      *)
(* done without a wake. A past message whose own event comes after all     *)
(* is the exception, unless it was deleted meanwhile: its row in gw_events *)
(* becomes undecided, and it goes on as a new one. The model does not      *)
(* check that ordering. Nor the rows of the kind connection, which         *)
(* src/gateway/connections.ts writes to gw_events itself, decided (wake is *)
(* log): they never pass the inbox or the waker. What a channel missed is  *)
(* in Gap.tla.                                                             *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    Events,      \* events on the platform
    Reasons,     \* wake reasons the waker may give
    MaxRepeats,  \* how often the platform may deliver an acknowledged event again (backfill, retries)
    MaxCrashes,
    Once,        \* presses on the single-use buttons of one message
    LogOnly,     \* events the log decides as it writes them, with no wake
    Unlisted,    \* of those, the ones whose text the log keeps no copy of
    Quoting      \* events whose platform data holds a copy of an unlisted person's message

ASSUME Once \subseteq Events /\ Unlisted \subseteq LogOnly /\ LogOnly \subseteq Events /\ Quoting \subseteq Events

VARIABLES
    \* The platform and the adapter
    acked,       \* events the adapter acknowledged
    repeats,     \* deliveries of each event after its acknowledgment
    receiving,   \* in memory: "no", or the receive() call is "storing" or has "stored"
    \* Durable: the bot's SQLite file
    inbox,       \* gw_inbox state: "absent", "new" or "done"
    received,    \* gw_inbox rows in the order they came
    logged,      \* how often each event was written to gw_events
    row,         \* the gw_events row ID of each event, 0 before it is logged
    nextRow,
    decided,     \* events whose gw_events.wake is set
    pending,     \* gw_pending_wakes: wakes decided, not yet known to be delivered, as [id, events]
    text,        \* events whose platform data is on disk whole: gw_inbox.raw, and the log's rows
    wakes,       \* wake IDs src/agent/agent.ts submitted to pi-durable, once per ID
    woken,       \* in how many different wakes each event reached the agent
    \* In memory: lost in a crash
    queue,       \* inbox events waiting to be applied, in order
    batch,       \* the waker's events that wait for a decision
    deciding,    \* wakes in progress: [events, reason, id, step]
    crashes

vars == <<acked, repeats, receiving, inbox, received, logged, row, nextRow, decided, pending, text, wakes, woken, queue, batch, deciding, crashes>>

Init ==
    /\ acked = {}
    /\ repeats = [e \in Events |-> 0]
    /\ receiving = [e \in Events |-> "no"]
    /\ inbox = [e \in Events |-> "absent"]
    /\ received = <<>>
    /\ logged = [e \in Events |-> 0]
    /\ row = [e \in Events |-> 0]
    /\ nextRow = 1
    /\ decided = {}
    /\ pending = {}
    /\ text = {}
    /\ wakes = {}
    /\ woken = [e \in Events |-> 0]
    /\ queue = <<>>
    /\ batch = {}
    /\ deciding = {}
    /\ crashes = 0

\* gw_inbox.later_press: set by Store on insertion and never changed. The sequence of stored events only grows.
Eligible == Once \ Unlisted
Later == {received[i] : i \in {j \in 1..Len(received) : received[j] \in Eligible /\ \E k \in 1..(j-1) : received[k] \in Eligible}}

\* The adapter gets an event and calls sink.receive. The platform retries until the event is acknowledged, and may
\* deliver it again later.
Deliver(e) ==
    /\ receiving[e] = "no"
    /\ e \in acked => repeats[e] < MaxRepeats
    /\ repeats' = IF e \in acked THEN [repeats EXCEPT ![e] = @ + 1] ELSE repeats
    /\ receiving' = [receiving EXCEPT ![e] = "storing"]
    /\ UNCHANGED <<acked, inbox, received, logged, row, nextRow, decided, pending, text, wakes, woken, queue, batch, deciding, crashes>>

\* gateway #receive: log.addInbox, then queue it. A known event ID is dropped.
Store(e) ==
    /\ receiving[e] = "storing"
    /\ IF inbox[e] = "absent"
          THEN /\ inbox' = [inbox EXCEPT ![e] = "new"]
               /\ received' = Append(received, e)
               /\ queue' = Append(queue, e)
               /\ text' = text \cup {e}
          ELSE UNCHANGED <<inbox, received, queue, text>>
    /\ receiving' = [receiving EXCEPT ![e] = "stored"]
    /\ UNCHANGED <<acked, repeats, logged, row, nextRow, decided, pending, wakes, woken, batch, deciding, crashes>>

\* sink.receive resolved: the adapter acknowledges the event.
Ack(e) ==
    /\ receiving[e] = "stored"
    /\ acked' = acked \cup {e}
    /\ receiving' = [receiving EXCEPT ![e] = "no"]
    /\ UNCHANGED <<repeats, inbox, received, logged, row, nextRow, decided, pending, text, wakes, woken, queue, batch, deciding, crashes>>

\* log.apply, one inbox event at a time: write the event and mark the inbox row done in one transaction, then give the
\* new event to the waker. An event the log decides as it writes it is decided in that transaction and never reaches
\* the waker; the raw data of an unlisted one, or of one that holds a copy of an unlisted person's message, goes in it
\* too.
Apply ==
    /\ queue # <<>>
    /\ LET e == Head(queue) IN
        /\ inbox' = [inbox EXCEPT ![e] = "done"]
        /\ logged' = [logged EXCEPT ![e] = @ + 1]
        /\ row' = [row EXCEPT ![e] = nextRow]
        /\ nextRow' = nextRow + 1
        /\ text' = IF e \in Unlisted \cup Quoting THEN text \ {e} ELSE text
        /\ IF e \in LogOnly \cup Later
              THEN /\ decided' = decided \cup {e}
                   /\ UNCHANGED batch
              ELSE /\ batch' = batch \cup {e}
                   /\ UNCHANGED decided
    /\ queue' = Tail(queue)
    /\ UNCHANGED <<acked, repeats, receiving, received, pending, wakes, woken, deciding, crashes>>

\* The waker's timer fires: the whole batch is decided, with a reason. Reading its text, waiting for the images the judge
\* may see, asking the judge and waiting for its files come before RecordWake and change nothing the model tracks (saved
\* files are not in it); a crash in that time leaves the events undecided. In a call, a wake also takes the waiting edits
\* of the messages it shows, and what the people it shows have said since, and leaves the rest of the batch, so it can be any part of it.
Flush ==
    /\ \E taken \in (SUBSET batch) \ {{}}, r \in Reasons :
        /\ deciding' = deciding \cup {[events |-> taken, reason |-> r, id |-> <<>>, step |-> "record"]}
        /\ batch' = batch \ taken
    /\ UNCHANGED <<acked, repeats, receiving, inbox, received, logged, row, nextRow, decided, pending, text, wakes, woken, queue, crashes>>

\* The wake ID is "<reason>:<place>:<row ID of the last event>".
WakeId(d) == <<d.reason, CHOOSE n \in {row[e] : e \in d.events} : \A e \in d.events : row[e] <= n>>

\* log.recordWake: the events' decision and the wake, with its ID, in one transaction, before the bot hears of it.
RecordWake(d) ==
    /\ d \in deciding
    /\ d.step = "record"
    /\ decided' = decided \cup d.events
    /\ pending' = pending \cup {[id |-> WakeId(d), events |-> d.events]}
    /\ deciding' = (deciding \ {d}) \cup {[d EXCEPT !.id = WakeId(d), !.step = "try"]}
    /\ UNCHANGED <<acked, repeats, receiving, inbox, received, logged, row, nextRow, text, wakes, woken, queue, batch, crashes>>

\* handOver makes one attempt and up to five retries. Collapse the unsuccessful attempts before
\* acceptance into one choice. Either the bot can take the wake on one of the tries, or they run out.
CanTake(d) ==
    /\ d \in deciding
    /\ d.step = "try"
    /\ deciding' = (deciding \ {d}) \cup {[d EXCEPT !.step = "deliver"]}
    /\ UNCHANGED <<acked, repeats, receiving, inbox, received, logged, row, nextRow, decided, pending, text, wakes, woken, queue, batch, crashes>>

\* No more tries for this ID until redeliver at startup. Only the in-memory work ends.
PauseDelivery(d) ==
    /\ d \in deciding
    /\ d.step = "try"
    /\ deciding' = deciding \ {d}
    /\ UNCHANGED <<acked, repeats, receiving, inbox, received, logged, row, nextRow, decided, pending, text, wakes, woken, queue, batch, crashes>>

\* target.deliver: the agent gets the wake. The same wake ID is one submission.
DeliverWake(d) ==
    /\ d \in deciding
    /\ d.step = "deliver"
    /\ IF d.id \in wakes
          THEN UNCHANGED <<wakes, woken>>
          ELSE /\ wakes' = wakes \cup {d.id}
               /\ woken' = [e \in Events |-> IF e \in d.events THEN woken[e] + 1 ELSE woken[e]]
    /\ deciding' = (deciding \ {d}) \cup {[d EXCEPT !.step = "forget"]}
    /\ UNCHANGED <<acked, repeats, receiving, inbox, received, logged, row, nextRow, decided, pending, text, queue, batch, crashes>>

\* The bot took the wake but the call failed. Try the same ID again, or pause if no try succeeds.
DeliverFails(d) ==
    /\ d \in deciding
    /\ d.step = "deliver"
    /\ d.id \notin wakes
    /\ wakes' = wakes \cup {d.id}
    /\ woken' = [e \in Events |-> IF e \in d.events THEN woken[e] + 1 ELSE woken[e]]
    /\ deciding' = (deciding \ {d}) \cup {[d EXCEPT !.step = "try"]}
    /\ UNCHANGED <<acked, repeats, receiving, inbox, received, logged, row, nextRow, decided, pending, text, queue, batch, crashes>>

\* log.wakeDelivered: the bot has it.
ForgetWake(d) ==
    /\ d \in deciding
    /\ d.step = "forget"
    /\ pending' = {p \in pending : p.id # d.id}
    /\ deciding' = deciding \ {d}
    /\ UNCHANGED <<acked, repeats, receiving, inbox, received, logged, row, nextRow, decided, text, wakes, woken, queue, batch, crashes>>

\* The process dies between any two steps. At start (src/gateway/gateway.ts) the pending wakes are delivered again
\* with their IDs, the undecided events go to the waker, then the inbox events that were not applied are queued again,
\* in order.
CrashAndRestart ==
    /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ receiving' = [e \in Events |-> "no"]
    /\ batch' = {e \in Events : row[e] > 0 /\ e \notin decided}
    /\ queue' = SelectSeq(received, LAMBDA e : inbox[e] = "new")
    /\ deciding' = {[events |-> p.events, reason |-> "again", id |-> p.id, step |-> "try"] : p \in pending}
    /\ UNCHANGED <<acked, repeats, inbox, received, logged, row, nextRow, decided, pending, text, wakes, woken>>

Progress(d) == RecordWake(d) \/ CanTake(d) \/ PauseDelivery(d) \/ DeliverWake(d) \/ ForgetWake(d)

Next ==
    \/ \E e \in Events : Deliver(e) \/ Store(e) \/ Ack(e)
    \/ Apply
    \/ Flush
    \/ \E d \in deciding : Progress(d) \/ DeliverFails(d)
    \/ CrashAndRestart

\* The platform keeps delivering an event until it is acknowledged, and the gateway keeps working.
Fairness ==
    /\ \A e \in Events : WF_vars(e \notin acked /\ Deliver(e))
    /\ \A e \in Events : WF_vars(Store(e)) /\ WF_vars(Ack(e))
    /\ WF_vars(Apply)
    /\ WF_vars(Flush)
    /\ WF_vars(\E d \in deciding : Progress(d))

Spec == Init /\ [][Next]_vars /\ Fairness

TypeOK ==
    /\ acked \subseteq Events
    /\ receiving \in [Events -> {"no", "storing", "stored"}]
    /\ inbox \in [Events -> {"absent", "new", "done"}]
    /\ logged \in [Events -> Nat]
    /\ decided \subseteq Events
    /\ text \subseteq Events
    /\ batch \subseteq Events

\* Store before acknowledging: an acknowledged event is on disk.
StoredBeforeAck == \A e \in acked : inbox[e] # "absent"

\* An event the platform delivers twice is logged once.
LoggedOnce == \A e \in Events : logged[e] <= 1

\* Only logged events are decided.
DecidedAreLogged == \A e \in decided : row[e] > 0

\* No event reaches the agent in two wakes, also when the process dies after the agent got a wake and before the gateway
\* knew. (Before gw_pending_wakes it could: the events were decided anew after the restart, with another reason or
\* with a new event in the group, so the wake had another ID.)
WokenOnce == \A e \in Events : woken[e] <= 1

\* An event the log decides as it writes it never reaches the agent.
LogOnlyNotWoken == \A e \in LogOnly \cup Later : woken[e] = 0

\* Once an unlisted event is decided, no text of it is on disk: not even for a moment in the inbox row, also when the
\* process dies at any point. Nor, once logged, the whole data of an event that holds a copy of an unlisted person's
\* message.
UnlistedLeaveNoText == \A e \in Unlisted \cup Quoting : inbox[e] = "done" => e \notin text

\* An undelivered decision must still be on disk, including while delivery is paused.
KeptUntilTaken ==
    \A e \in decided \ (LogOnly \cup Later) : woken[e] = 0 => \E p \in pending : e \in p.events

\* At every restart each pending wake is tried again with the same ID and events.
RetryOnRestart ==
    [][crashes' > crashes => \A p \in pending :
        \E d \in deciding' : d.id = p.id /\ d.events = p.events /\ d.step = "try"]_vars

Paused(e) ==
    \E p \in pending : e \in p.events /\ ~(\E d \in deciding : d.id = p.id)

\* Every acknowledged event is decided. A wake must reach the bot unless its tries run out.
\* Restart puts every pending ID back in deciding, so the obligation holds again. No restart
\* is assumed. As before, the model omits a judge's no and inbox translation errors.
NothingLost ==
    \A e \in Events : (e \in acked) ~> (e \in decided /\ (woken[e] = 1 \/ e \in LogOnly \cup Later \/ Paused(e)))

=============================================================================

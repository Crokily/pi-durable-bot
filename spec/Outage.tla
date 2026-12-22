------------------------------- MODULE Outage -------------------------------
(***************************************************************************)
(* A bot whose model fails, as src/agent/availability.ts, the retry and    *)
(* the note of src/agent/agent.ts and the lines of src/bot/bot.ts handle   *)
(* it: one run, the wake a person sent it in one place, and its model,     *)
(* which fails for a while and then answers. The process may die between   *)
(* any two steps.                                                          *)
(*                                                                         *)
(* A failed request does not end the run at once: pi-durable records the   *)
(* failure in the journal and sleeps, durably, until it tries again. Pots  *)
(* counts from the journal, at each try, the failures since the model last *)
(* answered. Nowhere does the run ask without end: Pots turns a failure    *)
(* into its stop, which pi-ai does not count as passing, and the run ends, *)
(* when the failure says the usage limit is reached or names a time far    *)
(* away, when it is the StopTries-th try that failed in a row, or the      *)
(* CostlyTries-th that may have cost money. The stop holds the model, in   *)
(* memory: a try then gets Pots' stop without a request, but for a check   *)
(* now and then, until a tiny request (a ping) gets an answer, or the      *)
(* process dies. Then the bot goes on by itself: a new run, which makes    *)
(* one try. A new wake starts such a run too, also while the model is held.*)
(* With no time named, the pings end after 6 hours: then only new work (a  *)
(* new message, a routine, a new child) makes a try, and Pots says so in   *)
(* the place, once.                                                        *)
(*                                                                         *)
(* An answer a crash cut off after it began may have cost money: it counts *)
(* with the failures that may have, also when no request failed, and once  *)
(* they reach CostlyTries, Pots stops the run without a request.           *)
(*                                                                         *)
(* While the run sleeps, once the failing is long enough to tell, Pots     *)
(* posts one line in the place: send ID per outage, kept in the outbox     *)
(* before the post. When the run stops, Pots posts the line that says so.  *)
(* At the next start, a line a crash left unclear is tried again with its  *)
(* send ID, on a channel that can look it up (Outbox.tla): the stuck line  *)
(* while the run still waits, the ended line while no run has followed the *)
(* stopped one.                                                            *)
(*                                                                         *)
(* When the model answers after a failing long enough to tell, the request *)
(* carried a note, and Pots keeps the note in the journal before it keeps  *)
(* the answer: two commits. A request after a crash between them reads the *)
(* kept note in its context and carries no second one.                     *)
(*                                                                         *)
(* Assumptions:                                                            *)
(* - A failure whose response named a near time (a 429 with a reset) is    *)
(*   a try like any other; one that named a far time is a "spent" one.     *)
(* - A check, a request that goes out while the model is held, can come at *)
(*   any try: Pots lets one out at most once a minute.                     *)
(* - The outbox sends a send ID once (Outbox.tla), and a place's posts go  *)
(*   out in the order of the sends. Only after finding the places to tell *)
(*   does a line enter that order. The bot can answer in the meantime.    *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    MaxTries,     \* how many requests the checker follows
    StopTries,    \* failed tries in a row at which the run stops (9, MAX_TRIES of src/core/outage.ts)
    CostlyTries,  \* failures that may have cost money at which the run stops (3, COSTLY_TRIES of src/core/outage.ts)
    Notice,       \* failures after which the failing is told (a minute)
    MaxCrashes

\* A failure that passes, one that may have cost money, one whose response named a near time, one that says the usage
\* limit is reached or names a far time.
Kinds == {"fail", "costly", "known", "spent"}
Sent == {"fail", "costly", "known"}
\* Entries that are failures: the tries that went out and failed, and Pots' stops; not a cut-off answer ("cut").
Failed == Sent \cup {"stop"}
Lines == {"stuck", "ended", "unchecked"}

VARIABLES
    journal,   \* durable: the conversation after the wake: "fail", "costly", "known", "stop", "cut", "note", "answer"
    platform,  \* the place's messages in order: "stuck", "ended" and "unchecked" (Pots' lines) and "answer" (the agent's)
    outbox,    \* durable: each line's send ID, "none", "sending" or "sent"
    pc,        \* "request": a try is due; "sleep": waits to try again; "ended": stopped; "noted": the note is kept, the answer not yet; "done"
    note,      \* in memory: the request that is out carries a note
    preparing, \* in memory: Pots is finding the places to tell
    queue,     \* in memory: the place's outbox line, both notices and the agent's send
    hold,      \* in memory: "none"; "checking": Pots holds the model's requests and pings it; "unchecked": holds them, no pings
    tries,
    crashes

posting == <<preparing, queue>>
vars == <<journal, platform, outbox, pc, note, posting, hold, tries, crashes>>

Init ==
    /\ journal = <<>>
    /\ platform = <<>>
    /\ outbox = [l \in Lines |-> "none"]
    /\ pc = "request"
    /\ note = FALSE
    /\ preparing = {}
    /\ queue = <<>>
    /\ hold = "none"
    /\ tries = 1
    /\ crashes = 0

Count(seq, items) == Len(SelectSeq(seq, LAMBDA x : x \in items))
Range(seq) == {seq[i] : i \in 1..Len(seq)}
\* The failures since the last answer or note, as readFailing reads them from the journal.
Failures(j) ==
    LET ends == {i \in 1..Len(j) : j[i] \in {"note", "answer"}}
        from == IF ends = {} THEN 1 ELSE (CHOOSE i \in ends : \A k \in ends : k <= i) + 1
    IN SubSeq(j, from, Len(j))
\* The failures since then, without the cut-off answers: readFailing gives none when there are only those.
FailCount(j) == Count(Failures(j), Failed)
\* The tries that went out and failed, and those that may have cost money, with the answers a crash cut off; not Pots' stops.
Tried(j) == Count(Failures(j), Sent)
Costly(j) == Count(Failures(j), {"costly", "cut"})
Told(j) == FailCount(j) >= Notice \/ "stop" \in Range(Failures(j))
\* The newest failure ended a run: a try now is a new run's, which makes one.
Stopped(j) == LET f == SelectSeq(j, LAMBDA x : x # "cut") IN Len(f) > 0 /\ f[Len(f)] = "stop"
\* CostlyTries requests that may have cost money, and no stop right before: the next try gets Pots' stop without a
\* request. A new run's one try after a stop that a crash cut off has used it.
Spent(j) == Costly(j) >= CostlyTries /\ ~(Len(j) > 0 /\ j[Len(j)] = "stop")
\* A stop holds the model; one that is held already stays as it is, but for a time the failure named, which brings a
\* ping then, and checks after it ("spent" also stands for such a time).
Holds(spent) == hold' \in IF hold = "none" THEN {"checking"} ELSE IF spent THEN {hold, "checking"} ELSE {hold}

\* A try goes out and fails. Pots' stop takes the failure's place, and holds the model, when the failure says the usage
\* limit is reached, or is the StopTries-th failed try, or the CostlyTries-th that may have cost money, or is the one try
\* of a new run after a stop.
Fail(kind) ==
    /\ pc = "request"
    /\ tries < MaxTries
    /\ ~Spent(journal)
    \* While the model is held, the try is its check: its failure stops the run, also a new child's.
    /\ LET stop == kind = "spent" \/ hold # "none" \/ Stopped(journal) \/ Tried(journal) + 1 >= StopTries \/ (kind = "costly" /\ Costly(journal) + 1 >= CostlyTries)
       IN /\ journal' = Append(journal, IF stop THEN "stop" ELSE kind)
          /\ pc' = IF stop THEN "ended" ELSE "sleep"
          /\ IF stop THEN Holds(kind = "spent") ELSE UNCHANGED hold
    /\ note' = FALSE
    /\ UNCHANGED <<platform, outbox, posting, tries, crashes>>

\* CostlyTries requests that may have cost money: the try gets Pots' stop without a request, and the run ends.
CostlyStop ==
    /\ pc = "request"
    /\ Spent(journal)
    /\ journal' = Append(journal, "stop")
    /\ pc' = "ended"
    /\ Holds(FALSE)
    /\ note' = FALSE
    /\ UNCHANGED <<platform, outbox, posting, tries, crashes>>

\* While the model is held, a try that is no check gets Pots' stop, without a request, and the run ends.
Refuse ==
    /\ pc = "request"
    /\ tries < MaxTries
    /\ hold # "none"
    /\ journal' = Append(journal, "stop")
    /\ pc' = "ended"
    /\ note' = FALSE
    /\ UNCHANGED <<platform, outbox, posting, hold, tries, crashes>>

\* A ping gets an answer: the hold ends.
Back ==
    /\ hold = "checking"
    /\ hold' = "none"
    /\ UNCHANGED <<journal, platform, outbox, pc, note, posting, tries, crashes>>

\* No time named, and 6 hours without an answer: no more pings.
GiveUp ==
    /\ hold = "checking"
    /\ hold' = "unchecked"
    /\ UNCHANGED <<journal, platform, outbox, pc, note, posting, tries, crashes>>

NextTry == tries' = IF tries < MaxTries THEN tries + 1 ELSE tries

\* After the sleep, the next try.
Try ==
    /\ pc = "sleep"
    /\ pc' = "request"
    /\ NextTry
    /\ UNCHANGED <<journal, platform, outbox, note, posting, hold, crashes>>

\* A run that stopped goes on by itself once its model is not held: a new run, which makes one try.
CarryOn ==
    /\ pc = "ended"
    /\ hold = "none"
    /\ pc' = "request"
    /\ NextTry
    /\ UNCHANGED <<journal, platform, outbox, note, posting, hold, crashes>>

\* New work starts a run after one that ended, also while the model is held: a wake, a routine, or a new child, which
\* starts once Pots no longer checks the model.
Wake ==
    /\ pc = "ended"
    /\ tries < MaxTries \/ hold = "unchecked"
    /\ pc' = "request"
    /\ NextTry
    /\ UNCHANGED <<journal, platform, outbox, note, posting, hold, crashes>>

\* beforeRequest: the request carries a note when the failing is long enough to tell and the context has none for it.
Carry ==
    /\ pc = "request"
    /\ ~note
    /\ FailCount(journal) > 0 /\ Told(journal)
    /\ note' = TRUE
    /\ UNCHANGED <<journal, platform, outbox, pc, posting, hold, tries, crashes>>

\* The model answers, which ends the hold. afterResponse keeps the note the request carried, in a commit before
\* pi-durable keeps the answer.
Answer ==
    /\ pc = "request"
    /\ ~Spent(journal)
    /\ (FailCount(journal) > 0 /\ Told(journal)) => note
    /\ IF note
       THEN /\ journal' = Append(journal, "note")
            /\ pc' = "noted"
       ELSE /\ journal' = Append(journal, "answer")
            /\ pc' = "done"
    /\ note' = FALSE
    /\ hold' = "none"
    /\ UNCHANGED <<platform, outbox, posting, tries, crashes>>

KeepAnswer ==
    /\ pc = "noted"
    /\ journal' = Append(journal, "answer")
    /\ pc' = "done"
    /\ UNCHANGED <<platform, outbox, note, posting, hold, tries, crashes>>

\* A line is due. Finding why a run stopped and whom to tell may take until after the answer.
Prepare(l) ==
    /\ l = "stuck" => pc = "sleep" /\ FailCount(journal) >= Notice
    /\ l = "ended" => pc = "ended"
    /\ l = "unchecked" => hold = "unchecked" /\ pc = "ended" /\ outbox[l] = "none" /\ \E told \in {"stuck", "ended"} : outbox[told] # "none"
    /\ outbox[l] # "sent"
    /\ l \notin preparing \cup Range(queue)
    /\ preparing' = preparing \cup {l}
    /\ UNCHANGED <<journal, platform, outbox, pc, note, queue, hold, tries, crashes>>

\* Once ready, a notice takes its place in the same line as the agent's answer.
QueueLine(l) ==
    /\ l \in preparing
    /\ preparing' = preparing \ {l}
    /\ queue' = Append(queue, l)
    /\ UNCHANGED <<journal, platform, outbox, pc, note, hold, tries, crashes>>

Speak ==
    /\ pc = "done"
    /\ "answer" \notin Range(platform) \cup Range(queue)
    /\ queue' = Append(queue, "answer")
    /\ UNCHANGED <<journal, platform, outbox, pc, note, preparing, hold, tries, crashes>>

\* At the head, a notice checks for the agent's message in the place (src/gateway/outbox.ts postLine, with
\* src/gateway/log.ts lineId). If it came already, skip the notice without recording a send. Otherwise keep the send
\* ID before posting. A send that a crash left unclear uses the same ID.
Turn ==
    /\ queue # <<>>
    /\ LET first == Head(queue)
       IN \/ /\ first = "answer"
             /\ platform' = Append(platform, first)
             /\ queue' = Tail(queue)
             /\ UNCHANGED outbox
          \/ /\ first \in Lines
             /\ "answer" \in Range(platform)
             /\ queue' = Tail(queue)
             /\ UNCHANGED <<outbox, platform>>
          \/ /\ first \in Lines
             /\ "answer" \notin Range(platform)
             /\ IF outbox[first] = "none"
                THEN /\ outbox' = [outbox EXCEPT ![first] = "sending"]
                     /\ UNCHANGED <<platform, queue>>
                ELSE /\ platform' = IF first \in Range(platform) THEN platform ELSE Append(platform, first)
                     /\ outbox' = [outbox EXCEPT ![first] = "sent"]
                     /\ queue' = Tail(queue)
    /\ UNCHANGED <<journal, pc, note, preparing, hold, tries, crashes>>

\* The process dies: what is in memory is gone, also the hold. A try that was out is made again; an answer that had
\* begun stays in the journal as cut off (cut). A run that kept the note but not the answer asks the model again.
Crash ==
    /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ note' = FALSE
    /\ preparing' = {}
    /\ queue' = <<>>
    /\ hold' = "none"
    /\ pc' = IF pc = "noted" THEN "request" ELSE pc
    /\ \/ journal' = journal
       \/ (pc = "noted" \/ (pc = "request" /\ ~Spent(journal))) /\ journal' = Append(journal, "cut")
    /\ UNCHANGED <<platform, outbox, tries>>

Next ==
    \/ \E kind \in Kinds : Fail(kind)
    \/ CostlyStop \/ Refuse \/ Back \/ GiveUp
    \/ Try \/ CarryOn \/ Wake \/ Carry \/ Answer \/ KeepAnswer \/ Speak
    \/ \E l \in Lines : Prepare(l) \/ QueueLine(l)
    \/ Turn
    \/ Crash

\* The model answers in the end: after MaxTries, a try no longer fails, and a ping gets its answer. Once Pots no longer
\* checks the model, the bot goes on only with new work, which comes in the end.
Spec ==
    Init /\ [][Next]_vars
    /\ WF_vars(Try) /\ WF_vars(Back) /\ WF_vars(CarryOn) /\ WF_vars(Carry) /\ WF_vars(Answer) /\ WF_vars(KeepAnswer) /\ WF_vars(Speak)
    /\ WF_vars(CostlyStop) /\ WF_vars(Wake /\ hold = "unchecked")
    /\ WF_vars(Turn)
    /\ \A l \in Lines : WF_vars(QueueLine(l))

TypeOK ==
    /\ journal \in Seq(Failed \cup {"cut", "note", "answer"})
    /\ platform \in Seq(Lines \cup {"answer"})
    /\ outbox \in [Lines -> {"none", "sending", "sent"}]
    /\ pc \in {"request", "sleep", "ended", "noted", "done"}
    /\ note \in BOOLEAN
    /\ preparing \subseteq Lines
    /\ queue \in Seq(Lines \cup {"answer"})
    /\ hold \in {"none", "checking", "unchecked"}
    /\ tries \in 1..MaxTries
    /\ crashes \in 0..MaxCrashes

Positions(seq, item) == {i \in 1..Len(seq) : seq[i] = item}

\* No line comes after the agent's answer.
NoLineAfterAnswer == \A i \in Positions(platform, "answer") : \A j \in 1..Len(platform) : j > i => platform[j] = "answer"

\* Each line at most once.
OneLineEach == \A l \in Lines : Cardinality(Positions(platform, l)) <= 1

\* No note twice for the same failures: between two notes, a failure.
OneNote ==
    \A i, j \in Positions(journal, "note") :
        i < j => \E k \in (i + 1)..(j - 1) : journal[k] \in Sent \cup {"stop"}

\* A kept answer never comes right after failures long enough to tell: their note is between them.
NoteBeforeAnswer ==
    \A i \in Positions(journal, "answer") :
        LET before == SubSeq(journal, 1, i - 1)
        IN ~(FailCount(before) > 0 /\ Told(before))

\* No asking without end: a run that waits to try again has fewer failed tries than StopTries, and fewer that may have
\* cost money than CostlyTries.
WaitsWithinLimits == pc = "sleep" => Tried(journal) < StopTries /\ Costly(journal) < CostlyTries

\* After a stop, until the model answers, no run waits to try again: a new run makes one try.
OneTryAfterStop == pc = "sleep" => "stop" \notin Range(Failures(journal))

\* No asking without end, also when crashes cut answers off: past CostlyTries, each request that may have cost money
\* is a new run's one try after a stop.
CostlyWithinStops == Costly(journal) <= CostlyTries + Count(Failures(journal), {"stop"})

\* The model's answer reaches the place in the end.
Answered == <>(pc = "done" /\ "answer" \in Range(platform))

=============================================================================

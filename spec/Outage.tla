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
(*                                                                         *)
(* While the run sleeps, once the failing is long enough to tell, Pots     *)
(* posts one line in the place: send ID per outage, kept in the outbox     *)
(* before the post. A line a crash left unclear goes again only while the  *)
(* run still waits. When the run stops, Pots posts the line that says so.  *)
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
(*   out in the order of the sends: a line on its way comes before the     *)
(*   agent's answer that is sent after it.                                 *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    MaxTries,     \* how many requests the checker follows
    StopTries,    \* failed tries in a row at which the run stops (9)
    CostlyTries,  \* failures that may have cost money at which the run stops (3)
    Notice,       \* failures after which the failing is told (a minute)
    MaxCrashes

\* A failure that passes, one that may have cost money, one whose response named a near time, one that says the usage
\* limit is reached or names a far time.
Kinds == {"fail", "costly", "known", "spent"}
Sent == {"fail", "costly", "known"}
Lines == {"stuck", "ended"}

VARIABLES
    journal,   \* durable: the conversation after the wake: "fail", "costly", "known", "stop", "note", "answer"
    platform,  \* the place's messages in order: "stuck" and "ended" (Pots' lines) and "answer" (the agent's)
    outbox,    \* durable: each line's send ID, "none", "sending" or "sent"
    pc,        \* "request": a try is due; "sleep": waits to try again; "ended": stopped; "noted": the note is kept, the answer not yet; "done"
    note,      \* in memory: the request that is out carries a note
    posting,   \* in memory: the lines whose post is on its way
    held,      \* in memory: Pots holds the model's requests
    tries,
    crashes

vars == <<journal, platform, outbox, pc, note, posting, held, tries, crashes>>

Init ==
    /\ journal = <<>>
    /\ platform = <<>>
    /\ outbox = [l \in Lines |-> "none"]
    /\ pc = "request"
    /\ note = FALSE
    /\ posting = {}
    /\ held = FALSE
    /\ tries = 1
    /\ crashes = 0

Count(seq, items) == Len(SelectSeq(seq, LAMBDA x : x \in items))
Range(seq) == {seq[i] : i \in 1..Len(seq)}
\* The failures since the last answer or note, as readFailing reads them from the journal.
Failures(j) ==
    LET ends == {i \in 1..Len(j) : j[i] \in {"note", "answer"}}
        from == IF ends = {} THEN 1 ELSE (CHOOSE i \in ends : \A k \in ends : k <= i) + 1
    IN SubSeq(j, from, Len(j))
\* The tries that went out and failed, and of them those that may have cost money; not Pots' stops.
Tried(j) == Count(Failures(j), Sent)
Costly(j) == Count(Failures(j), {"costly"})
Told(j) == Len(Failures(j)) >= Notice \/ "stop" \in Range(Failures(j))
\* The newest failure ended a run: a try now is a new run's, which makes one.
Stopped(j) == Len(j) > 0 /\ j[Len(j)] = "stop"

\* A try goes out and fails. Pots' stop takes the failure's place, and holds the model, when the failure says the usage
\* limit is reached, or is the StopTries-th failed try, or the CostlyTries-th that may have cost money, or is the one try
\* of a new run after a stop.
Fail(kind) ==
    /\ pc = "request"
    /\ tries < MaxTries
    /\ LET stop == kind = "spent" \/ Stopped(journal) \/ Tried(journal) + 1 >= StopTries \/ (kind = "costly" /\ Costly(journal) + 1 >= CostlyTries)
       IN /\ journal' = Append(journal, IF stop THEN "stop" ELSE kind)
          /\ pc' = IF stop THEN "ended" ELSE "sleep"
          /\ held' = (held \/ stop)
    /\ note' = FALSE
    /\ UNCHANGED <<platform, outbox, posting, tries, crashes>>

\* While the model is held, a try that is no check gets Pots' stop, without a request, and the run ends.
Refuse ==
    /\ pc = "request"
    /\ tries < MaxTries
    /\ held
    /\ journal' = Append(journal, "stop")
    /\ pc' = "ended"
    /\ note' = FALSE
    /\ UNCHANGED <<platform, outbox, posting, held, tries, crashes>>

\* A ping gets an answer: the hold ends.
Back ==
    /\ held
    /\ held' = FALSE
    /\ UNCHANGED <<journal, platform, outbox, pc, note, posting, tries, crashes>>

NextTry == tries' = IF tries < MaxTries THEN tries + 1 ELSE tries

\* After the sleep, the next try.
Try ==
    /\ pc = "sleep"
    /\ pc' = "request"
    /\ NextTry
    /\ UNCHANGED <<journal, platform, outbox, note, posting, held, crashes>>

\* A run that stopped goes on by itself once its model is not held: a new run, which makes one try.
CarryOn ==
    /\ pc = "ended"
    /\ ~held
    /\ pc' = "request"
    /\ NextTry
    /\ UNCHANGED <<journal, platform, outbox, note, posting, held, crashes>>

\* A new wake starts a run after one that ended, also while the model is held.
Wake ==
    /\ pc = "ended"
    /\ tries < MaxTries
    /\ pc' = "request"
    /\ NextTry
    /\ UNCHANGED <<journal, platform, outbox, note, posting, held, crashes>>

\* beforeRequest: the request carries a note when the failing is long enough to tell and the context has none for it.
Carry ==
    /\ pc = "request"
    /\ ~note
    /\ Len(Failures(journal)) > 0 /\ Told(journal)
    /\ note' = TRUE
    /\ UNCHANGED <<journal, platform, outbox, pc, posting, held, tries, crashes>>

\* The model answers, which ends the hold. afterResponse keeps the note the request carried, in a commit before
\* pi-durable keeps the answer.
Answer ==
    /\ pc = "request"
    /\ (Len(Failures(journal)) > 0 /\ Told(journal)) => note
    /\ IF note
       THEN /\ journal' = Append(journal, "note")
            /\ pc' = "noted"
       ELSE /\ journal' = Append(journal, "answer")
            /\ pc' = "done"
    /\ note' = FALSE
    /\ held' = FALSE
    /\ UNCHANGED <<platform, outbox, posting, tries, crashes>>

KeepAnswer ==
    /\ pc = "noted"
    /\ journal' = Append(journal, "answer")
    /\ pc' = "done"
    /\ UNCHANGED <<platform, outbox, note, posting, held, tries, crashes>>

\* The agent's answer goes out in the place, after the lines on their way there.
Speak ==
    /\ pc = "done"
    /\ "answer" \notin Range(platform)
    /\ posting = {}
    /\ platform' = Append(platform, "answer")
    /\ UNCHANGED <<journal, outbox, pc, note, posting, held, tries, crashes>>

\* A line starts: the stuck one while the run sleeps and the failing is long enough, the ended one once it stopped. One
\* that a crash left unclear starts again only while the run still waits.
StartLine(l) ==
    /\ l = "stuck" => pc = "sleep" /\ Len(Failures(journal)) >= Notice
    /\ l = "ended" => pc = "ended" /\ outbox[l] = "none"
    /\ outbox[l] # "sent"
    /\ l \notin posting
    /\ outbox' = [outbox EXCEPT ![l] = "sending"]
    /\ posting' = posting \cup {l}
    /\ UNCHANGED <<journal, platform, pc, note, held, tries, crashes>>

\* The chat app takes it; the outbox finds a post that is there already by its send ID, and does not post it again.
Post(l) ==
    /\ l \in posting
    /\ platform' = IF l \in Range(platform) THEN platform ELSE Append(platform, l)
    /\ outbox' = [outbox EXCEPT ![l] = "sent"]
    /\ posting' = posting \ {l}
    /\ UNCHANGED <<journal, pc, note, held, tries, crashes>>

\* The process dies: what is in memory is gone, also the hold. A try that was out counts as a failed one and is made
\* again; a run that kept the note but not the answer asks the model again.
Crash ==
    /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ note' = FALSE
    /\ posting' = {}
    /\ held' = FALSE
    /\ pc' = IF pc = "noted" THEN "request" ELSE pc
    /\ UNCHANGED <<journal, platform, outbox, tries>>

Next ==
    \/ \E kind \in Kinds : Fail(kind)
    \/ Refuse \/ Back
    \/ Try \/ CarryOn \/ Wake \/ Carry \/ Answer \/ KeepAnswer \/ Speak
    \/ \E l \in Lines : StartLine(l) \/ Post(l)
    \/ Crash

\* The model answers in the end: after MaxTries, a try no longer fails, and a ping gets its answer.
Spec ==
    Init /\ [][Next]_vars
    /\ WF_vars(Try) /\ WF_vars(Back) /\ WF_vars(CarryOn) /\ WF_vars(Carry) /\ WF_vars(Answer) /\ WF_vars(KeepAnswer) /\ WF_vars(Speak)
    /\ \A l \in Lines : WF_vars(Post(l))

TypeOK ==
    /\ journal \in Seq(Sent \cup {"stop", "note", "answer"})
    /\ platform \in Seq(Lines \cup {"answer"})
    /\ outbox \in [Lines -> {"none", "sending", "sent"}]
    /\ pc \in {"request", "sleep", "ended", "noted", "done"}
    /\ note \in BOOLEAN
    /\ posting \subseteq Lines
    /\ held \in BOOLEAN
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
        IN ~(Len(Failures(before)) > 0 /\ Told(before))

\* No asking without end: a run that waits to try again has fewer failed tries than StopTries, and fewer that may have
\* cost money than CostlyTries.
WaitsWithinLimits == pc = "sleep" => Tried(journal) < StopTries /\ Costly(journal) < CostlyTries

\* After a stop, until the model answers, no run waits to try again: a new run makes one try.
OneTryAfterStop == pc = "sleep" => "stop" \notin Range(Failures(journal))

\* The model's answer reaches the place in the end.
Answered == <>(pc = "done" /\ "answer" \in Range(platform))

=============================================================================

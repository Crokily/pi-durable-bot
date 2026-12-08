------------------------------- MODULE Outage -------------------------------
(***************************************************************************)
(* A bot whose model fails, as src/agent/availability.ts, the retry and    *)
(* the note of src/agent/agent.ts and the lines of src/bot/bot.ts handle   *)
(* it: one run, the wake a person sent it in one place, and its model,     *)
(* which fails for a while and then answers. The process may die between   *)
(* any two steps.                                                          *)
(*                                                                         *)
(* The run does not end when a request fails: pi-durable records the       *)
(* failure in the journal and sleeps, durably, until it tries again. Pots  *)
(* counts from the journal, at each try, the failures since the model last *)
(* answered: a failure whose response named a wait time (a 429 with a      *)
(* reset) does not count toward the 24 hours, and a failure that may have  *)
(* cost money counts toward the costly ones; a failure of a model whose    *)
(* price is 0 never is one. At the 24 hours, and for a failure whose words    *)
(* say the account has no usage left, Pots turns the failure into one         *)
(* pi-ai does not count as passing, and the run ends: only a person or its    *)
(* reset lifts such a limit. A new wake later starts a run that makes one     *)
(* try. Past the costly limit the run waits on                                *)
(* but sends nothing: Pots answers each try itself with a failure that     *)
(* passes, until the model answers again, which a tiny request (a ping) or *)
(* another request of the model in the process shows. That answer is kept *)
(* in memory only; then the next try goes out.                            *)
(*                                                                         *)
(* While the run sleeps, once the failing is long enough to tell, Pots     *)
(* posts one line in the place: send ID per outage, kept in the outbox     *)
(* before the post. Once the run is past the costly limit, one more line   *)
(* says that it sends nothing until the model answers. A line a crash left *)
(* unclear goes again only while the run still waits. When the run ends    *)
(* without an answer, Pots posts the line that says so.                    *)
(*                                                                         *)
(* When the model answers after a failing long enough to tell, the request *)
(* carried a note, and Pots keeps the note in the journal before it keeps  *)
(* the answer: two commits. A request after a crash between them reads the *)
(* kept note in its context and carries no second one.                     *)
(*                                                                         *)
(* Assumptions:                                                            *)
(* - Time is counted in tries: the gap between two tries is at most 5      *)
(*   minutes, so a number of tries stands for a time.                      *)
(* - The outbox sends a send ID once (Outbox.tla), and a place's posts go  *)
(*   out in the order of the sends: a line on its way comes before the     *)
(*   agent's answer that is sent after it.                                 *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    MaxTries,     \* how many requests the checker follows
    GiveUp,       \* failures with no wait time known after which the run stops (24 hours)
    CostlyTries,  \* failures that may have cost money after which the run stops
    Notice,       \* failures after which the failing is told (a minute)
    MaxCrashes

Kinds == {"fail", "costly", "known", "spent"}   \* a failure, one that may have cost money, one whose response named a wait time, one whose words say the account has no usage left
Lines == {"stuck", "paused", "ended"}
Failed == Kinds \cup {"held", "stop"}   \* in the journal: also a try Pots answered itself, and a stop

VARIABLES
    journal,   \* durable: the conversation after the wake: "fail", "costly", "known", "held", "stop", "note", "answer"
    platform,  \* the place's messages in order: "stuck", "paused" and "ended" (Pots' lines) and "answer" (the agent's)
    outbox,    \* durable: each line's send ID, "none", "sending" or "sent"
    pc,        \* "request": a try is out; "sleep": waits to try again; "ended": stopped; "noted": the note is kept, the answer not yet; "done"
    note,      \* in memory: the request that is out carries a note
    posting,   \* in memory: the lines whose post is on its way
    back,      \* in memory: the model answered (a ping, or another request) since the run's newest failure
    answers,   \* for the checks: how often the model answered so
    spent,     \* for the checks: the requests that went out past the costly limit, but a new run's first
    tries,
    crashes

vars == <<journal, platform, outbox, pc, note, posting, back, answers, spent, tries, crashes>>

Init ==
    /\ journal = <<>>
    /\ platform = <<>>
    /\ outbox = [l \in Lines |-> "none"]
    /\ pc = "request"
    /\ note = FALSE
    /\ posting = {}
    /\ back = FALSE
    /\ answers = 0
    /\ spent = 0
    /\ tries = 1
    /\ crashes = 0

Count(seq, items) == Len(SelectSeq(seq, LAMBDA x : x \in items))
\* The failures since the last answer or note, as readFailing reads them from the journal.
Failures(j) ==
    LET ends == {i \in 1..Len(j) : j[i] \in {"note", "answer"}}
        from == IF ends = {} THEN 1 ELSE (CHOOSE i \in ends : \A k \in ends : k <= i) + 1
    IN SubSeq(j, from, Len(j))
Unknown(j) ==   \* the failures since the newest one that named a wait time
    LET f == Failures(j)
        named == {i \in 1..Len(f) : f[i] = "known"}
        from == IF named = {} THEN 1 ELSE (CHOOSE i \in named : \A k \in named : k <= i) + 1
    IN Count(SubSeq(f, from, Len(f)), {"fail", "costly", "held", "stop"})
Costly(j) == Count(Failures(j), {"costly"})
Told(j) == Len(Failures(j)) >= Notice \/ "stop" \in {Failures(j)[i] : i \in 1..Len(Failures(j))}
\* Past the costly limit: the run sends nothing until the model answers again.
Paused(j) == Costly(j) >= CostlyTries
\* The newest failure ended a run: a try now is a new run's, which goes out once.
Stopped(j) == Len(j) > 0 /\ j[Len(j)] = "stop"
\* The try goes out to the model.
Out(j) == ~Paused(j) \/ back \/ Stopped(j)
\* A request that goes out past the costly limit, but a new run's first.
Spend == spent' = IF Paused(journal) /\ ~Stopped(journal) THEN spent + 1 ELSE spent

\* A try that went out fails. At the 24 hours, and for a failure that says the account has no usage left, Pots' stop
\* takes the failure's place and the run ends: no wait lifts such a limit.
Fail(kind) ==
    /\ pc = "request"
    /\ tries < MaxTries
    /\ Out(journal)
    /\ LET stop == kind = "spent" \/ (kind # "known" /\ Unknown(journal) + 1 >= GiveUp)
       IN /\ journal' = Append(journal, IF stop THEN "stop" ELSE kind)
          /\ pc' = IF stop THEN "ended" ELSE "sleep"
    /\ note' = FALSE
    /\ back' = FALSE
    /\ Spend
    /\ UNCHANGED <<platform, outbox, posting, answers, tries, crashes>>

\* Past the costly limit, while the model has not answered: Pots answers the try itself with a failure that passes; at
\* the 24 hours, with its stop.
Hold ==
    /\ pc = "request"
    /\ tries < MaxTries
    /\ ~Out(journal)
    /\ LET stop == Unknown(journal) + 1 >= GiveUp
       IN /\ journal' = Append(journal, IF stop THEN "stop" ELSE "held")
          /\ pc' = IF stop THEN "ended" ELSE "sleep"
    /\ note' = FALSE
    /\ UNCHANGED <<platform, outbox, posting, back, answers, spent, tries, crashes>>

\* Past the costly limit, the model answers a ping, or another request of it answers in the process. A ping refused for
\* good, such as for a login, counts too: the provider is there, and the request goes out to show why.
Back ==
    /\ pc \in {"request", "sleep"}
    /\ Paused(journal)
    /\ ~back
    /\ back' = TRUE
    /\ answers' = answers + 1
    /\ UNCHANGED <<journal, platform, outbox, pc, note, posting, spent, tries, crashes>>

\* After the sleep, the next try; a new wake starts a run after one that ended.
Try ==
    /\ pc \in {"sleep", "ended"}
    /\ pc' = "request"
    /\ tries' = IF tries < MaxTries THEN tries + 1 ELSE tries
    /\ UNCHANGED <<journal, platform, outbox, note, posting, back, answers, spent, crashes>>

\* beforeRequest: the request carries a note when the failing is long enough to tell and the context has none for it.
Carry ==
    /\ pc = "request"
    /\ ~note
    /\ Len(Failures(journal)) > 0 /\ Told(journal)
    /\ note' = TRUE
    /\ UNCHANGED <<journal, platform, outbox, pc, posting, back, answers, spent, tries, crashes>>

\* The model answers. afterResponse keeps the note the request carried, in a commit before pi-durable keeps the answer.
Answer ==
    /\ pc = "request"
    /\ Out(journal)
    /\ (Len(Failures(journal)) > 0 /\ Told(journal)) => note
    /\ IF note
       THEN /\ journal' = Append(journal, "note")
            /\ pc' = "noted"
       ELSE /\ journal' = Append(journal, "answer")
            /\ pc' = "done"
    /\ note' = FALSE
    /\ Spend
    /\ UNCHANGED <<platform, outbox, posting, back, answers, tries, crashes>>

KeepAnswer ==
    /\ pc = "noted"
    /\ journal' = Append(journal, "answer")
    /\ pc' = "done"
    /\ UNCHANGED <<platform, outbox, note, posting, back, answers, spent, tries, crashes>>

\* The agent's answer goes out in the place, after the lines on their way there.
Speak ==
    /\ pc = "done"
    /\ "answer" \notin {platform[i] : i \in 1..Len(platform)}
    /\ posting = {}
    /\ platform' = Append(platform, "answer")
    /\ UNCHANGED <<journal, outbox, pc, note, posting, back, answers, spent, tries, crashes>>

\* A line starts: the stuck one while the run sleeps and the failing is long enough, the paused one while it sleeps past
\* the costly limit, the ended one once it stopped. One that a crash left unclear starts again only while the run still
\* waits.
StartLine(l) ==
    /\ l = "stuck" => pc = "sleep" /\ Len(Failures(journal)) >= Notice /\ ~Paused(journal)
    /\ l = "paused" => pc = "sleep" /\ Paused(journal)
    /\ l = "ended" => pc = "ended" /\ outbox[l] = "none"
    /\ outbox[l] # "sent"
    /\ l \notin posting
    /\ outbox' = [outbox EXCEPT ![l] = "sending"]
    /\ posting' = posting \cup {l}
    /\ UNCHANGED <<journal, platform, pc, note, back, answers, spent, tries, crashes>>

\* The chat app takes it; the outbox finds a post that is there already by its send ID, and does not post it again.
Post(l) ==
    /\ l \in posting
    /\ platform' = IF l \in {platform[i] : i \in 1..Len(platform)} THEN platform ELSE Append(platform, l)
    /\ outbox' = [outbox EXCEPT ![l] = "sent"]
    /\ posting' = posting \ {l}
    /\ UNCHANGED <<journal, pc, note, back, answers, spent, tries, crashes>>

\* The process dies: what is in memory is gone, also that the model answered again. A try that was out counts as a
\* failed one and is made again; a run that kept the note but not the answer asks the model again.
Crash ==
    /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ note' = FALSE
    /\ posting' = {}
    /\ back' = FALSE
    /\ pc' = IF pc = "noted" THEN "request" ELSE pc
    /\ UNCHANGED <<journal, platform, outbox, answers, spent, tries>>

Next ==
    \/ \E kind \in Kinds : Fail(kind)
    \/ Hold \/ Back
    \/ Try \/ Carry \/ Answer \/ KeepAnswer \/ Speak
    \/ \E l \in Lines : StartLine(l) \/ Post(l)
    \/ Crash

\* The model answers in the end: after MaxTries, a try no longer fails, and a ping gets its answer.
Spec == Init /\ [][Next]_vars /\ WF_vars(Try) /\ WF_vars(Back) /\ WF_vars(Carry) /\ WF_vars(Answer) /\ WF_vars(KeepAnswer) /\ WF_vars(Speak) /\ \A l \in Lines : WF_vars(Post(l))

TypeOK ==
    /\ journal \in Seq(Failed \cup {"note", "answer"})
    /\ platform \in Seq(Lines \cup {"answer"})
    /\ outbox \in [Lines -> {"none", "sending", "sent"}]
    /\ pc \in {"request", "sleep", "ended", "noted", "done"}
    /\ note \in BOOLEAN
    /\ posting \subseteq Lines
    /\ back \in BOOLEAN
    /\ answers \in Nat
    /\ spent \in Nat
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
        i < j => \E k \in (i + 1)..(j - 1) : journal[k] \in Failed

\* A kept answer never comes right after failures long enough to tell: their note is between them.
NoteBeforeAnswer ==
    \A i \in Positions(journal, "answer") :
        LET before == SubSeq(journal, 1, i - 1)
        IN ~(Len(Failures(before)) > 0 /\ Told(before))

\* A run that waits has not reached the 24 hours: past them without a known time, it stopped.
WaitsWithinLimits == pc = "sleep" => Unknown(journal) < GiveUp

\* Past the costly limit, each request that went out, but a new run's first, went out after the model answered again.
SentAfterAnswers == spent <= answers

\* The model's answer reaches the place in the end.
Answered == <>(pc = "done" /\ "answer" \in {platform[i] : i \in 1..Len(platform)})

=============================================================================

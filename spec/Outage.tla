------------------------------- MODULE Outage -------------------------------
(***************************************************************************)
(* A bot whose model fails, as src/agent/availability.ts, the retry and    *)
(* the note of src/agent/agent.ts and the lines of src/bot/bot.ts handle   *)
(* it: one run, the wake a person sent it in one place, and its model,     *)
(* which fails for a while and then answers. The process may die between   *)
(* any two steps, and so may the bot alone: after a storage error, the     *)
(* gateway starts it again in the same process once it can write           *)
(* (Bot.failure, Bot.canWrite). What Pots holds of a model is the          *)
(* process's, one Availability for all its bots, so a bot that starts      *)
(* again finds the holds as they were.                                     *)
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
(* The bot may have a list of models (fallback in bot.json; Models = 1     *)
(* without one). When a run stops for a usage limit, the first model of    *)
(* the list that is not held goes on with it at once, and nobody is told.  *)
(* When all are held, Pots tells, and the first that answers goes on. A    *)
(* model higher up takes over again only between runs.                     *)
(* Another bot of the computer may use a model up at any time. Which model *)
(* is in use is durable, written with the entry in the journal that starts the   *)
(* count anew ("switch"). After a crash Pots holds the models above it     *)
(* until they answer a ping.                                               *)
(*                                                                         *)
(* An answer a crash cut off after it began may have cost money: it counts *)
(* with the failures that may have, also when no request failed, and once  *)
(* they reach CostlyTries, Pots stops the run without a request.           *)
(*                                                                         *)
(* While the run sleeps, once the failing is long enough to tell, Pots     *)
(* posts one line in the place: send ID per outage, kept in the outbox     *)
(* before the post. When the run stops, Pots posts the line that says so.  *)
(* A line that did not go out, or whose outcome is not known (the post     *)
(* failed, or the process died), goes again with its send ID when it is    *)
(* due again: the stuck line while the run still waits, after a failed try *)
(* or at the next start, and the ended line at the next start while no run *)
(* has followed the stopped one. While the model is down, no bot can       *)
(* decide whether to repeat it, and a missing line does more harm than one *)
(* that comes twice. So where the channel cannot say whether a line went   *)
(* out, it may come twice.                                                 *)
(*                                                                         *)
(* When the model answers after a failing long enough to tell, the request *)
(* carried a note, and Pots keeps the note in the journal before it keeps  *)
(* the answer: two commits. A request after a crash between them reads the *)
(* kept note in its context and carries no second one. When only a switch  *)
(* followed the failures, the request has a note only when a line went out.*)
(*                                                                         *)
(* Assumptions:                                                            *)
(* - A failure whose response named a near time (a 429 with a reset) is    *)
(*   a try like any other; one that named a far time is a "spent" one.     *)
(* - A check, a request that goes out while the model is held, can come at *)
(*   any try: Pots lets one out at most once a minute.                     *)
(* - The outbox sends the agent's answer once (Outbox.tla), and a place's *)
(*   posts go out in the order of the sends. Only after finding the places *)
(*   to tell does a line enter that order. The bot can answer in the       *)
(*   meantime.                                                             *)
(* - With CanLook, findSent is exact, or it fails and the line waits until *)
(*   it is due again (Slack). Email and a comment on a Feishu document are *)
(*   without CanLook here: no copy in the Sent folder or in the comment    *)
(*   does not prove that the line did not go out, so it is posted again.   *)
(*   Discord and a Feishu chat drop a repeat for some time; this model     *)
(*   does not show that.                                                   *)
(* - A post that failed does not reach the platform later.                 *)
(*                                                                         *)
(* Not modelled:                                                           *)
(* - A try that waits because another request of the bot (a child's, the    *)
(*   judge's) was told a near time. It fails without a request, and in the *)
(*   journal it is newer than a stop, so OneTryAfterStop does not hold for *)
(*   the tries after it.                                                   *)
(* - More than one outage. A stuck line of an earlier one can keep a later *)
(*   one's from the place (src/gateway/log.ts lineId).                     *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    MaxTries,     \* how many requests the checker follows
    StopTries,    \* failed tries in a row at which the run stops (9, MAX_TRIES of src/core/outage.ts)
    CostlyTries,  \* failures that may have cost money at which the run stops (3, COSTLY_TRIES of src/core/outage.ts)
    Notice,       \* failures after which the failing is told (a minute)
    CanLook,      \* TRUE: the channel can say whether a line went out (findSent)
    MaxOthers,    \* how often another bot of the computer uses a model up
    Models,       \* how many models the bot may use, 1 the bot's own, the others in the order of the list
    MaxFailedPosts, \* how many posts of a line fail
    MaxCrashes

\* A failure that passes, one that may have cost money, one whose response named a near time, one that says the usage
\* limit is reached or names a far time.
Kinds == {"fail", "costly", "known", "spent"}
Sent == {"fail", "costly", "known"}
\* Entries that are failures: the tries that went out and failed, and Pots' stops; not a cut-off answer ("cut").
\* "limit" is Pots' stop for a usage limit, "stop" one for another reason.
Stops == {"stop", "limit"}
Failed == Sent \cup Stops
Lines == {"stuck", "ended", "unchecked"}

VARIABLES
    journal,   \* durable: the conversation after the wake: "fail", "costly", "known", "stop", "limit", "cut", "switch", "note", "answer"
    platform,  \* the place's messages in order: "stuck", "ended" and "unchecked" (Pots' lines) and "answer" (the agent's)
    outbox,    \* durable: each line's send ID, "none", "sending", "unsent" (it surely did not go out) or "sent"
    pc,        \* "request": a try is due; "sleep": waits to try again; "stopped": the run ended, and Pots has not chosen yet; "ended": it waits for a model; "noted": the note is kept, the answer not yet; "done"
    note,      \* in memory: the request that is out carries a note
    preparing, \* in memory: Pots is finding the places to tell
    queue,     \* in memory: the place's outbox line, both notices and the agent's send
    post,      \* in memory: the line at the head is about to be posted: "new", "again" (it may have gone out before) or "none"
    failed,    \* posts of lines that failed
    unclear,   \* without CanLook: posts of lines that reached the platform, and Pots did not learn it
    on,        \* durable: the model in use
    hold,      \* in the process's memory, of each model: "none"; "checking": Pots holds its requests and pings it; "unchecked": holds them, no pings
    spent,     \* in the process's memory: the models held for a usage limit
    tries,
    others,
    crashes

posting == <<preparing, queue, post, failed, unclear>>
models == <<on, hold, spent, others>>
vars == <<journal, platform, outbox, pc, note, posting, models, tries, crashes>>

Init ==
    /\ journal = <<>>
    /\ platform = <<>>
    /\ outbox = [l \in Lines |-> "none"]
    /\ pc = "request"
    /\ note = FALSE
    /\ preparing = {}
    /\ queue = <<>>
    /\ post = "none"
    /\ failed = 0
    /\ unclear = 0
    /\ on = 1
    /\ spent = {}
    /\ hold = [m \in 1..Models |-> "none"]
    /\ others = 0
    /\ tries = 1
    /\ crashes = 0

Count(seq, items) == Len(SelectSeq(seq, LAMBDA x : x \in items))
Range(seq) == {seq[i] : i \in 1..Len(seq)}
After(j, items) ==
    LET ends == {i \in 1..Len(j) : j[i] \in items}
        from == IF ends = {} THEN 1 ELSE (CHOOSE i \in ends : \A k \in ends : k <= i) + 1
    IN SubSeq(j, from, Len(j))
\* The failures since the last answer, note or switch, as readTries reads them from the journal.
Failures(j) == After(j, {"note", "answer", "switch"})
\* With the models before it, as the note reads them.
Outage(j) == After(j, {"note", "answer"})
Switched(j) == "switch" \in Range(Outage(j))
\* The failures since then, without the cut-off answers: readFailing gives none when there are only those.
FailCount(j) == Count(Failures(j), Failed)
\* The tries that went out and failed, and those that may have cost money, with the answers a crash cut off; not Pots' stops.
Tried(j) == Count(Failures(j), Sent)
Costly(j) == Count(Failures(j), {"costly", "cut"})
Told(j) == FailCount(j) >= Notice \/ Stops \cap Range(Failures(j)) # {}
\* The newest failure ended a run: a try now is a new run's, which makes one.
Newest(j) == LET f == SelectSeq(j, LAMBDA x : x # "cut") IN IF f = <<>> THEN "none" ELSE f[Len(f)]
Stopped(j) == Newest(j) \in Stops
\* CostlyTries requests that may have cost money, and no stop right before: the next try gets Pots' stop without a
\* request. A new run's one try after a stop that a crash cut off has used it.
Spent(j) == Costly(j) >= CostlyTries /\ ~(Len(j) > 0 /\ j[Len(j)] \in Stops)
\* With one model there is nothing to choose: the run waits at once, and why it stopped makes no difference.
AfterRun == IF Models = 1 THEN "ended" ELSE "stopped"
Stop(limit) == IF Models > 1 /\ limit THEN "limit" ELSE "stop"
\* A stop holds the model; one that is held already stays as it is, but for a time the failure named, which brings a
\* ping then, and checks after it ("spent" also stands for such a time).
Holds(limit) ==
    /\ \E h \in IF hold[on] = "none" THEN {"checking"} ELSE IF limit THEN {hold[on], "checking"} ELSE {hold[on]} : hold' = [hold EXCEPT ![on] = h]
    /\ spent' = IF Models > 1 /\ limit THEN spent \cup {on} ELSE spent \ {on}
    /\ UNCHANGED <<on, others>>

\* A try goes out and fails. Pots' stop takes the failure's place, and holds the model, when the failure says the usage
\* limit is reached, or is the StopTries-th failed try, or the CostlyTries-th that may have cost money, or is the one try
\* of a new run after a stop.
Fail(kind) ==
    /\ pc = "request"
    /\ tries < MaxTries
    /\ ~Spent(journal)
    \* While the model is held, the try is its check: its failure stops the run, also a new child's.
    /\ LET stop == kind = "spent" \/ hold[on] # "none" \/ Stopped(journal) \/ Tried(journal) + 1 >= StopTries \/ (kind = "costly" /\ Costly(journal) + 1 >= CostlyTries)
       IN /\ journal' = Append(journal, IF stop THEN Stop(kind = "spent") ELSE kind)
          /\ pc' = IF stop THEN AfterRun ELSE "sleep"
          /\ IF stop THEN Holds(kind = "spent") ELSE UNCHANGED models
    /\ note' = FALSE
    /\ UNCHANGED <<platform, outbox, posting, tries, crashes>>

\* CostlyTries requests that may have cost money: the try gets Pots' stop without a request, and the run ends.
CostlyStop ==
    /\ pc = "request"
    /\ Spent(journal)
    /\ journal' = Append(journal, "stop")
    /\ pc' = AfterRun
    /\ Holds(FALSE)
    /\ note' = FALSE
    /\ UNCHANGED <<platform, outbox, posting, tries, crashes>>

\* While the model is held, a try that is no check gets Pots' stop, without a request, and the run ends.
Refuse ==
    /\ pc = "request"
    /\ tries < MaxTries
    /\ hold[on] # "none"
    /\ journal' = Append(journal, Stop(on \in spent))
    /\ pc' = AfterRun
    /\ note' = FALSE
    /\ UNCHANGED <<platform, outbox, posting, models, tries, crashes>>

\* Another bot meets the usage limit of a model.
Other(m) ==
    /\ others < MaxOthers
    /\ others' = others + 1
    /\ hold[m] = "none"
    /\ hold' = [hold EXCEPT ![m] = "checking"]
    /\ spent' = spent \cup {m}
    /\ UNCHANGED <<journal, platform, outbox, pc, note, posting, on, tries, crashes>>

\* A ping gets an answer: the hold ends.
Back(m) ==
    /\ hold[m] = "checking"
    /\ hold' = [hold EXCEPT ![m] = "none"]
    /\ spent' = spent \ {m}
    /\ UNCHANGED <<journal, platform, outbox, pc, note, posting, on, others, tries, crashes>>

\* No time named, and 6 hours without an answer: no more pings, until someone writes: that asks a model that is not in
\* use once more.
GiveUp(m) ==
    /\ \/ hold[m] = "checking" /\ hold' = [hold EXCEPT ![m] = "unchecked"]
       \/ hold[m] = "unchecked" /\ m # on /\ hold' = [hold EXCEPT ![m] = "checking"]
    /\ UNCHANGED <<journal, platform, outbox, pc, note, posting, on, spent, others, tries, crashes>>

\* The models that may take over: any other one when the model in use is at its limit, else only one above it.
Free(limited) == {m \in 1..Models : hold[m] = "none" /\ m # on /\ (limited \/ m < on)}
First(set) == CHOOSE m \in set : \A k \in set : m <= k
Take(m) ==
    /\ on' = m
    /\ journal' = Append(journal, "switch")
    /\ UNCHANGED <<hold, spent, others>>

NextTry == tries' = IF tries < MaxTries THEN tries + 1 ELSE tries

\* The run that ended is another model's to go on with, or it waits, and people are told.
Choose ==
    /\ pc = "stopped"
    /\ LET free == Free(Newest(journal) = "limit" \/ on \in spent)
       IN IF free # {}
          THEN Take(First(free)) /\ pc' = "request" /\ NextTry
          ELSE pc' = "ended" /\ UNCHANGED <<journal, models, tries>>
    /\ UNCHANGED <<platform, outbox, note, posting, crashes>>

\* While the run waits, a model that may take over answers again: it goes on.
Change ==
    /\ pc = "ended"
    /\ Free(on \in spent) # {}
    /\ Take(First(Free(on \in spent)))
    /\ pc' = "request"
    /\ NextTry
    /\ UNCHANGED <<platform, outbox, note, posting, crashes>>

\* Between runs, a model above answers again.
Return ==
    /\ pc = "done"
    /\ Free(FALSE) # {}
    /\ Take(First(Free(FALSE)))
    /\ UNCHANGED <<platform, outbox, pc, note, posting, tries, crashes>>

\* After the sleep, the next try.
Try ==
    /\ pc = "sleep"
    /\ pc' = "request"
    /\ NextTry
    /\ UNCHANGED <<journal, platform, outbox, note, posting, models, crashes>>

\* A run that stopped goes on by itself once its model is not held: a new run, which makes one try.
CarryOn ==
    /\ pc = "ended"
    /\ hold[on] = "none"
    /\ pc' = "request"
    /\ NextTry
    /\ UNCHANGED <<journal, platform, outbox, note, posting, models, crashes>>

\* New work starts a run after one that ended, also while the model is held: a wake, a routine, or a new child, which
\* starts once Pots no longer checks the model.
Wake ==
    /\ pc = "ended"
    /\ tries < MaxTries \/ hold[on] = "unchecked"
    /\ pc' = "request"
    /\ NextTry
    /\ UNCHANGED <<journal, platform, outbox, note, posting, models, crashes>>

\* beforeRequest: the request carries a note when the failing is long enough to tell and the context has none for it, or
\* after a switch, when Pots posted a line.
Carry ==
    /\ pc = "request"
    /\ ~note
    /\ IF Switched(journal) THEN \E l \in Lines : outbox[l] # "none" ELSE FailCount(journal) > 0 /\ Told(journal)
    /\ note' = TRUE
    /\ UNCHANGED <<journal, platform, outbox, pc, posting, models, tries, crashes>>

\* The model answers, which ends the hold. afterResponse keeps the note the request carried, in a commit before
\* pi-durable keeps the answer.
Answer ==
    /\ pc = "request"
    /\ ~Spent(journal)
    /\ (~Switched(journal) /\ FailCount(journal) > 0 /\ Told(journal)) => note
    /\ IF note
       THEN /\ journal' = Append(journal, "note")
            /\ pc' = "noted"
       ELSE /\ journal' = Append(journal, "answer")
            /\ pc' = "done"
    /\ note' = FALSE
    /\ hold' = [hold EXCEPT ![on] = "none"]
    /\ spent' = spent \ {on}
    /\ UNCHANGED <<platform, outbox, posting, on, others, tries, crashes>>

KeepAnswer ==
    /\ pc = "noted"
    /\ journal' = Append(journal, "answer")
    /\ pc' = "done"
    /\ UNCHANGED <<platform, outbox, note, posting, models, tries, crashes>>

\* A line is due. Finding why a run stopped and whom to tell may take until after the answer.
Prepare(l) ==
    /\ l = "stuck" => pc = "sleep" /\ FailCount(journal) >= Notice
    /\ l = "ended" => pc = "ended"
    /\ l = "unchecked" => hold[on] = "unchecked" /\ (on \in spent => \A m \in 1..Models : hold[m] # "checking") /\ pc = "ended" /\ \E told \in {"stuck", "ended"} : outbox[told] # "none"
    /\ outbox[l] # "sent"
    /\ l \notin preparing \cup Range(queue)
    /\ preparing' = preparing \cup {l}
    /\ UNCHANGED <<journal, platform, outbox, pc, note, queue, post, failed, unclear, models, tries, crashes>>

\* Once ready, a notice takes its place in the same line as the agent's answer.
QueueLine(l) ==
    /\ l \in preparing
    /\ preparing' = preparing \ {l}
    /\ queue' = Append(queue, l)
    /\ UNCHANGED <<journal, platform, outbox, pc, note, post, failed, unclear, models, tries, crashes>>

Speak ==
    /\ pc = "done"
    /\ "answer" \notin Range(platform) \cup Range(queue)
    /\ queue' = Append(queue, "answer")
    /\ UNCHANGED <<journal, platform, outbox, pc, note, preparing, post, failed, unclear, models, tries, crashes>>

Unlearned == unclear' = IF CanLook THEN unclear ELSE unclear + 1

\* The agent's answer at the head goes out.
PostAnswer ==
    /\ queue # <<>> /\ Head(queue) = "answer"
    /\ platform' = Append(platform, "answer")
    /\ queue' = Tail(queue)
    /\ UNCHANGED <<outbox, post, failed, unclear>>

\* At the head, a notice checks for the agent's message in the place (src/gateway/outbox.ts postLine, with
\* src/gateway/log.ts lineId). If it came already, skip the notice without recording a send.
Skip ==
    /\ queue # <<>> /\ Head(queue) \in Lines /\ post = "none"
    /\ "answer" \in Range(platform)
    /\ queue' = Tail(queue)
    /\ UNCHANGED <<outbox, platform, post, failed, unclear>>

\* Otherwise the outbox reads the record of the send ID. With none, or one that surely did not go out, it keeps the
\* send ID before posting. For one whose outcome is not known it looks, where the channel can: a line it finds is
\* recorded as sent, and a look that fails leaves the line for the next time it is due. Where the channel cannot, it
\* posts the line again.
Begin ==
    /\ queue # <<>> /\ Head(queue) \in Lines /\ post = "none"
    /\ "answer" \notin Range(platform)
    /\ LET l == Head(queue)
       IN \/ /\ outbox[l] \in {"none", "unsent"}
             /\ outbox' = [outbox EXCEPT ![l] = "sending"]
             /\ post' = "new"
             /\ UNCHANGED queue
          \/ /\ outbox[l] = "sending" /\ CanLook /\ l \in Range(platform)
             /\ outbox' = [outbox EXCEPT ![l] = "sent"]
             /\ queue' = Tail(queue)
             /\ UNCHANGED post
          \/ /\ outbox[l] = "sending" /\ (CanLook => l \notin Range(platform))
             /\ post' = IF CanLook THEN "new" ELSE "again"
             /\ UNCHANGED <<outbox, queue>>
          \/ /\ outbox[l] = "sending" /\ CanLook
             /\ queue' = Tail(queue)
             /\ UNCHANGED <<outbox, post>>
    /\ UNCHANGED <<platform, failed, unclear>>

\* The line goes out and is recorded as sent. Or the post fails: the platform took the line and its answer was lost, or
\* it did not go out. Only an error that says the post never left (NotSent), of a line that cannot have gone out before,
\* records that it surely did not go out.
PostLine ==
    /\ post # "none"
    /\ LET l == Head(queue)
       IN \/ /\ platform' = Append(platform, l)
             /\ outbox' = [outbox EXCEPT ![l] = "sent"]
             /\ UNCHANGED <<failed, unclear>>
          \/ /\ failed < MaxFailedPosts
             /\ failed' = failed + 1
             /\ \/ platform' = Append(platform, l) /\ Unlearned /\ UNCHANGED outbox
                \/ UNCHANGED <<platform, outbox, unclear>>
                \/ post = "new" /\ outbox' = [outbox EXCEPT ![l] = "unsent"] /\ UNCHANGED <<platform, unclear>>
    /\ queue' = Tail(queue)
    /\ post' = "none"

Turn ==
    /\ PostAnswer \/ Skip \/ Begin \/ PostLine
    /\ UNCHANGED <<journal, pc, note, preparing, models, tries, crashes>>

\* The process dies, or the bot alone starts again after a storage error: what is in the bot's memory is gone. A try that
\* was out is made again; an answer that had begun stays in the journal as cut off (cut). A run that kept the note but
\* not the answer asks the model again. The platform may have taken the line whose post was out.
Crash ==
    /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ note' = FALSE
    /\ preparing' = {}
    /\ queue' = <<>>
    /\ post' = "none"
    \* The bot starts on the model it was on, and asks those above it before it goes back (Bot.#watchAbove). A new
    \* process holds no other model; in the same process, the holds stay as they were.
    /\ \/ /\ hold' = [m \in 1..Models |-> IF m < on THEN "checking" ELSE "none"]
          /\ spent' = 1..(on - 1)
       \/ /\ hold' = [m \in 1..Models |-> IF m < on /\ hold[m] = "none" THEN "checking" ELSE hold[m]]
          /\ spent' = spent \cup 1..(on - 1)
    /\ pc' = IF pc = "noted" THEN "request" ELSE IF pc = "ended" THEN AfterRun ELSE pc
    /\ \/ journal' = journal
       \/ (pc = "noted" \/ (pc = "request" /\ ~Spent(journal))) /\ journal' = Append(journal, "cut")
    /\ \/ UNCHANGED <<platform, unclear>>
       \/ post # "none" /\ platform' = Append(platform, Head(queue)) /\ Unlearned
    /\ UNCHANGED <<outbox, failed, on, others, tries>>

Next ==
    \/ \E kind \in Kinds : Fail(kind)
    \/ CostlyStop \/ Refuse \/ Choose \/ Change \/ Return
    \/ \E m \in 1..Models : Other(m) \/ Back(m) \/ GiveUp(m)
    \/ Try \/ CarryOn \/ Wake \/ Carry \/ Answer \/ KeepAnswer \/ Speak
    \/ \E l \in Lines : Prepare(l) \/ QueueLine(l)
    \/ Turn
    \/ Crash

\* The model answers in the end: after MaxTries, a try no longer fails, and a model that Pots asks again and again
\* answers a ping. Once Pots no longer
\* checks the model, the bot goes on only with new work, which comes in the end.
Spec ==
    Init /\ [][Next]_vars
    /\ WF_vars(Try) /\ WF_vars(CarryOn) /\ WF_vars(Carry) /\ WF_vars(Answer) /\ WF_vars(KeepAnswer) /\ WF_vars(Speak)
    /\ WF_vars(CostlyStop) /\ WF_vars(Wake /\ hold[on] = "unchecked")
    /\ WF_vars(Choose) /\ WF_vars(Change) /\ WF_vars(Return)
    /\ \A m \in 1..Models : SF_vars(Back(m))
    /\ WF_vars(Turn)
    /\ \A l \in Lines : WF_vars(QueueLine(l))

TypeOK ==
    /\ journal \in Seq(Failed \cup {"cut", "switch", "note", "answer"})
    /\ platform \in Seq(Lines \cup {"answer"})
    /\ outbox \in [Lines -> {"none", "sending", "unsent", "sent"}]
    /\ pc \in {"request", "sleep", "stopped", "ended", "noted", "done"}
    /\ note \in BOOLEAN
    /\ preparing \subseteq Lines
    /\ queue \in Seq(Lines \cup {"answer"})
    /\ post \in {"none", "new", "again"}
    /\ failed \in 0..MaxFailedPosts
    /\ unclear \in 0..(MaxFailedPosts + MaxCrashes)
    /\ on \in 1..Models
    /\ hold \in [1..Models -> {"none", "checking", "unchecked"}]
    /\ spent \subseteq 1..Models
    /\ others \in 0..MaxOthers
    /\ tries \in 1..MaxTries
    /\ crashes \in 0..MaxCrashes

Positions(seq, item) == {i \in 1..Len(seq) : seq[i] = item}

\* No line comes after the agent's answer.
NoLineAfterAnswer == \A i \in Positions(platform, "answer") : \A j \in 1..Len(platform) : j > i => platform[j] = "answer"

\* Each line at most once where the channel can say whether it went out. Elsewhere, once more at most for each post that
\* reached the platform and Pots did not learn it.
OneLineEach ==
    IF CanLook
    THEN \A l \in Lines : Cardinality(Positions(platform, l)) <= 1
    ELSE Count(platform, Lines) - Cardinality(Lines \cap Range(platform)) <= unclear

\* A line that is not recorded, or that Pots says did not go out, is not in the place.
UnsentIsNotPosted == \A l \in Lines : outbox[l] \in {"none", "unsent"} => l \notin Range(platform)

\* No note twice for the same failures: between two notes, a failure.
OneNote ==
    \A i, j \in Positions(journal, "note") :
        i < j => \E k \in (i + 1)..(j - 1) : journal[k] \in Failed

\* A kept answer never comes right after failures long enough to tell: their note is between them. After a switch that
\* nobody was told of, there is none.
NoteBeforeAnswer ==
    \A i \in Positions(journal, "answer") :
        LET before == SubSeq(journal, 1, i - 1)
        IN ~(~Switched(before) /\ FailCount(before) > 0 /\ Told(before))

\* No asking without end: a run that waits to try again has fewer failed tries than StopTries, and fewer that may have
\* cost money than CostlyTries.
WaitsWithinLimits == pc = "sleep" => Tried(journal) < StopTries /\ Costly(journal) < CostlyTries

\* After a stop, until the model answers, no run waits to try again: a new run makes one try.
OneTryAfterStop == pc = "sleep" => Stops \cap Range(Failures(journal)) = {}

\* No asking without end, also when crashes cut answers off: past CostlyTries, each request that may have cost money
\* is a new run's one try after a stop.
CostlyWithinStops == Costly(journal) <= CostlyTries + Count(Failures(journal), Stops)

\* A model takes over only when no run is on: never in the middle of one.
BetweenRuns == [][on' # on => pc \in {"stopped", "ended", "done"}]_vars

\* Nobody is told of a stop while a model that may go on with the run is free.
ToldOnlyWhenNoneIsFree == [][pc = "stopped" /\ pc' = "ended" => Free(Newest(journal) = "limit") = {}]_vars

\* The model's answer reaches the place in the end.
Answered == <>(pc = "done" /\ "answer" \in Range(platform))

\* The bot goes back to its own model in the end, unless Pots no longer asks it.
Home == <>[](on = 1 \/ hold[1] = "unchecked")

=============================================================================

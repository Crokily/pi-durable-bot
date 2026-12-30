------------------------------- MODULE Outbox -------------------------------
(***************************************************************************)
(* The outbox of src/gateway/outbox.ts: one message per send ID, also when *)
(* the process dies at any point. Sends go out in order per destination    *)
(* address. Two addresses can lead to the same chat.                       *)
(*                                                                         *)
(* The send tool in src/agent/agent.ts runs until pi-durable records its  *)
(* result. After a crash the tool runs again with the same task ID, so    *)
(* src/gateway/log.ts sees the same send ID in gw_outbox.                *)
(*                                                                         *)
(* The bot goes by what the call says: "failed", the message did not go    *)
(* out, and the bot may send it as a new one; "unclear", it may have gone  *)
(* out, and the bot looks first.                                           *)
(*                                                                         *)
(* lineOf uses the place address the adapter gives for the destination,    *)
(* or the destination itself, e.g. a person's address. Each address has    *)
(* its own line in memory. A send waits for the one before it to end,      *)
(* posted or failed. An automatic line may be skipped at its turn. See     *)
(* Outage.tla for that decision.                                           *)
(*                                                                         *)
(* Assumptions:                                                            *)
(* - With CanLook, findSent is exact, or it fails: a message the platform  *)
(*   accepted is found by its send ID. (Slack: the channel history. Email: *)
(*   the Sent folder, which proves an email went out, never that it did    *)
(*   not, so without a copy there findSent fails.) Without CanLook         *)
(*   (Telegram, Teams, WeChat, WhatsApp, a call on Google Meet), a send    *)
(*   whose outcome is not known is not posted again: the call fails and    *)
(*   says so.                                                              *)
(* - The database can fail to take the outcome of a post. While another   *)
(*   program holds it, the outbox tries four times, in the send's line.    *)
(*   Then a message that went out is "unclear". The model leaves out a     *)
(*   database that fails at a read: the call then does not say what an     *)
(*   earlier run of it posted.                                             *)
(* - In a call on Google Meet, the platform here is the channel's own list *)
(*   of words to say: a send is done before its words are said. Words that *)
(*   stay unsaid come to the bot as an event.                              *)
(* - Pots' own automatic line is posted again when its outcome is not      *)
(*   known, also on email, on iMessage on a Mac, in a comment on a Feishu  *)
(*   document and without CanLook. Outage.tla shows that repeat, this      *)
(*   model does not.                                                       *)
(* - Discord (a nonce), a Feishu chat (a uuid) and iMessage through Photon *)
(*   (a key) drop a repeat of a send ID for some time. In that time the    *)
(*   outbox posts again there, and after it does as without CanLook. This  *)
(*   model does not show the repeat.                                       *)
(* - On Feishu, only a reply in a comment on a document is with CanLook    *)
(*   (canFindSent): the bot's own reply with the same words, that no other *)
(*   send wrote. iMessage on a Mac looks for the same in the database of   *)
(*   Messages. Both fail when they find none. Feishu may show a new reply  *)
(*   late, so findSent looks for 6 seconds there.                          *)
(* - One call at a time per send ID (one tool call). A second concurrent   *)
(*   call fails on the primary key of gw_outbox and sends nothing.         *)
(* - A send ID has one address. A call again with a send ID that gw_outbox *)
(*   has, also from a script with another text and destination, sends the *)
(*   first call's text to its destination, in that address's line, unless  *)
(*   the first surely did not go out: then it is a new send.               *)
(* - The sends come in the order of the calls, also when pi-durable runs   *)
(*   the unfinished ones again after a crash: it starts the tool calls of  *)
(*   an answer in call order, and resumes unfinished tasks in that order.  *)
(* - The platform keeps its messages in the order their posts reach it.    *)
(*                                                                         *)
(* Pots' own automatic line carries the message it answers (answering),   *)
(* which the bot works out again at each call, so a call again after a    *)
(* crash may carry another. The outbox keeps the first call's with the     *)
(* record, and every post of the send carries that one. A send the channel *)
(* refuses (checkText) fails before it is recorded, and records nothing.   *)
(*                                                                         *)
(* A send whose call failed goes out of its line, and the next one there   *)
(* goes on. When the process dies before pi-durable records the failure,   *)
(* pi-durable runs the call again, and the outbox tries it again, as it    *)
(* does for a redo with the same send ID: a new post, after the ones that  *)
(* went on meanwhile.                                                      *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS
    Calls,      \* the destination address of each send, in the order of the calls
    Notices,    \* the calls that may be skipped when their turn comes
    Failures,   \* TRUE: the platform may refuse a post, or take it and lose its answer, and the database may not take the outcome
    CanLook,    \* TRUE: the channel has findSent
    MaxCrashes

\* A person and their existing DM can reach the same chat. Either address can go first,
\* but the third send waits for the first, which uses the same address.
OneAnswer == <<"person", "dm", "person">>

\* The messages an automatic line may answer; "none": none yet (in memory), or no record.
Answers == {"m1", "m2"}

SendIds == 1..Len(Calls)
Addresses == {Calls[s] : s \in SendIds}
Address(s) == Calls[s]

VARIABLES
    outbox,    \* durable: gw_outbox state per send ID, "none", "sending", "unsent" or "sent"
    posted,    \* the platform: its messages, as send IDs, in the order it took them
    done,      \* pi-durable has the tool's result, or an automatic line's call ended (also when skipped)
    pc,        \* in memory: where the running send call is
    line,      \* in memory: per address, the sends in its line, in the order they came
    crashes,
    retried,   \* history: the sends whose call failed and then ran again after a crash
    asked,     \* in memory: per send ID, the message the running call says it answers
    kept,      \* durable: gw_outbox.answering per send ID, written with the record
    given,     \* in memory: what the running send gives adapter.send
    mismatched \* history: a post answered another message than its send's record keeps

vars == <<outbox, posted, done, pc, line, crashes, retried, asked, kept, given, mismatched>>

Init ==
    /\ outbox = [s \in SendIds |-> "none"]
    /\ posted = <<>>
    /\ done = [s \in SendIds |-> "no"]
    /\ pc = [s \in SendIds |-> "new"]
    /\ line = [a \in Addresses |-> <<>>]
    /\ crashes = 0
    /\ retried = {}
    /\ asked = [s \in SendIds |-> "none"]
    /\ kept = [s \in SendIds |-> "none"]
    /\ given = [s \in SendIds |-> "none"]
    /\ mismatched = FALSE

\* How often the platform has this send ID.
Copies(s) == Len(SelectSeq(posted, LAMBDA t : t = s))

\* The send leaves its line, as the outbox's effect ends: the next one there may go on.
Leave(s) == line' = [line EXCEPT ![Address(s)] = Tail(@)]

\* The agent's send call reaches the outbox, after every earlier call, and joins the end of its address's line. It
\* says which message it answers, which may not be what a call of it before a crash said.
Call(s) ==
    /\ pc[s] = "new"
    /\ \A t \in SendIds : t < s => pc[t] # "new"
    /\ line' = [line EXCEPT ![Address(s)] = Append(@, s)]
    /\ pc' = [pc EXCEPT ![s] = "wait"]
    /\ \E m \in Answers : asked' = [asked EXCEPT ![s] = m]
    /\ UNCHANGED <<outbox, posted, done, crashes, retried, kept, given, mismatched>>

\* Its turn: every send before it in the line has ended.
Turn(s) ==
    /\ pc[s] = "wait"
    /\ Head(line[Address(s)]) = s
    /\ pc' = [pc EXCEPT ![s] = "read"]
    /\ UNCHANGED <<outbox, posted, done, line, crashes, retried, asked, kept, given, mismatched>>

\* An automatic line is no longer needed. It leaves the line at its turn, before even looking up the send ID.
Skip(s) ==
    /\ s \in Notices
    /\ pc[s] = "wait"
    /\ Head(line[Address(s)]) = s
    /\ Leave(s)
    /\ done' = [done EXCEPT ![s] = "skipped"]
    /\ pc' = [pc EXCEPT ![s] = "idle"]
    /\ asked' = [asked EXCEPT ![s] = "none"]
    /\ UNCHANGED <<outbox, posted, crashes, retried, kept, given, mismatched>>

\* log.outbox(sendId): sent -> return it; sending -> its outcome is not known; unsent or nothing -> record "sending" first. The send
\* gives the adapter what the record keeps, when it may have gone out, else what this call says.
Read(s) ==
    /\ pc[s] = "read"
    /\ pc' = [pc EXCEPT ![s] = CASE outbox[s] = "sent" -> "finish"
                                 [] outbox[s] = "sending" -> "check"
                                 [] OTHER -> "begin"]
    /\ IF outbox[s] = "sent" THEN Leave(s) ELSE UNCHANGED line
    /\ given' = [given EXCEPT ![s] = IF outbox[s] \in {"none", "unsent"} THEN asked[s] ELSE kept[s]]
    /\ UNCHANGED <<outbox, posted, done, crashes, retried, asked, kept, mismatched>>

\* log.outboxStart: the intent to send is on disk before the platform hears of it, with what the send carries (text,
\* destination, the message Pots' own line answers), so a send again is the same.
Begin(s) ==
    /\ pc[s] = "begin"
    /\ outbox' = [outbox EXCEPT ![s] = "sending"]
    /\ kept' = [kept EXCEPT ![s] = asked[s]]
    /\ pc' = [pc EXCEPT ![s] = "send"]
    /\ UNCHANGED <<posted, done, line, crashes, retried, asked, given, mismatched>>

\* adapter.checkText refuses the send before it is recorded (an email with no one to answer): the call fails, nothing is
\* recorded or posted, and the send leaves its line.
Rejected(s) ==
    /\ Failures
    /\ pc[s] = "begin"
    /\ pc' = [pc EXCEPT ![s] = "failed"]
    /\ Leave(s)
    /\ UNCHANGED <<outbox, posted, done, crashes, retried, asked, kept, given, mismatched>>

\* adapter.findSent: check, then send.
Check(s) ==
    /\ CanLook
    /\ pc[s] = "check"
    /\ pc' = [pc EXCEPT ![s] = IF Copies(s) > 0 THEN "record" ELSE "send"]
    /\ UNCHANGED <<outbox, posted, done, line, crashes, retried, asked, kept, given, mismatched>>

\* The channel cannot look: the call fails and says that the message may have been sent.
Untold(s) ==
    /\ ~CanLook
    /\ pc[s] = "check"
    /\ pc' = [pc EXCEPT ![s] = "unclear"]
    /\ Leave(s)
    /\ UNCHANGED <<outbox, posted, done, crashes, retried, asked, kept, given, mismatched>>

\* adapter.send: the platform takes the message.
PlatformSend(s) ==
    /\ pc[s] = "send"
    /\ posted' = Append(posted, s)
    /\ mismatched' = (mismatched \/ given[s] # kept[s])
    /\ pc' = [pc EXCEPT ![s] = "record"]
    /\ UNCHANGED <<outbox, done, line, crashes, retried, asked, kept, given>>

\* Nothing is posted, and the call fails: the platform refuses the post, or no request reached it. The outbox knows that
\* (NotSent or a connection that did not open), and records "unsent" when the database takes it, or it cannot tell it from
\* a lost answer, and the call says that.
Refused(s) ==
    /\ Failures
    /\ pc[s] = "send"
    /\ \E state \in {"unsent", "sending"}, said \in {"failed", "unclear"} :
        /\ state = "unsent" => said = "failed"
        /\ outbox' = [outbox EXCEPT ![s] = state]
        /\ pc' = [pc EXCEPT ![s] = said]
    /\ Leave(s)
    /\ UNCHANGED <<posted, done, crashes, retried, asked, kept, given, mismatched>>

\* findSent fails, or finds no copy where that proves nothing: the call fails, gw_outbox stays "sending".
LookFailed(s) ==
    /\ Failures
    /\ CanLook
    /\ pc[s] = "check"
    /\ pc' = [pc EXCEPT ![s] = "unclear"]
    /\ Leave(s)
    /\ UNCHANGED <<outbox, posted, done, crashes, retried, asked, kept, given, mismatched>>

\* The platform takes the message, but its answer is lost: the call fails all the same.
Lost(s) ==
    /\ Failures
    /\ pc[s] = "send"
    /\ posted' = Append(posted, s)
    /\ mismatched' = (mismatched \/ given[s] # kept[s])
    /\ pc' = [pc EXCEPT ![s] = "unclear"]
    /\ Leave(s)
    /\ UNCHANGED <<outbox, done, crashes, retried, asked, kept, given>>

\* log.outboxDone, and the send leaves its line.
Record(s) ==
    /\ pc[s] = "record"
    /\ outbox' = [outbox EXCEPT ![s] = "sent"]
    /\ pc' = [pc EXCEPT ![s] = "finish"]
    /\ Leave(s)
    /\ UNCHANGED <<posted, done, crashes, retried, asked, kept, given, mismatched>>

\* The message is on the platform, but the database does not take log.outboxDone: the call fails and says that the message
\* may have been sent.
NotRecorded(s) ==
    /\ Failures
    /\ pc[s] = "record"
    /\ pc' = [pc EXCEPT ![s] = "unclear"]
    /\ Leave(s)
    /\ UNCHANGED <<outbox, posted, done, crashes, retried, asked, kept, given, mismatched>>

\* pi-durable journals the tool's result.
Finish(s) ==
    /\ pc[s] \in {"finish", "failed", "unclear"}
    /\ done' = [done EXCEPT ![s] = IF pc[s] = "finish" THEN "sent" ELSE pc[s]]
    /\ pc' = [pc EXCEPT ![s] = "idle"]
    /\ asked' = [asked EXCEPT ![s] = "none"]
    /\ given' = [given EXCEPT ![s] = "none"]
    /\ UNCHANGED <<outbox, posted, line, crashes, retried, kept, mismatched>>

\* The process dies between any two steps: the lines are gone. On restart pi-durable runs every unfinished send call again.
CrashAndRestart ==
    /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ pc' = [s \in SendIds |-> IF done[s] # "no" THEN "idle" ELSE "new"]
    /\ line' = [a \in Addresses |-> <<>>]
    /\ retried' = retried \cup {s \in SendIds : pc[s] \in {"failed", "unclear"}}
    /\ asked' = [s \in SendIds |-> "none"]
    /\ given' = [s \in SendIds |-> "none"]
    /\ UNCHANGED <<outbox, posted, done, kept, mismatched>>

Step(s) == Call(s) \/ Turn(s) \/ Skip(s) \/ Read(s) \/ Begin(s) \/ Rejected(s) \/ Check(s) \/ Untold(s) \/ PlatformSend(s) \/ Refused(s) \/ LookFailed(s) \/ Lost(s) \/ Record(s) \/ NotRecorded(s) \/ Finish(s)

Next == (\E s \in SendIds : Step(s)) \/ CrashAndRestart

Spec == Init /\ [][Next]_vars /\ \A s \in SendIds : WF_vars(Step(s))

TypeOK ==
    /\ outbox \in [SendIds -> {"none", "sending", "unsent", "sent"}]
    /\ posted \in Seq(SendIds)
    /\ done \in [SendIds -> {"no", "sent", "failed", "unclear", "skipped"}]
    /\ \A s \in SendIds \ Notices : done[s] # "skipped"
    /\ pc \in [SendIds -> {"new", "wait", "read", "begin", "check", "send", "record", "finish", "failed", "unclear", "idle"}]
    /\ line \in [Addresses -> Seq(SendIds)]
    /\ crashes \in 0..MaxCrashes
    /\ retried \subseteq SendIds
    /\ asked \in [SendIds -> Answers \cup {"none"}]
    /\ kept \in [SendIds -> Answers \cup {"none"}]
    /\ given \in [SendIds -> Answers \cup {"none"}]
    /\ mismatched \in BOOLEAN

\* Never the same message twice.
NoDuplicateSend == \A s \in SendIds : Copies(s) <= 1

\* Nothing is posted that is not recorded first: a send refused before its record posts nothing.
RecordedFirst == \A s \in SendIds : Copies(s) > 0 => outbox[s] # "none"

\* A send recorded as not gone out is not on the platform.
UnsentIsNotPosted == \A s \in SendIds : outbox[s] = "unsent" => Copies(s) = 0

\* Every post of a send answers what its record keeps, also when a call again after a crash said another message.
SameAnswer == ~mismatched

\* A send that finished well went out and is recorded.
DoneMeansSent == \A s \in SendIds : done[s] = "sent" => outbox[s] = "sent" /\ Copies(s) = 1

\* A call that fails without saying that the message may have gone out: it did not, and never will. The bot may send it as a new one.
FailedMeansNotSent == \A s \in SendIds : done[s] = "failed" => Copies(s) = 0

\* Posts to the same address are in send order. A failed send tried again may land later.
InOrder ==
    \A i, j \in 1..Len(posted) :
        i < j /\ Address(posted[i]) = Address(posted[j]) => posted[i] < posted[j] \/ posted[j] \in retried

\* Only the first send in each address's line can be in progress.
OneAtATime ==
    \A s \in SendIds :
        pc[s] \in {"read", "begin", "check", "send", "record"} => line[Address(s)] # <<>> /\ Head(line[Address(s)]) = s

\* Every send goes out in the end, however often the process dies.
EverySendGoesOut == <>(\A s \in SendIds : done[s] = "sent")

\* Every call ends in the end, sent, skipped or failed: a skipped or failed send does not hold up the ones after it.
EveryCallEnds == <>(\A s \in SendIds : done[s] # "no")

=============================================================================

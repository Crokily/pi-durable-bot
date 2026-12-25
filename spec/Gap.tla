-------------------------------- MODULE Gap --------------------------------
(***************************************************************************)
(* What came while a channel was disconnected, src/gateway/connections.ts  *)
(* and src/gateway/channels.ts: the record on disk says where to read from *)
(* again, so that no message is lost, also when the connection is lost     *)
(* again or the process dies at any point while Pots reads.                *)
(*                                                                         *)
(* One channel. Message m is the m-th on the platform, and the time is the *)
(* number of messages so far. A message that comes over the connection is  *)
(* taken to come at its own time: the code goes back one minute more       *)
(* (MARGIN_MS), which covers the time a message is on its way.             *)
(*                                                                         *)
(* A connection can be dead for some time before anyone knows (GoSilent).  *)
(* So the gap starts at the last message that came over the connection,    *)
(* not at the loss. What Pots reads or sends itself is in the inbox too,   *)
(* but it did not come over the connection and does not count: the row     *)
(* says which it is (gw_inbox.heard, from src/gateway/gateway.ts).         *)
(*                                                                         *)
(* A read asks for the list of places once, at its start, and may leave    *)
(* out a place whose newest message in that list is old (Discord). So a    *)
(* place counts as read up to the start of the read, not to its own turn.  *)
(*                                                                         *)
(* Reading a message again is harmless: the inbox takes each event once    *)
(* (Inbox.tla).                                                            *)
(*                                                                         *)
(* Not modelled: how long Pots waits before it tries again, what the bot   *)
(* is told, a list of places that does not load (the record stays as it    *)
(* is), and a platform that itself sends again what the connection missed  *)
(* and says so after it did (Discord). There the gap is dropped unless an  *)
(* earlier one was still open.                                             *)
(* What a channel cannot read later is lost when it comes in a gap: a      *)
(* comment on a Feishu document, a click on a card there.                  *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    Places,
    MaxMessages,
    MaxLosses,
    MaxCrashes,
    MaxFails     \* how often a place cannot be read

VARIABLES
    sent,        \* the platform's history: the place of each message
    path,        \* the connection: "none", "open", or "silent" (dead, and nobody knows)
    flight,      \* messages on their way over the connection
    \* Durable: the bot's SQLite file
    got,         \* messages in gw_inbox
    row,         \* the time of the newest gw_inbox row that came over the connection (0: none)
    rec,         \* gw_connections: [upAt, since, starts]
    \* In memory: lost in a crash
    phase,       \* "dead" (no process), "down" or "up"
    heard,       \* while it is up: the last time something came over the connection
    round,       \* the read of the gap: [on, begun, todo, unread, at (the place it reads now), stale]
    losses, crashes, fails

vars == <<sent, path, flight, got, row, rec, phase, heard, round, losses, crashes, fails>>

Now == Len(sent)
Never == MaxMessages + 1  \* a start after every message: nothing to read
Min(a, b) == IF a < b THEN a ELSE b
Max(a, b) == IF a > b THEN a ELSE b

NoStarts == [p \in Places |-> Never]
NoRound == [on |-> FALSE, begun |-> 0, todo |-> {}, unread |-> NoStarts, at |-> {}, stale |-> FALSE]

\* Where to read a place from: its own start, or else the start of the gap.
StartOf(r, p) == IF r.starts[p] # Never THEN r.starts[p] ELSE r.since

\* begin: what a new process takes as the last time something came over the connection.
HeardOnDisk == Max(rec.upAt, row)

HasGap == rec.since # Never \/ rec.starts # NoStarts

\* lost: a gap that is still open keeps its earlier start.
Lost(r, at) == [r EXCEPT !.since = Min(@, at)]

Init ==
    /\ sent = <<>>
    /\ path = "open"
    /\ flight = {}
    /\ got = {}
    /\ row = 0
    /\ rec = [upAt |-> 0, since |-> Never, starts |-> NoStarts]
    /\ phase = "up"
    /\ heard = 0
    /\ round = NoRound
    /\ losses = 0
    /\ crashes = 0
    /\ fails = 0

Send(p) ==
    /\ Now < MaxMessages
    /\ sent' = Append(sent, p)
    /\ flight' = IF path = "open" THEN flight \cup {Now + 1} ELSE flight
    /\ UNCHANGED <<path, got, row, rec, phase, heard, round, losses, crashes, fails>>

\* sink.receive from the connection, in the order the messages were sent.
Receive ==
    /\ flight # {}
    /\ LET m == CHOOSE n \in flight : \A k \in flight : n <= k IN
        /\ flight' = flight \ {m}
        /\ got' = got \cup {m}
        /\ row' = m
        /\ heard' = m
    /\ UNCHANGED <<sent, path, rec, phase, round, losses, crashes, fails>>

GoSilent ==
    /\ path = "open"
    /\ losses < MaxLosses
    /\ path' = "silent"
    /\ flight' = {}
    /\ UNCHANGED <<sent, got, row, rec, phase, heard, round, losses, crashes, fails>>

\* The channel reports that the connection dropped or that it gave up. A read that is under way goes on.
Drop ==
    /\ phase = "up"
    /\ path = "silent" \/ losses < MaxLosses
    /\ path' = "none"
    /\ flight' = {}
    /\ phase' = "down"
    /\ rec' = Lost(rec, heard)
    /\ heard' = 0
    /\ round' = [round EXCEPT !.stale = @ \/ round.on]
    /\ losses' = losses + 1
    /\ UNCHANGED <<sent, got, row, crashes, fails>>

\* The SDK is back, or the gateway started the channel again; a new start ends the read that is under way.
Connect ==
    /\ phase = "down"
    /\ path' = "open"
    /\ phase' = "up"
    /\ heard' = Now
    /\ rec' = [rec EXCEPT !.upAt = Now]
    /\ round' \in {round, NoRound}
    /\ UNCHANGED <<sent, flight, got, row, losses, crashes, fails>>

\* At a new connection, and again after a read that could not read all, as long as the channel is connected.
StartRead ==
    /\ phase = "up"
    /\ ~round.on
    /\ HasGap
    /\ round' = [NoRound EXCEPT !.on = TRUE, !.begun = Now, !.todo = Places]
    /\ UNCHANGED <<sent, path, flight, got, row, rec, phase, heard, losses, crashes, fails>>

\* MissedMessages.read: the messages of a place are in the inbox before the record says so. A place with no start has
\* nothing to read and is passed over.
Read(p) ==
    /\ round.on
    /\ round.at = {}
    /\ p \in round.todo
    /\ got' = got \cup {m \in 1..round.begun : sent[m] = p /\ m > StartOf(rec, p)}
    /\ round' = [round EXCEPT !.todo = @ \ {p}, !.at = IF StartOf(rec, p) = Never THEN {} ELSE {p}]
    /\ UNCHANGED <<sent, path, flight, row, rec, phase, heard, losses, crashes, fails>>

\* placeRead
PlaceRead ==
    /\ round.at # {}
    /\ rec' = [rec EXCEPT !.starts = [p \in Places |-> IF p \notin round.at THEN @[p] ELSE IF rec.since = Never THEN Never ELSE round.begun]]
    /\ round' = [round EXCEPT !.at = {}]
    /\ UNCHANGED <<sent, path, flight, got, row, phase, heard, losses, crashes, fails>>

ReadFails(p) ==
    /\ round.on
    /\ round.at = {}
    /\ p \in round.todo
    /\ fails < MaxFails
    /\ fails' = fails + 1
    /\ round' = [round EXCEPT !.todo = @ \ {p}, !.unread[p] = StartOf(rec, p)]
    /\ UNCHANGED <<sent, path, flight, got, row, rec, phase, heard, losses, crashes>>

\* allListed: only the places that could not be read keep a start, and Pots reads those again. A read that a loss overtook
\* says nothing of the new gap.
EndRead ==
    /\ round.on
    /\ round.todo = {}
    /\ round.at = {}
    /\ round' = NoRound
    /\ rec' = IF round.stale THEN rec ELSE [rec EXCEPT !.since = Never, !.starts = round.unread]
    /\ UNCHANGED <<sent, path, flight, got, row, phase, heard, losses, crashes, fails>>

Crash ==
    /\ phase # "dead"
    /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ phase' = "dead"
    /\ path' = "none"
    /\ flight' = {}
    /\ heard' = 0
    /\ round' = NoRound
    /\ UNCHANGED <<sent, got, row, rec, losses, fails>>

\* begin
Start ==
    /\ phase = "dead"
    /\ phase' = "down"
    /\ rec' = Lost(rec, HeardOnDisk)
    /\ UNCHANGED <<sent, path, flight, got, row, heard, round, losses, crashes, fails>>

Reading == StartRead \/ (\E p \in Places : Read(p)) \/ PlaceRead \/ EndRead

Next ==
    \/ \E p \in Places : Send(p) \/ ReadFails(p)
    \/ Receive \/ GoSilent \/ Drop \/ Connect \/ Reading \/ Crash \/ Start

\* A silent connection is noticed in the end, by the SDK's checks or the channel's.
Fairness ==
    /\ WF_vars(Receive)
    /\ WF_vars(path = "silent" /\ Drop)
    /\ WF_vars(Connect)
    /\ WF_vars(Reading)
    /\ WF_vars(Start)

Spec == Init /\ [][Next]_vars /\ Fairness

TypeOK ==
    /\ path \in {"none", "open", "silent"}
    /\ phase \in {"dead", "down", "up"}
    /\ got \subseteq 1..Now
    /\ flight \subseteq 1..Now
    /\ rec.since \in 0..Never
    /\ rec.starts \in [Places -> 0..Never]

\* If the process died now, the next one would read every message that is not in the inbox yet.
KeptOnDisk == \A m \in 1..Now : m \notin got => StartOf(Lost(rec, HeardOnDisk), sent[m]) < m

\* While the process runs, a message that is not in the inbox is on its way, in the gap, or after the last one heard.
KeptInMemory ==
    phase = "up" => \A m \in 1..Now : m \notin got => m \in flight \/ StartOf(Lost(rec, heard), sent[m]) < m

\* Every message reaches the inbox.
NothingLost == \A m \in 1..MaxMessages : (m <= Now) ~> (m <= Now /\ m \in got)

=============================================================================

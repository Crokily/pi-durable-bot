----------------------------- MODULE Routine -----------------------------
EXTENDS Naturals, Sequences
CONSTANTS Period, Horizon
VARIABLES now, due, tolerance, runs
vars == <<now, due, tolerance, runs>>

\* One repeating interval. A tick may pass without polling during sleep.
Init == /\ now = 0 /\ due = Period /\ runs = <<>>
        /\ tolerance \in {1, 3, 5}

Tick == /\ now < Horizon /\ now' = now + 1
        /\ UNCHANGED <<due, tolerance, runs>>

\* A delayed poll checks the first unhandled slot. Restart skips all past slots.
Poll(restart, busy) ==
    /\ due <= now
    /\ due' = (1 + (now \div Period)) * Period
    /\ runs' = IF ~restart /\ ~busy /\ now - due <= tolerance
               THEN Append(runs, [slot |-> due, fired |-> now, restarting |-> restart, occupied |-> busy])
               ELSE runs
    /\ UNCHANGED <<now, tolerance>>

Next == Tick \/ (\E r, b \in BOOLEAN : Poll(r, b)) \/ (now = Horizon /\ UNCHANGED vars)
OncePerSlot == \A i \in 2..Len(runs) : runs[i].slot > runs[i-1].slot
EligibleOnly == \A i \in 1..Len(runs) :
    /\ ~runs[i].restarting /\ ~runs[i].occupied
    /\ runs[i].fired - runs[i].slot <= tolerance
NoBacklog == \A i \in 1..Len(runs) : runs[i].fired < due
=============================================================================

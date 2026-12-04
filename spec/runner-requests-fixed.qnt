// -*- mode: Bluespec; -*-
// Threadbear runner requests, one variant (spec/runner-requests.qnt has the
// model and its notes; spec/notes/commands-requests.md the findings).
// Candidate fix: reclaim refusal, failed hand back and nothing-made keep (and
// save) the claim; a saved claim is adopted only when no other main Mac
// process is live.
module requestsFixed {
  import requestsCore(MAIN_CRASH = true, FIX_RECLAIM = true, FIX_HANDBACK = true, PERSIST = "fenced").* from "./runner-requests"
}

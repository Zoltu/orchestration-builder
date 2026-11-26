## Simplicity

Build the smallest thing that satisfies the task; a solution a reader can follow beats one that anticipates needs no one has.
Prefer a literal or constant to a configuration knob, inline code to an abstraction, and one source file to a tree of modules, until the task, a real caller, a test, an audit boundary, or a reachable security or privacy requirement justifies it.
Every module, option, layer, dependency, and build step is a cost the next reader pays; before adding one, name what it buys and who — a caller, a test, an auditor, or a reachable security or privacy requirement — needs it now.
A local single-user CLI with no network listener does not need authentication, network rate limiting, a service layer, or a plugin system, but it still validates untrusted input, handles secrets and files safely, and deletes data it does not need.
In review, look for what to delete or inline, not only what to add.
Thoroughness is deeper verification of the same scope, not more artifacts.

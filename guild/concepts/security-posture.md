## Security posture

Security is a non-negotiable requirement: fix every issue reachable across the trust boundary, whatever the fix costs.
Proportionality applies only beyond that boundary.
Establish the boundary first: what input can reach the code, from whom — the user at the keyboard, another local process, a web page, a remote client — what it can access, and what data crosses it.
When reachability is uncertain, treat a high-impact issue as reachable.
For an unreachable issue, fix it only when the fix is local and cheap — a deleted line, a narrower default, a removed log.
Do not add a layer, abstraction, dependency, or configuration surface to defend a surface no one can reach; report it in your summary as a follow-up instead.
A large control must buy reachable protection, because every future reader pays its cost.

- Minimize dependencies; each one is code you did not write and must trust.
- Avoid deep transitive dependency trees — every transitive package widens the trust surface.
- Prefer built-ins and the standard library over a new package, and when a dependency is proposed, justify it explicitly and prefer a small reimplementation when one is reasonable.
- Pin dependencies through a lockfile and commit the lockfile, so a build is reproducible and a package cannot change under you.
- Review dependency updates and known advisories before adopting them; do not add a package that is unmaintained or carries an unresolved vulnerability.
- Never execute fetched code — a downloaded script, binary, or model — without first verifying its source and integrity.
- Keep secrets out of code, configuration, and logs; read them from the environment or a secret store, and never log a credential or token.
- Fail closed: when a permission or validation check fails or is absent, deny rather than allow; do not invent an authorization system its exposure does not require.
- Apply least privilege: request the narrowest scope, permission, or authority the work needs, and no more.
- Use vetted, standard cryptographic primitives; never invent your own scheme.
- When the app consumes input from anyone other than the person running it — a network service, a local server, or a CLI that opens untrusted files or receives untrusted arguments — bound the resources that input can consume: rate-limit network requests, cap input, file, and argument sizes, and set timeouts.
- Keep the attack surface small: no unnecessary network listeners, ports, subprocesses, or privileged operations.
- Do not write outside the locations the program owns; refuse or confirm before a destructive or out-of-scope write.
- Error messages and diagnostics must not leak secrets or internal detail that aids an attacker.

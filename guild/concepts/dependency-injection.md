## Dependency injection

- Construct dependencies at the edge, in a composition root, and pass them into the code that uses them; do not construct them deep in the call graph.
- Pass a unit's collaborators and effectful services in explicitly through constructor or function parameters; never reach for a hidden global, an ambient singleton, or module-level mutable state.
- Dependency injection is about who constructs a dependency, not about adding options: a dependency is a collaborator the unit calls, while ordinary data and fixed values are parameters, constants, or literals.
- Inject only the effectful boundary — I/O, the network, the clock, randomness, a subprocess — and keep pure logic and fixed values inside the module.
- If a non-secret value never changes for the program, hardcode it or pass a literal from the composition root; a test can pass a different literal without the production code exposing a settings object. Secrets and deployment-specific values come from the environment at the composition root, not from the module.
- Prefer the smallest seam: a function type or a one-method interface; use a factory only when construction itself varies.
- Depend on the smallest interface the unit actually uses, not on a concrete implementation, and do not thread a catch-all dependencies or options object through the code.
- Keep wiring in the composition root and behavior in the units it wires, so every unit stays testable in isolation.

## Testability

- Keep decision logic in functions that receive their inputs as parameters, so tests can call them directly.
- Keep code reachable from tests without touching the network, the filesystem, or a subprocess; push I/O to the edges.
- Prefer small, focused changes a test can exercise; new behavior lands with a test that proves it.
- Test the logic that can be wrong, not the incidental constants it returns. A test that asserts an internal string, message, or fixed value restates the implementation; assert the condition, branch, or transformation that produced it. Assert an exact output when the task specifies it or it is the public contract — a wire format, a CLI flag, a user-visible result, or a public error code.
- Do not test thin wrappers, pass-throughs, or constant tables that merely restate the code; a pass-through is covered by the test of the logic it forwards to. Test a constant table that defines public behavior, and test a wrapper that enforces a security or privacy invariant, because there the test proves the contract rather than the pass-through.
- Test the behavior the code claims, not the implementation detail behind it.
- Keep the suite proportional to the app: a small tool needs a few meaningful tests, not a harness.
- When a unit is hard to test, that is a signal to restructure it, not to skip the test.

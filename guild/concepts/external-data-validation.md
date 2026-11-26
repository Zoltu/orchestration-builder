## External data validation

- Treat every value that crosses a trust boundary — user input, files, environment, arguments, network responses, parsed JSON — as untrusted until validated; the security posture defines that boundary.
- Validate or parse external data at the boundary before use; never assume its structure.
- Apply this in proportion to exposure: a value only the local user supplies to their own process is still parsed and rejected when malformed, but it does not justify defending against a hostile supplier or adding a validation framework.
- Reject malformed input at the boundary rather than compensating for it deeper in the code.
- Never interpolate untrusted input into a shell command, a SQL query, a template, HTML, or a file path; use argument arrays, parameter binding, and escaping instead.
- Do not trust a value to be present, correctly typed, or in range merely because a schema or an API documents it.

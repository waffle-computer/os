# Waffle OS

Follow the [ownership map](docs/architecture/owners.md). Keep the session independent of DOM elements, terminal rendering and launcher policy. Use Waffle for filesystem and process semantics.

Write runtime code in strict TypeScript. Limit nesting to three levels, use guard clauses, avoid nested ternaries and omit `else` after an early return. Name finite string domains and numeric protocol values once.

## Verification map

Run `bun install --frozen-lockfile`, then `bun run build`, `bun run format:check`, `bun run lint`, `bun run typecheck`, `bun run check`, `bun run test` and `bun run e2e`. Browser tests use the built site. Assert observable results and keep timing measurements out of correctness tests.

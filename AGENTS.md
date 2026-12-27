# Waffle OS

Follow the [ownership map](docs/architecture/owners.md). Keep the session independent of DOM elements and terminal rendering. Use Waffle for filesystem and process semantics.

Write runtime code in strict TypeScript. Limit nesting to three levels, use guard clauses, avoid nested ternaries and omit `else` after an early return. Name finite string domains and numeric protocol values once.

## Solid desktop and shell

Read the [Solid 2 primer](.agents/skills/solid-2.0/SKILL.md) before writing or reviewing Solid code. Keep Solid in the UI, outside the session and window manager engine. Check unfamiliar names in the [API cheatsheet](.agents/skills/solid-2.0-cheatsheet/SKILL.md). The [local skills](.agents/skills/README.md) cover 2.0.6 and add guidance on server functions. Follow the installed 2.0.5 APIs when they differ.

1. Run `bun run lint` and `bun run desktop:smoke`. Use the [verification loops](.agents/skills/agent-loops/SKILL.md) to trace one interaction at a time. Capture diagnostics only in development.
2. Look up each reported code in [reactivity diagnostics](.agents/skills/reactivity-diagnostics/SKILL.md). Fix the cause and repeat the interaction until the code disappears. Never suppress a diagnostic.
3. Run `bun run desktop:build` followed by `bun run desktop:e2e` to check the built desktop.

## Verification map

Run `bun install --frozen-lockfile`, then `bun run build`, `bun run format:check`, `bun run lint`, `bun run typecheck`, `bun run check`, `bun run test` and `bun run e2e`. Browser tests use the built site. Assert observable results and keep timing measurements out of correctness tests.

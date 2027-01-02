# Waffle OS

Follow the [ownership map](docs/architecture/owners.md). Keep the session independent of DOM elements and terminal rendering. Use Waffle for filesystem and process semantics.

Write runtime code in strict TypeScript. Limit nesting to three levels, use guard clauses, avoid nested ternaries and omit `else` after an early return. Name finite string domains and numeric protocol values once.

## Solid desktop and shell

Read the [Solid 2 primer](.agents/skills/solid-2.0/SKILL.md) before writing or reviewing Solid code. Keep Solid in the UI, outside the session and window manager engine. Check unfamiliar names in the [API cheatsheet](.agents/skills/solid-2.0-cheatsheet/SKILL.md). The [local skills](.agents/skills/README.md) cover 2.0.6 and add guidance on server functions. Follow the installed 2.0.5 APIs when they differ.

1. Run `bun run lint` and `bun run desktop:smoke`. Use the [verification loops](.agents/skills/agent-loops/SKILL.md) to trace one interaction at a time. Capture diagnostics only in development.
2. Look up each reported code in [reactivity diagnostics](.agents/skills/reactivity-diagnostics/SKILL.md). Fix the cause and repeat the interaction until the code disappears. Never suppress a diagnostic.
3. Run `bun run desktop:build` followed by `bun run desktop:e2e` to check the built desktop.

## Component and hook files

- Give each component its own file. A list can share a file with its row, tab or option. A private helper component of at most 15 lines can stay with its parent.
- Give each hook its own file, separate from components and other hooks.
- Move other top-level functions to a nearby `utils.ts` or `utils/`. Local functions, props types and small constants can stay.
- A feature might have `components/`, `hooks/`, `utils.ts`, `consts.ts`, `types.ts`, `tests/` and an entry file with any name. Use only what the feature needs.
- Apply these rules to new code. When you substantially change a file listed in the baseline, split it in the same PR and shrink the baseline. A one-line fix can stand alone. Preserve behavior, public exports and performance.

## Verification map

Run `bun install --frozen-lockfile`, then `bun run build`, `bun run format:check`, `bun run lint`, `bun run typecheck`, `bun run check`, `bun run test` and `bun run e2e`. Run `cargo test --locked` in `crates/waffle-wgpu`. Browser tests use the built site. Assert observable results and keep timing measurements out of correctness tests.

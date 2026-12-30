/** The environment for an inner `bun test`. With one of these set, Bun names only failed tests. */
export const FULL_OUTPUT = {
  ...process.env,
  AGENT: undefined,
  CLAUDECODE: undefined,
  REPL_ID: undefined,
}

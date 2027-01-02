export const ShellMode = {
  Console: 'console',
  Desktop: 'desktop',
} as const

export type ShellModeValue = (typeof ShellMode)[keyof typeof ShellMode]

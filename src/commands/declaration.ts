import type { Kind, Outcome, Result } from './contract'

interface Metadata {
  readonly id: string
  readonly title: string
  readonly kind: Kind
  readonly aliases?: readonly string[]
  readonly usage: string
  details?(): string
  readonly aliasUsage?: Readonly<Record<string, string>>
}

type Failure = Extract<Result, { ok: false }>
export type Arguments<Input> = { readonly ok: true; readonly input: Input } | Failure

/** Trusted controls already hold typed arguments. Load the CLI grammar only for text callers. */
export interface Command<Input> extends Metadata {
  parse(words: readonly string[], name: string): Arguments<Input> | Promise<Arguments<Input>>
}

export type Parsed = { readonly ok: true; run(): Outcome } | Failure

/** A text adapter can invoke only the command and arguments it just parsed. */
export interface Declaration extends Metadata {
  parse(words: readonly string[], name: string): Parsed | Promise<Parsed>
}

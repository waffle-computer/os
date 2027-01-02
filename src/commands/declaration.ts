import type { Kind, Outcome, Result } from './contract'

interface Metadata {
  readonly id: string
  readonly title: string
  readonly kind: Kind
  readonly aliases?: readonly string[]
}

type Failure = Extract<Result, { ok: false }>
export type Arguments<Input> = { readonly ok: true; readonly input: Input } | Failure

export interface Grammar<Output> {
  readonly usage: string
  readonly details?: string
  readonly aliasUsage?: Readonly<Record<string, string>>
  parse(words: readonly string[], name: string): Output
}

/** Trusted controls pass typed arguments. Only a text caller loads the grammar and help. */
export interface Command<Input> extends Metadata {
  choices?(): readonly { title: string; input: Input; image?: string }[]
  grammar(): Grammar<Arguments<Input>> | Promise<Grammar<Arguments<Input>>>
}

export type Parsed = { readonly ok: true; run(): Outcome } | Failure

/** A text adapter can invoke only the command and arguments it just parsed. */
export interface Declaration extends Metadata {
  grammar(): Promise<Grammar<Parsed>>
}

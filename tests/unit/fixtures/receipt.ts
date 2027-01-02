import type { PreparedReceipt } from '@waffle-os/runtime/programs'

/** Synthetic programs in the disk tests have identical source and output bytes. */
export function receipt(
  output: PreparedReceipt['output'],
  fork: PreparedReceipt['fork'] = null,
): PreparedReceipt {
  return { revision: 8, output, source: output, profile: 'ordinary', fork, functions: [] }
}

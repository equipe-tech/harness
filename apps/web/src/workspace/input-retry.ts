import type { InputId } from '@harness/contracts/ids'
import { Schema } from 'effect'

export const inputRetry = <I extends { readonly inputId: InputId }>(schema: Schema.Schema<I>) => {
  const same = Schema.toEquivalence(schema)

  return (submitted: I | null, request: I): I =>
    submitted !== null && same(submitted, { ...request, inputId: submitted.inputId })
      ? submitted
      : request
}

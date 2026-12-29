import type { InputId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'

type Tagged<Tag extends ThreadEvent['_tag']> = Extract<ThreadEvent, { _tag: Tag }>

type QueuedInput = { readonly event: Tagged<'InputQueued'>; readonly sentDuringRun: boolean }

export type QueuedInputs = {
  readonly inputs: ReadonlyMap<InputId, QueuedInput>
  readonly runOpen: boolean
}

export const noQueuedInputs: QueuedInputs = { inputs: new Map(), runOpen: false }

export const trackQueuedInputs = (saved: QueuedInputs) => {
  const inputs = new Map(saved.inputs)
  let { runOpen } = saved

  return {
    queue: (event: Tagged<'InputQueued'>) => {
      inputs.set(event.inputId, { event, sentDuringRun: runOpen })
    },
    accept: ({ inputId }: Tagged<'InputAccepted'>) => {
      const input = inputs.get(inputId)?.event

      inputs.delete(inputId)

      runOpen = true

      return input
    },
    withdraw: ({ inputId }: Tagged<'InputWithdrawn'>) => {
      inputs.delete(inputId)
    },
    closeRun: () => {
      runOpen = false
    },
    current: (): QueuedInputs => ({ inputs: new Map(inputs), runOpen }),
  }
}

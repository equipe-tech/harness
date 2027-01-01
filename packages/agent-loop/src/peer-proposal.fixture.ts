import { ObjectiveId } from '@harness/contracts/board'
import type { BoardExpansion } from '@harness/contracts/board'
import { InputId, ThreadId } from '@harness/contracts/ids'

export const expansion = {
  objective: ObjectiveId.make('imports'),
  command: {
    revision: 4,
    peers: [{ title: 'Review', task: 'Check the patch', checkout: 'current' }],
  },
  placements: [
    {
      target: ThreadId.make('reviewer'),
      title: 'Review',
      create: {
        project: '/project',
        group: 'group',
        inputId: InputId.make('invitation:reviewer'),
        text: 'Check the patch',
        checkout: { _tag: 'Current' },
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
      },
    },
  ],
} satisfies BoardExpansion

export const peerQuestion = {
  question: 'Start a reviewer?',
  field: 'SingleChoice',
  options: [{ label: 'Start these peers' }, { label: 'Do not start them' }],
  preview: 'Review: Check the patch',
} as const

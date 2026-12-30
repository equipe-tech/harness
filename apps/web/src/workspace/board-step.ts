import type { BoardWorker } from '@harness/contracts/thread-board'

type Step = NonNullable<BoardWorker['step']>

const stepNames: Partial<Record<Step['kind'], string>> = {
  Command: 'Run',
  CommandSession: 'Run',
  Read: 'Read',
  Edit: 'Edit',
  Search: 'Search',
  Files: 'Search',
  Recall: 'Recall',
}

export const stepName = ({ kind, intent }: Step) => intent ?? stepNames[kind] ?? 'Work'

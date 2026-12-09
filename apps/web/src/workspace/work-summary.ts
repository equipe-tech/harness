import type { TimelineEntry, WorkStep } from '@harness/contracts/workspace-rpc'

type Work = Extract<TimelineEntry, { _tag: 'Work' }>

type Tool = Extract<WorkStep, { _tag: 'Tool' }>

type Retry = Extract<WorkStep, { _tag: 'Retry' }>

type Counted = Exclude<Tool['kind'], 'CommandSession'> | Exclude<WorkStep['_tag'], 'Tool'>

const elapsedText = (milliseconds: number) => {
  const total = Math.max(0, Math.floor(milliseconds / 1000))
  const seconds = total % 60
  const minutes = Math.floor(total / 60) % 60
  const hours = Math.floor(total / 3600)

  if (hours > 0) {
    return `${hours}h ${minutes}m`
  }

  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`
}

const counted = (one: string, many: (count: number) => string) => (count: number) =>
  count === 1 ? one : many(count)

const phrases: Record<Counted, (count: number) => string> = {
  Thought: counted('thought', (count) => `thought ${count} times`),
  Search: counted('searched once', (count) => `searched ${count} times`),
  Files: counted('listed files', (count) => `listed files ${count} times`),
  Read: counted('read 1 file', (count) => `read ${count} files`),
  Command: counted('ran 1 command', (count) => `ran ${count} commands`),
  Edit: counted('made 1 edit', (count) => `made ${count} edits`),
  Script: counted('ran 1 script', (count) => `ran ${count} scripts`),
  Recall: counted('recalled once', (count) => `recalled ${count} times`),
  Question: counted('asked 1 question', (count) => `asked ${count} questions`),
  Task: counted('delegated 1 task', (count) => `delegated ${count} tasks`),
  WorkerQuestion: counted('got 1 worker question', (count) => `got ${count} worker questions`),
  WorkerMessage: counted('sent 1 worker message', (count) => `sent ${count} worker messages`),
  Other: counted('made 1 other tool call', (count) => `made ${count} other tool calls`),
  Retry: counted('retried once', (count) => `retried ${count} times`),
  Compaction: counted('compacted the history', (count) => `compacted the history ${count} times`),
  Instructions: counted('loaded instructions', (count) => `loaded instructions ${count} times`),
}

const countedAs = (step: WorkStep): Counted => {
  if (step._tag !== 'Tool') {
    return step._tag
  }

  return step.kind === 'CommandSession' ? 'Other' : step.kind
}

const workerCalls = new Set<Counted | Tool['kind']>(['Task', 'WorkerMessage'])

const toolStatus = ({ status }: Tool, active: boolean) =>
  status === 'Running' && !active ? 'Interrupted' : status

const stopWords: Record<Tool['status'], string | undefined> = {
  Running: undefined,
  Waiting: undefined,
  Completed: undefined,
  Failed: 'failed',
  Cancelled: 'cancelled',
  Interrupted: 'interrupted',
}

const workSummary = (steps: ReadonlyArray<WorkStep>, active: boolean) => {
  const done = new Map<string, number>()
  const stopped = new Map<string, number>()

  for (const step of steps) {
    const status = step._tag === 'Tool' ? toolStatus(step, active) : undefined
    const word = status && stopWords[status]
    const counts = word === undefined ? done : stopped
    const key = word ?? countedAs(step)

    if (status !== 'Running' || workerCalls.has(countedAs(step))) {
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }

  return [
    ...Object.entries(phrases).flatMap(([key, phrase]) => {
      const count = done.get(key)

      return count === undefined ? [] : [phrase(count)]
    }),
    ...Object.values(stopWords).flatMap((word) => {
      const count = word === undefined ? undefined : stopped.get(word)

      return count === undefined ? [] : [`${count} ${word}`]
    }),
  ].join(' · ')
}

export const workTitle = ({ open, startedAt, finishedAt, steps }: Work, active: boolean) => {
  const summary = workSummary(steps, active)

  if (open && active) {
    return summary === '' ? 'Working' : summary.charAt(0).toUpperCase() + summary.slice(1)
  }

  const worked =
    startedAt === null || finishedAt === null
      ? 'Worked'
      : `Worked for ${elapsedText(finishedAt - startedAt)}`

  return summary === '' ? worked : `${worked} · ${summary}`
}

const verbs: Record<Tool['kind'], readonly [running: string, done: string, bare: string]> = {
  Command: ['Running', 'Ran', 'a command'],
  CommandSession: ['Checking', 'Checked', 'a command session'],
  Read: ['Reading', 'Read', 'a file'],
  Edit: ['Editing', 'Edited', 'files'],
  Search: ['Searching', 'Searched', ''],
  Files: ['Listing files', 'Listed files', ''],
  Recall: ['Recalling', 'Recalled', ''],
  Script: ['Running', 'Ran', 'a script'],
  Question: ['Asking', 'Asked', 'a question'],
  Task: ['Delegated', 'Delegated', 'a task'],
  WorkerMessage: ['Told a worker', 'Told a worker', ''],
  Other: ['Calling', 'Called', ''],
}

const notes: Record<Tool['status'], string | undefined> = {
  Running: undefined,
  Waiting: 'waiting for you',
  Completed: undefined,
  Failed: 'failed',
  Cancelled: 'cancelled',
  Interrupted: 'interrupted',
}

const note = ({ kind }: Tool, status: Tool['status'], worker: boolean) => {
  if (status === 'Running' && workerCalls.has(kind)) {
    return 'running'
  }

  return status === 'Waiting' && worker ? 'waiting for the coordinator' : notes[status]
}

export const toolLabel = (step: Tool, active: boolean, worker = false) => {
  const { kind, name, target } = step
  const [running, done, bare] = verbs[kind]
  const status = toolStatus(step, active)
  const verb = status === 'Running' ? running : done

  return {
    verb: target === '' && bare !== '' ? `${verb} ${bare}` : verb,
    target: kind === 'Other' ? name : target,
    status,
    note: note(step, status, worker),
  }
}

const retryReasons: Record<Retry['reason'], string> = {
  TransportFailed: 'the connection failed',
  ProviderFailed: 'the provider failed',
  RateLimited: 'the provider rate limit was reached',
  StreamFailed: 'the response stream failed',
  MissingResponseEnd: 'the response ended early',
  InactivityTimeout: 'the provider stopped responding',
}

export const retryText = ({ attempt, reason }: Retry) => `Retry ${attempt}: ${retryReasons[reason]}`

export const workingElapsed = (startedAt: number | null, now: number | null) =>
  startedAt === null || now === null ? undefined : `for ${elapsedText(now - startedAt)}`

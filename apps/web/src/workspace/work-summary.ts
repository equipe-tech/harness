import type { TimelineEntry, WorkStep } from '@harness/contracts/workspace-rpc'
import { Clock, Schedule, Stream, String } from 'effect'

type Work = Extract<TimelineEntry, { _tag: 'Work' }>

type Tool = Extract<WorkStep, { _tag: 'Tool' }>

type Retry = Extract<WorkStep, { _tag: 'Retry' }>

type NonTool = Exclude<WorkStep['_tag'], 'Tool'>

export const everySecond = Stream.fromEffect(Clock.currentTimeMillis).pipe(
  Stream.repeat(Schedule.spaced('1 second')),
)

export const elapsedText = (milliseconds: number) => {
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

export const callTotal = counted('1 call', (count) => `${count} calls`)

const phrases: Record<NonTool, (count: number) => string> = {
  Thought: counted('1 thought', (count) => `${count} thoughts`),
  WorkerQuestion: counted('got 1 worker question', (count) => `got ${count} worker questions`),
  Retry: counted('retried once', (count) => `retried ${count} times`),
  Compaction: counted('compacted the history', (count) => `compacted the history ${count} times`),
  Instructions: counted('loaded instructions', (count) => `loaded instructions ${count} times`),
}

export const toolStatus = ({ status }: Tool, active: boolean) =>
  status === 'Running' && !active ? 'Interrupted' : status

const stopWords: Record<Tool['status'], string | undefined> = {
  Running: undefined,
  Waiting: undefined,
  Completed: undefined,
  Failed: 'failed',
  Cancelled: 'cancelled',
  Interrupted: 'interrupted',
}

export const stoppedCounts = (statuses: ReadonlyArray<Tool['status']>) =>
  Object.entries(stopWords).flatMap(([stopped, word]) => {
    const count = statuses.filter((status) => status === stopped).length

    return word === undefined || count === 0 ? [] : [`${count} ${word}`]
  })

const frequentTools = (calls: ReadonlyMap<string, number>) => {
  const ranked = [...calls].sort((a, b) => b[1] - a[1])
  const total = ranked.reduce((sum, [, count]) => sum + count, 0)

  return [
    callTotal(total),
    ...ranked.slice(0, 3).map(([name, count]) => (count === 1 ? name : `${name} ×${count}`)),
    ...(ranked.length > 3 ? [`+${ranked.length - 3} more`] : []),
  ]
}

const isWait = ({ kind, name }: Tool) => kind === 'Script' && name === 'wait'

const callName = (tool: Tool) => {
  const { kind, name } = tool

  switch (kind) {
    case 'CommandSession':
      return 'command session'
    case 'BranchRename':
      return 'branch rename'
    case 'Script':
      return isWait(tool) ? 'wait' : 'script'
    case 'Task':
      return 'delegated task'
    case 'WorkerMessage':
      return 'worker message'
    case 'Other':
      return name.trim() || 'unknown tool'
    default:
      return kind.toLowerCase()
  }
}

const countStep = (counts: Map<string, number>, key: string) => {
  counts.set(key, (counts.get(key) ?? 0) + 1)
}

export const workTitle = ({ open, steps }: Work, active: boolean) => {
  const events = new Map<string, number>()
  const statuses: Array<Tool['status']> = []
  const calls = new Map<string, number>()

  for (const step of steps) {
    if (step._tag !== 'Tool') {
      countStep(events, step._tag)

      continue
    }

    countStep(calls, callName(step))

    statuses.push(toolStatus(step, active))
  }

  const summary = [
    ...(calls.size > 0 ? frequentTools(calls) : []),
    ...Object.entries(phrases).flatMap(([key, phrase]) => {
      const count = events.get(key)

      return count === undefined ? [] : [phrase(count)]
    }),
    ...stoppedCounts(statuses),
  ].join(' · ')

  if (summary === '') {
    return open && active ? 'Working' : 'Worked'
  }

  return String.capitalize(summary)
}

export const workDuration = ({ startedAt, finishedAt }: Pick<Work, 'startedAt' | 'finishedAt'>) => {
  if (startedAt === null || finishedAt === null || finishedAt < startedAt) {
    return undefined
  }

  const ms = finishedAt - startedAt

  if (ms < 1000) {
    return `${ms}ms`
  }

  return ms < 60_000 ? `${Number((ms / 1000).toFixed(1))}s` : elapsedText(ms)
}

const verbs: Record<Tool['kind'], readonly [running: string, done: string, bare: string]> = {
  Command: ['Running', 'Ran', 'a command'],
  CommandSession: ['Checking', 'Checked', 'a command session'],
  Read: ['Reading', 'Read', 'a file'],
  Edit: ['Editing', 'Edited', 'files'],
  Search: ['Searching', 'Searched', ''],
  Files: ['Listing files', 'Listed files', ''],
  Recall: ['Recalling', 'Recalled', ''],
  BranchRename: ['Renaming', 'Renamed', 'the branch'],
  Script: ['Running', 'Ran', 'a script'],
  Question: ['Asking', 'Asked', 'a question'],
  Task: ['Delegated', 'Delegated', 'a task'],
  WorkerMessage: ['Told a worker', 'Told a worker', ''],
  Other: ['Calling', 'Called', ''],
}

const waitVerbs = ['Waiting for', 'Waited for', 'a script'] as const

const note = ({ kind }: Tool, status: Tool['status'], worker: boolean) => {
  if (status === 'Running' && (kind === 'Task' || kind === 'WorkerMessage')) {
    return 'running'
  }

  if (status === 'Waiting') {
    return worker ? 'waiting for the coordinator' : 'waiting for you'
  }

  return stopWords[status]
}

export const toolLabel = (step: Tool, active: boolean, worker = false) => {
  const { kind, target } = step
  const [running, done, bare] = isWait(step) ? waitVerbs : verbs[kind]
  const status = toolStatus(step, active)
  const verb = status === 'Running' ? running : done

  return {
    verb: target === '' && bare !== '' ? `${verb} ${bare}` : verb,
    target: kind === 'Other' ? callName(step) : target,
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
  AccountCheckFailed: 'the provider could not confirm the signed-in account',
}

export const retryText = ({ attempt, reason }: Retry) => `Retry ${attempt}: ${retryReasons[reason]}`

export const workingElapsed = (startedAt: number | null, now: number | null) =>
  startedAt === null || now === null ? undefined : `for ${elapsedText(now - startedAt)}`

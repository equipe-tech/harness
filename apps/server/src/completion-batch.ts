import type { SavedWait } from '@harness/agent-loop/background-waits'
import { runMayCoordinate, savedAuthority } from '@harness/agent-loop/run-authority'
import {
  isInvitationInput,
  openCommandSessions,
  pendingInput,
  queuedInputs,
} from '@harness/agent-loop/thread-projections'
import { projectThreadRun } from '@harness/agent-loop/thread-status'
import type { BackgroundCommand } from '@harness/contracts/background-command'
import { InputId } from '@harness/contracts/ids'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { PullRequestReport, WatchOutcome, WatchReport } from '@harness/contracts/thread-watch'
import type { CommandSessions } from '@harness/tools/command-sessions'

import { invitationRun } from './invitation-run.ts'

type Commands = Pick<CommandSessions['Service']['background'], 'pending' | 'list'>

type ExitRecord = Omit<BackgroundCommand, 'command' | 'lastLine'>

type Tagged<Tag extends ThreadEventData['_tag']> = Extract<ThreadEventData, { _tag: Tag }>

type Reports = Exclude<Tagged<'InputQueued'>['background'], undefined>

const report = ({
  id,
  status,
  exitCode,
}: Pick<ExitRecord, 'id' | 'status' | 'exitCode'>): Reports =>
  status === 'completed' || status === 'error'
    ? [{ id, status, ...(exitCode !== undefined && { exitCode }) }]
    : []

const continuation = (
  reports: Reports,
  authority: ReturnType<typeof firstBatch>['authority'],
): Extract<ThreadEventData, { _tag: 'InputQueued' }> => ({
  _tag: 'InputQueued',
  inputId: InputId.make(('origin' in authority ? 'invitation:' : '') + crypto.randomUUID()),
  text: '',
  delivery: 'FollowUp',
  continuation: true,
  background: reports,
  mentions: [],
  attachments: [],
  ...authority,
})

export const backgroundClosure = (
  command: ExitRecord,
  runId: RunId | undefined,
): ThreadEventData | undefined => {
  const { name, completion, status, finishedAt, exitCode, diagnostic } = command

  if (
    runId === undefined ||
    finishedAt === undefined ||
    status === 'running' ||
    status === 'stopping'
  ) {
    return
  }

  return {
    _tag: 'CommandSessionClosed',
    sessionId: command.id,
    runId,
    reason: 'Exited',
    background: {
      name,
      completion,
      status,
      finishedAt,
      ...(exitCode !== undefined && { exitCode }),
      ...(diagnostic !== undefined && { diagnostic }),
    },
  }
}

const completionHistory = (events: ReadonlyArray<ThreadEvent>) => {
  const completed = new Set<RunId>()
  const saved = new Map<number, Tagged<'CommandSessionClosed'>>()

  for (const event of events) {
    if (event._tag === 'RunEnded' && event.failure === undefined) {
      completed.add(event.runId)
    } else if (event._tag === 'CommandSessionClosed' && event.background) {
      saved.set(event.sessionId, event)
    } else if (event._tag === 'CommandSessionOpened') {
      saved.delete(event.sessionId)
    }
  }

  return { completed, saved }
}

type Source = {
  readonly id: ThreadId
  readonly commands: Commands
  readonly exits: ReadonlyMap<number, ExitRecord>
  readonly waits: ReadonlyArray<SavedWait>
  readonly events: ReadonlyArray<ThreadEvent>
  readonly resumable: boolean
  readonly continues: boolean
}

type Reported = { readonly runId: RunId; readonly reports: Reports }

const exitBatch = ({ id, commands, exits, events, resumable, waits }: Source) => {
  const { completed, saved } = completionHistory(events)
  const open = openCommandSessions(events)

  const matching = new Map(
    waits
      .filter(
        (wait) =>
          wait.watch === null &&
          wait.inputId === null &&
          wait.runId === (open.get(wait.id) ?? saved.get(wait.id)?.runId),
      )
      .map((wait) => [wait.id, wait]),
  )

  const batch: Array<ThreadEventData> = []
  const reported: Array<Reported> = []
  const resumed = new Set<number>()

  for (const command of exits.values()) {
    const key = command.id
    const closed = backgroundClosure(command, open.get(key))

    if (closed) {
      batch.push(closed)
    }

    const wait = matching.get(key)

    if (!resumable || !wait || !commands.pending(id, key)) {
      continue
    }

    resumed.add(key)

    if (wait.ready && completed.has(wait.runId)) {
      reported.push({ runId: wait.runId, reports: report(command) })
    }
  }

  return { batch, reported, resumed, saved, matching }
}

const earlierWaits = ({ events, waits }: Source, runId: RunId, takeover: number) => {
  const invited = new Set<number>()

  for (const event of events) {
    if (
      event._tag === 'CommandSessionOpened' &&
      event.runId === runId &&
      event.sequence < takeover
    ) {
      invited.add(event.sessionId)
    }
  }

  for (const wait of waits) {
    if (wait.runId === runId && wait.watch && (wait.watch.registeredAfter ?? 0) < takeover) {
      invited.add(wait.id)
    }
  }

  return invited
}

const reportGroups = (source: Source, entry: Reported) => {
  const { runId } = entry
  const peer = invitationRun(source.events, runId)

  const group = peer ? runId : runMayCoordinate(source.events, runId)
  const invited = peer?.takeover && earlierWaits(source, runId, peer.takeover)

  return entry.reports.map((report) => ({
    report,
    runId,
    group,
    origin: !invited || invited.has(report.id) ? peer?.origin : undefined,
  }))
}

const firstBatch = (source: Source, reported: ReadonlyArray<Reported>) => {
  const ready = reported.flatMap((entry) => reportGroups(source, entry))
  const first = ready[0]
  const reports: Array<Reports[number]> = []
  const later = new Set<number>()
  const runs = new Set<RunId>()

  for (const entry of ready) {
    if (entry.group === first?.group && Boolean(entry.origin) === Boolean(first.origin)) {
      reports.push(entry.report)

      runs.add(entry.runId)
    } else {
      later.add(entry.report.id)
    }
  }

  const origin = first?.origin

  const authority = {
    ...savedAuthority(source.events, Array.from(runs)),
    ...(origin && { origin }),
  }

  return { authority, reports, later }
}

const watchDiagnostics = {
  met: undefined,
  failed: 'The condition can no longer be met.',
  broken: 'The check could not run.',
  timedOut: 'The check did not succeed in time.',
} satisfies Record<WatchReport['result'], string | undefined>

const pullRequestDiagnostics = {
  merged: undefined,
  checksPassed: undefined,
  checksFailed: 'Some checks failed.',
  closed: 'The pull request closed without merging.',
  leftQueue: 'The pull request left the merge queue without merging.',
  blocked: 'The pull request needs changes before it can merge.',
  timedOut: 'The pull request did not get there in time.',
} satisfies Record<PullRequestReport['end'], string | undefined>

const watchClosure = ({ id, name, runId, watch }: SavedWait): ReadonlyArray<ThreadEventData> => {
  if (!watch?.outcome) {
    return []
  }

  const { result, exitCode, finishedAt, pullRequest, room } = watch.outcome

  const diagnostic = pullRequest
    ? pullRequestDiagnostics[pullRequest.end]
    : room && result === 'timedOut'
      ? 'The room watch timed out.'
      : watchDiagnostics[result]

  return [
    {
      _tag: 'CommandSessionClosed',
      runId,
      sessionId: id,
      reason: 'Exited',
      background: {
        name,
        completion: 'resume',
        status: result === 'met' ? 'completed' : 'error',
        finishedAt,
        ...(exitCode !== undefined && { exitCode }),
        ...(diagnostic !== undefined && { diagnostic }),
      },
    },
  ]
}

const watchReport = (
  { id, name }: SavedWait,
  { result, output, exitCode, pullRequest, room }: WatchOutcome,
): Reports => [
  {
    id,
    name,
    status: result === 'met' ? 'completed' : 'error',
    ...(exitCode !== undefined && { exitCode }),
    watch: { result, output, ...(pullRequest && { pullRequest }), ...(room && { room }) },
  },
]

const savedReport = (
  wait: SavedWait,
  closed: Tagged<'CommandSessionClosed'> | undefined,
): Reports => {
  const { id, name, watch } = wait

  if (watch) {
    return watch.outcome ? watchReport(wait, watch.outcome) : []
  }

  return closed?.runId === wait.runId && closed.background
    ? report({ id, ...closed.background })
    : [{ id, status: 'error', name, lost: true }]
}

const recoverable = ({ id, commands, exits, waits }: Source) => {
  const held = new Set(commands.list(id).map((command) => command.id))

  return waits.filter(
    ({ id, watch }) => !exits.has(id) && !held.has(id) && (!watch || watch.outcome !== undefined),
  )
}

const queuedFollowUp = (waits: ReadonlyArray<SavedWait>, events: ReadonlyArray<ThreadEvent>) => {
  const queued = new Set(pendingInput(events).map(({ inputId }) => inputId))

  return waits.find(({ inputId }) => inputId !== null && queued.has(inputId))?.inputId ?? undefined
}

const defers = ({ events, continues }: Source) =>
  projectThreadRun(events).runId !== undefined ||
  (continues ? queuedInputs(events) : pendingInput(events)).some(
    (input) => !isInvitationInput(input),
  )

export const completionBatch = (source: Source) => {
  const { events, exits, waits, continues } = source
  const recovered = recoverable(source)

  if (projectThreadRun(events).runId === undefined) {
    const inputId = queuedFollowUp(recovered, events)

    if (inputId !== undefined) {
      return { batch: [], done: [], released: [], inputId, held: true }
    }
  }

  const waiting = defers(source)
  const { batch: closures, reported: exited, resumed, saved: closed, matching } = exitBatch(source)

  const saved = recovered.flatMap((wait): ReadonlyArray<Reported> =>
    wait.ready ? [{ runId: wait.runId, reports: savedReport(wait, closed.get(wait.id)) }] : [],
  )

  const { authority, reports, later } = firstBatch(
    source,
    !continues || waiting ? [] : [...exited, ...saved],
  )

  const done = Array.from(exits.keys()).filter(
    (id) => !later.has(id) && !(waiting && resumed.has(id)),
  )

  const settling = waiting ? [] : recovered.filter(({ id }) => !later.has(id))
  const batch = [...closures, ...settling.flatMap(watchClosure)]
  const reported = new Set(reports.map(({ id }) => id))

  const settled = new Set([
    ...done.filter((id) => matching.has(id)),
    ...settling.map(({ id }) => id),
  ])

  const released = waits.flatMap(({ id }) => (settled.has(id) && !reported.has(id) ? [id] : []))
  const held = later.size > 0 || (waiting && recovered.length > 0)

  if (reports.length === 0) {
    return { batch, done, released, inputId: undefined, held }
  }

  const followUp = continuation(reports, authority)

  return { batch: [...batch, followUp], done, released, inputId: followUp.inputId, held }
}

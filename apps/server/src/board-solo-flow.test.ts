import { Database } from 'bun:sqlite'
import { beforeAll, describe, expect, test } from 'bun:test'

import { coordinationScope } from '@harness/agent-loop/run-authority'
import { BoardReceipt, BoardSnapshot, BoardTask } from '@harness/contracts/board'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { replyText } from '@harness/contracts/question'
import { ThreadEventData } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { threadRequestsHeader } from '@harness/contracts/workspace-rpc'
import { ConfigProvider, Effect, Schema, Stream, Struct } from 'effect'

import { startQaServer } from '../../../dev/scripts/qa-server.ts'
import { ServerClient } from '../../cli/src/server-client.ts'
import { localServer } from './local-connection.ts'
import { qaPlatform } from './qa-workspace.fixture.ts'
import { tagged } from './scenario.test-utils.ts'
import { goal, privateReference } from './team-board.fixture.ts'
import { workspaceStream } from './workspace-rpc.fixture.ts'

const sender = ThreadId.make('outside')
const brief = 'Reproduce the import failure and share the finding.'
const investigator = { title: 'Investigator', task: brief, checkout: 'current' }
const proposal = { revision: 3, peers: [investigator] }
const start = 'start_peers ' + JSON.stringify(proposal)
const reply = { _tag: 'Answered', answers: [{ choices: ['Start these peers'] }] } as const

const reproduce = { title: 'Reproduce', expected: 'A failing fixture' }
const repair = { title: 'Fix import', expected: 'A passing regression test' }

const plan = [
  'script',
  'open_team ' + JSON.stringify(goal),
  'plan_board ' +
    JSON.stringify({ revision: 1, action: { _tag: 'Create', ...reproduce, needs: [] } }),
  'plan_board ' +
    JSON.stringify({
      revision: 2,
      action: { _tag: 'Create', ...repair, needs: ['$result[1].task'] },
    }),
  start,
  start,
  'wait_board ' + JSON.stringify({ until: 'Ready', task: '$result[2].task' }),
  'board {}',
  'say Reviewed the newly ready work.',
].join('\n')

const finding = 'An empty row breaks the importer.'
const result = 'Reproduced on a one-line CSV.'
const evidence = 'empty-row.csv fails with MissingColumn on line 1.'
const privateReply = 'My private investigation notes are in draft-923.'
const claim = { revision: 4, action: { _tag: 'Claim' } }

const invitationScript = [
  'script',
  'board {}',
  'work_board ' + JSON.stringify(claim),
  'post_room ' + JSON.stringify({ text: finding }),
  'board {}',
  'work_board ' +
    JSON.stringify({
      revision: 5,
      action: {
        _tag: 'Complete',
        task: '$result[1].task',
        attempt: '$result[1].attempt',
        result,
        evidence,
      },
    }),
  'board {}',
  'say ' + privateReply,
].join('\n')

const closed = Schema.is(ThreadEventData.cases.ThreadRequestClosed.fields.status)
const snapshot = Schema.decodeUnknownSync(Schema.fromJsonString(BoardSnapshot))
const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(BoardReceipt))
const savedTask = Schema.decodeUnknownSync(Schema.fromJsonString(BoardTask))

const reservation = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      ...BoardReceipt.fields,
      peers: Schema.Array(
        Schema.Struct({ thread: ThreadId, request: InputId, status: Schema.String }),
      ),
    }),
  ),
)

const history = (client: ServerClient['Service'], id: ThreadId) =>
  client.FollowThread({ id, after: 0, resume: false }).pipe(
    Stream.filter((frame) => frame._tag === 'EventAppended'),
    Stream.map(({ event }) => event),
    Stream.runCollect,
  )

const awaitClosure = Effect.fnUntraced(function* (request: InputId) {
  const { url, authorization } = yield* localServer
  const headers = { authorization, [threadRequestsHeader]: '1' }

  yield* workspaceStream(url, (live) => live.WatchThread({ id: sender }, { headers })).pipe(
    Stream.filter(
      (frame) =>
        frame._tag === 'Detail' &&
        frame.thread.status !== 'Running' &&
        frame.thread.timeline.some(
          (row) => row._tag === 'ThreadRequest' && row.request === request && closed(row.status),
        ),
    ),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
  )
})

const prepare = Effect.gen(function* () {
  const client = yield* ServerClient

  yield* client.SubmitThreadInput({
    id: sender,
    inputId: InputId.make('private'),
    text: 'Investigate ' + privateReference + ' privately.',
  })

  yield* history(client, sender)

  const initial = yield* client.GetThread({ id: sender })

  yield* client.SubmitThreadInput({ id: sender, inputId: InputId.make('team'), text: plan })

  const proposed = yield* history(client, sender)
  const { pendingQuestion } = yield* client.GetThread({ id: sender })
  const { questions, toolCallId } = yield* Effect.fromNullishOr(pendingQuestion)

  const placement = yield* Effect.fromNullishOr(
    tagged(proposed, 'QuestionAsked')[0]?.team?.expansion?.placements[0],
  )

  yield* client.SubmitThreadInput({
    id: sender,
    inputId: InputId.make('decision'),
    text: replyText(questions, reply),
    answer: { toolCallId, reply },
  })

  const confirmed = yield* history(client, sender)
  const intent = yield* Effect.fromNullishOr(tagged(confirmed, 'ThreadRequested')[0])

  yield* awaitClosure(intent.request)

  return { initial, proposed, placement }
})

const persisted = (database: string) => {
  using db = new Database(database, { readonly: true })

  const receipts = db
    .query("SELECT receipt FROM board_operations ORDER BY json_extract(receipt, '$.revision')")
    .values()
    .map(([value]) => receipt(value))

  const tasks = db
    .query('SELECT body FROM board_tasks ORDER BY position')
    .values()
    .map(([value]) => savedTask(value))

  return {
    tasks,
    wakes: db.query('SELECT thread_id,author,counted FROM room_wakes ORDER BY id').values(),
    receipts,
    objectives: db.query('SELECT id, revision, goal, criteria FROM board_objectives').all(),
    rooms: db.query('SELECT room, revision FROM team_boards').all(),
    members: db.query('SELECT thread_id FROM room_members ORDER BY thread_id').values().flat(),
  }
}

const read = Effect.fnUntraced(function* (database: string, peer: ThreadId) {
  const client = yield* ServerClient
  const sent = yield* history(client, sender)
  const received = yield* history(client, peer)
  const original = yield* client.GetThread({ id: sender })
  const group = yield* Effect.fromNullishOr(original.group)
  const member = yield* client.GetThread({ id: peer })

  const posts = yield* client.ReadRoomPosts({
    project: original.project,
    group: group.id,
    limit: 10,
  })

  return {
    sent,
    received,
    project: original.project,
    cwd: original.cwd,
    senderTimeline: original.timeline,
    group,
    member: Struct.pick(member, [
      'id',
      'project',
      'cwd',
      'group',
      'title',
      'coordinator',
      'timeline',
    ]),
    posts,
    board: persisted(database),
  }
})

const exercise = async () => {
  const server = await startQaServer({ members: 1, teamPlanning: true, invitationScript })

  const connect = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    work.pipe(
      Effect.provide(ServerClient.layer),
      Effect.provide([
        qaPlatform,
        ConfigProvider.layer(ConfigProvider.fromEnvRecord({ HARNESS_DATABASE: server.database })),
      ]),
    )

  try {
    return await Effect.gen(function* () {
      const setup = yield* connect(prepare)
      const inspect = read(server.database, setup.placement.target)
      const before = yield* connect(inspect)

      yield* Effect.promise(server.restart)

      return { ...setup, before, after: yield* connect(inspect) }
    }).pipe(Effect.timeout('30 seconds'), Effect.runPromise)
  } finally {
    await server.close()
  }
}

const calls = (events: ReadonlyArray<ThreadEvent>) => {
  const finished = tagged(events, 'ToolCallFinished')

  return tagged(events, 'ItemCompleted').flatMap(({ item, responseId }) => {
    if (item._tag !== 'ToolCall') {
      return []
    }

    const end = finished.find((event) => event.toolCallId === item.toolCallId)
    const output = end?.outcome._tag === 'Completed' ? end.outcome.content : end?.outcome

    return [{ ...item, responseId, output }]
  })
}

describe.skipIf(process.platform !== 'darwin')('a solo DM on the sandboxed QA server', () => {
  let observed: Awaited<ReturnType<typeof exercise>>

  beforeAll(async () => {
    observed = await exercise()
  }, 90_000)

  test('one structured decision approves the exact new peer after planning in the original DM', () => {
    const { initial, proposed, placement } = observed
    const { sent, project, cwd, group, posts } = observed.before
    const [open, first, second, ask, save] = calls(sent)
    const opened = receipt(open?.output)
    const { objective } = opened
    const { target: thread, create } = placement
    const toolCallId = ask?.toolCallId

    expect(initial.group).toBeUndefined()
    expect(initial.project).toBe(project)
    expect(initial.cwd).toBe(cwd)
    expect(tagged(proposed, 'ThreadRequested')).toEqual([])
    expect(opened.revision).toBe(1)
    expect(receipt(first?.output)).toMatchObject({ objective, revision: 2 })
    expect(receipt(second?.output)).toMatchObject({ objective, revision: 3 })

    expect([ask, save]).toMatchObject([
      { name: 'start_peers', arguments: proposal },
      { name: 'start_peers', arguments: proposal },
    ])

    expect(toolCallId).not.toBe(save?.toolCallId)

    expect(tagged(sent, 'QuestionAsked')).toMatchObject([
      {
        toolCallId,
        team: {
          audience: { members: [sender], group: group.id, room: posts.room, revision: 3 },
          expansion: { objective, command: proposal, placements: [placement] },
        },
      },
    ])

    expect(tagged(sent, 'QuestionAnswered')).toMatchObject([{ toolCallId, reply }])

    expect(create).toMatchObject({
      project,
      group: group.id,
      text: brief,
      checkout: { _tag: 'Current' },
    })

    expect(reservation(save?.output)).toEqual({
      objective,
      revision: 4,
      peers: [{ thread, request: create.inputId, status: 'saved' }],
    })

    expect(tagged(sent, 'ThreadRequested')).toMatchObject([
      {
        toolCallId: save?.toolCallId,
        target: thread,
        request: create.inputId,
        create,
        invitation: objective,
        notify: false,
      },
    ])
  })

  test('the peer starts as an independent agent and reads the open plan in its first response', () => {
    const { sent, received, member, group, project, cwd } = observed.before
    const { target, create } = observed.placement
    const [open, first, second] = calls(sent)
    const { objective } = receipt(open?.output)
    const { task } = receipt(first?.output)
    const request = create.inputId
    const origin = { kind: 'Request', thread: sender, request, invitation: objective }
    const [read] = calls(received)
    const run = tagged(received, 'InputAccepted')[0]?.runId

    expect(member).toMatchObject({ id: target, title: 'Investigator', group, project, cwd })
    expect(member.coordinator).toBeUndefined()

    expect(member.timeline.filter((row) => row._tag === 'Message')).toMatchObject([
      { role: 'Agent', origin, text: brief },
      { role: 'Assistant', final: true, text: expect.stringContaining(privateReply) },
    ])

    expect(tagged(received, 'InputQueued')).toMatchObject([
      { inputId: request, origin, text: brief },
    ])

    expect(tagged(received, 'InputAccepted')).toMatchObject([{ inputId: request }])
    expect(coordinationScope(received, run)).toBe('Notices')
    expect(tagged(sent, 'InputAccepted').map(({ runId }) => runId)).not.toContain(run)

    expect(read).toMatchObject({
      name: 'board',
      responseId: tagged(received, 'ResponseEnded')[0]?.responseId,
    })

    expect(snapshot(read?.output)).toMatchObject({
      ...goal,
      objective,
      origin: sender,
      revision: 4,
      tasks: [
        { ...reproduce, id: task, author: sender, needs: [], state: { _tag: 'Open' } },
        {
          ...repair,
          id: receipt(second?.output).task,
          author: sender,
          needs: [task],
          state: { _tag: 'Open' },
        },
      ],
      ready: [task],
    })

    expect(JSON.stringify([received, member])).not.toContain(privateReference)
  })

  test('posting a finding keeps the dependent task blocked until the same attempt completes', () => {
    const { received, posts, board } = observed.before
    const { target: member } = observed.placement
    const [read, take, post, check, finish, final] = calls(received)
    const { objective, tasks } = snapshot(read?.output)
    const task = tasks[0]?.id
    const dependent = tasks[1]?.id
    const run = tagged(received, 'InputAccepted')[0]?.runId
    const claimed = receipt(take?.output)
    const { attempt } = claimed
    const done = snapshot(final?.output)

    expect(take).toMatchObject({ name: 'work_board', arguments: claim })
    expect(claimed).toMatchObject({ objective, task, revision: 5 })
    expect(post).toMatchObject({ name: 'post_room', arguments: { text: finding } })

    expect(posts).toMatchObject({
      total: 1,
      posts: [{ sequence: 1, author: { _tag: 'Thread', thread: member }, text: finding }],
    })

    expect(snapshot(check?.output)).toMatchObject({
      objective,
      revision: 5,
      tasks: [
        { id: task, state: { _tag: 'Claimed', member, run, attempt } },
        { id: dependent, state: { _tag: 'Open' } },
      ],
      ready: [],
    })

    expect(finish).toMatchObject({
      name: 'work_board',
      arguments: { revision: 5, action: { _tag: 'Complete', task, attempt, result, evidence } },
    })

    expect(receipt(finish?.output)).toMatchObject({ objective, task, revision: 6 })

    expect(done).toMatchObject({
      objective,
      revision: 6,
      tasks: [
        { id: task, state: { _tag: 'Completed', member, run, attempt, result, evidence } },
        tasks[1],
      ],
      ready: [dependent],
    })

    expect(done.tasks).toEqual(board.tasks)
  })

  test('a peer completing a prerequisite wakes the waiting DM once without a relay or claim', () => {
    const { sent, board } = observed.before
    const dependent = board.tasks[1]?.id
    const { target } = observed.placement
    const [, , , , , signal, read] = calls(sent)
    const run = tagged(sent, 'InputAccepted')[1]?.runId

    expect(signal).toMatchObject({
      name: 'wait_board',
      arguments: { until: 'Ready', task: dependent },
    })

    expect(signal?.output).toContain('"revision":6')
    expect(snapshot(read?.output)).toMatchObject({ revision: 6, ready: [dependent] })

    expect(tagged(sent, 'ToolCallStarted').filter((event) => event.boardWait)).toMatchObject([
      { runId: run, toolCallId: signal?.toolCallId },
    ])

    expect(tagged(sent, 'InputAccepted')).toHaveLength(2)
    expect(board.wakes).toEqual([[sender, target, 1]])
  })

  test('the sender receives status only and neither private conversation reaches the shared surfaces', () => {
    const { sent, received, board, posts, senderTimeline } = observed.before
    const request = observed.placement.create.inputId
    const targetRun = tagged(received, 'InputAccepted')[0]?.runId
    const closures = tagged(sent, 'ThreadRequestClosed')

    expect(closures).toMatchObject([{ request, targetRun, status: 'completed' }])
    expect(closures[0]).not.toHaveProperty('answer')

    expect(tagged(sent, 'InputQueued')).toMatchObject([
      { inputId: 'private', text: expect.stringContaining(privateReference) },
      { inputId: 'team' },
    ])

    expect(tagged(sent, 'RunEnded')).toHaveLength(2)
    expect(tagged(received, 'RunEnded')).toHaveLength(1)
    expect(JSON.stringify([sent, senderTimeline, posts, board])).not.toContain('draft-923')
    expect(JSON.stringify([posts, board])).not.toContain(privateReference)
  })

  test('restart preserves the peer, both histories and each Board receipt exactly once', () => {
    const { board, sent, posts } = observed.after
    const { objective } = receipt(calls(sent)[0]?.output)

    expect(board.objectives).toEqual([{ id: objective, revision: 6, ...goal }])
    expect(board.rooms).toEqual([{ room: posts.room, revision: 7 }])
    expect(board.members).toEqual([sender, observed.placement.target].sort())
    expect(board.receipts.map(({ revision }) => revision)).toEqual([1, 2, 3, 4, 5, 6])
    expect(observed.after).toEqual(observed.before)
  })
})

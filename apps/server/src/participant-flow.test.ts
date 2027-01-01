import { beforeAll, describe, expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import type { MessageParticipant } from '@harness/contracts/participants'
import { ConfigProvider, Effect, Option, Queue, Stream } from 'effect'

import { startQaServer } from '../../../dev/scripts/qa-server.ts'
import { ServerClient } from '../../cli/src/server-client.ts'
import { localServer } from './local-connection.ts'
import { qaPlatform } from './qa-workspace.fixture.ts'
import { workspaceStream } from './workspace-rpc.fixture.ts'

const conversation = ThreadId.make('member-1')
const neighbor = ThreadId.make('member-2')

const addition = {
  conversation,
  id: ThreadId.make('db1226f2-7b19-41fa-9812-a96b83fe600f'),
  title: 'API reviewer',
  model: 'claude-opus-5-6',
  thinking: 'medium',
  speed: 'standard',
}

const privateQuestion =
  'script\nask {"questions":[{"question":"Private choice?"}]}\nsay Private result.'

const first = <A, E>(stream: Stream.Stream<A, E>) =>
  stream.pipe(Stream.runHead, Effect.map(Option.getOrThrow))

const scenario = Effect.gen(function* () {
  const client = yield* ServerClient
  const { authorization, url } = yield* localServer
  const headers = { authorization }
  const workspace = workspaceStream(url, (live) => live.WatchWorkspace(undefined, { headers }))

  const watch = (id: ThreadId) =>
    workspaceStream(url, (live) => live.WatchParticipants({ conversation: id }, { headers }))

  const settled = (id: ThreadId) =>
    client
      .FollowThread({ id, after: 0, resume: false })
      .pipe(Stream.runDrain, Effect.andThen(client.GetThread({ id })))

  const sendPrivate = (id: ThreadId, key: string, text: string) =>
    client
      .SubmitThreadInput({ id, inputId: InputId.make(key), text })
      .pipe(Effect.andThen(settled(id)))

  const source = yield* sendPrivate(conversation, 'source', 'script\nsay Private source note.')
  const { group, project } = source

  if (!group) {
    return yield* Effect.die('Missing QA group')
  }

  const readRoom = client.ReadRoomPosts({ project, group: group.id, limit: 50 })
  const log = yield* readRoom
  const rows = yield* Stream.toQueue(workspace, { capacity: 16 })
  const updates = yield* Stream.toQueue(watch(conversation), { capacity: 16 })
  const before = yield* Queue.take(rows)
  const initial = yield* Queue.take(updates)
  const participant = yield* client.AddParticipant(addition)

  const listed = yield* Stream.fromQueue(rows).pipe(
    Stream.filter(({ threads }) => threads.some(({ id }) => id === participant)),
    first,
  )

  const linked = yield* Stream.fromQueue(updates).pipe(
    Stream.filter(({ participants }) => participants.includes(participant)),
    first,
  )

  const idle = yield* client.GetThread({ id: participant })
  const reverse = yield* first(watch(participant))

  const message = {
    conversation,
    participant,
    inputId: InputId.make('review'),
    text: 'script\nsay The API returns 409.',
  }

  const reject = (key: string, change: Partial<MessageParticipant>) =>
    client
      .MessageParticipant({ ...message, inputId: InputId.make(key), ...change })
      .pipe(Effect.flip)

  const refused = yield* Effect.all({
    missing: reject('missing', { participant: ThreadId.make('missing') }),
    foreign: reject('foreign', { conversation: neighbor }),
    threadRef: reject('thread-ref', { text: 'Read [[thread:member-1]].' }),
    groupRef: reject('group-ref', { text: `Read [[group:${group.id}]].` }),
  })

  const receipt = yield* client.MessageParticipant(message)

  const completed = yield* Stream.fromQueue(updates).pipe(
    Stream.filter(({ messages }) => messages.some(({ state }) => state === 'Completed')),
    first,
  )

  const directed = yield* settled(participant)
  const waiting = yield* sendPrivate(participant, 'private', privateQuestion)
  const interruption = yield* reject('interrupt', { text: 'Override the private choice.' })
  const unchanged = yield* client.GetThread({ id: participant })
  const during = yield* first(watch(conversation))
  const answered = yield* sendPrivate(participant, 'answer', 'Proceed privately.')
  const replay = yield* client.AddParticipant(addition)
  const repeated = yield* client.MessageParticipant(message)

  return {
    source,
    log,
    before,
    creation: { initial, participant, listed, linked, idle, reverse },
    refused,
    delivery: { message, receipt, repeated, completed, directed },
    privateRun: { waiting, interruption, unchanged, during, answered },
    replay,
    after: yield* first(workspace),
    reopened: yield* first(watch(conversation)),
    other: yield* first(watch(neighbor)),
    original: yield* client.GetThread({ id: conversation }),
    reviewer: yield* settled(participant),
    saved: yield* readRoom,
  }
})

const exercise = async () => {
  const server = await startQaServer({ members: 2, posts: 1 })

  try {
    return await scenario.pipe(
      Effect.scoped,
      Effect.provide(ServerClient.layer),
      Effect.provide([
        qaPlatform,
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { HARNESS_DATABASE: server.database } }),
        ),
      ]),
      Effect.timeout('30 seconds'),
      Effect.runPromise,
    )
  } finally {
    await server.close()
  }
}

describe.skipIf(process.platform !== 'darwin')('participants on the sandboxed QA server', () => {
  let observed: Awaited<ReturnType<typeof exercise>>

  beforeAll(async () => {
    observed = await exercise()
  }, 90_000)

  test('adds one idle coordinator to the live workspace with its own empty context', () => {
    const { participant, listed, initial, linked, idle, reverse } = observed.creation

    expect(initial).toEqual({ conversation, participants: [], messages: [], collaboration: true })
    expect(participant).not.toBe(addition.id)
    expect(linked).toEqual({ ...initial, participants: [participant] })

    expect(reverse).toEqual({
      conversation: participant,
      origin: conversation,
      participants: [],
      messages: [],
      collaboration: true,
    })

    const summary = {
      id: participant,
      project: observed.source.project,
      status: 'Idle',
      title: 'API reviewer',
    }

    expect(listed.threads.filter(({ id }) => id === participant)).toMatchObject([summary])
    expect(idle).toMatchObject({ ...summary, sequence: 0, timeline: [] })
    expect(idle.coordinator).toBeUndefined()
    expect(idle.group).toBeUndefined()
    expect(idle.sideChat).toBeUndefined()
    expect(idle.startup).toBeUndefined()
  })

  test('preserves the original group, room log, thread IDs and private histories on replay', () => {
    const { before, after, log, saved, source, original, replay, reviewer } = observed
    const { participant } = observed.creation

    expect(replay).toBe(participant)

    expect(after.threads.map(({ id }) => id).toSorted()).toEqual(
      [...before.threads.map(({ id }) => id), participant].toSorted(),
    )

    expect(after.threads.find(({ id }) => id === neighbor)?.group).toEqual(source.group)

    expect(log).toMatchObject({
      total: 1,
      posts: [{ sequence: 1, author: { thread: conversation } }],
    })

    expect(saved).toEqual(log)

    expect(source.timeline).toMatchObject([
      { role: 'User', text: 'script\nsay Private source note.' },
      { role: 'Assistant', text: 'Private source note.' },
    ])

    expect(original).toMatchObject({
      id: conversation,
      group: source.group,
      sequence: source.sequence,
      timeline: source.timeline,
    })

    expect(reviewer.timeline).toEqual(observed.privateRun.answered.timeline)
    expect(reviewer.sequence).toBe(observed.privateRun.answered.sequence)
    expect(reviewer.group).toBeUndefined()
  })

  test('rejects missing or unrelated participants and implicit references', () => {
    const { missing, foreign, threadRef, groupRef } = observed.refused

    expect(missing).toMatchObject({ reason: 'NotFound' })
    expect(foreign).toMatchObject({ reason: 'NotFound' })
    expect(threadRef).toMatchObject({ reason: 'InvalidInput' })
    expect(groupRef).toMatchObject({ reason: 'InvalidInput' })
    expect(observed.other).toMatchObject({ conversation: neighbor, participants: [], messages: [] })
  })

  test('delivers user input once and streams only the final answer of that run', () => {
    const { message, receipt, repeated, directed, completed } = observed.delivery

    expect(receipt).toBe(message.inputId)
    expect(repeated).toBe(message.inputId)

    expect(directed.timeline).toMatchObject([
      { role: 'User', inputId: message.inputId, text: message.text },
      { role: 'Assistant', final: true, text: 'The API returns 409.' },
    ])

    expect(completed).toEqual({
      ...observed.creation.linked,
      messages: [
        {
          participant: message.participant,
          inputId: message.inputId,
          text: message.text,
          at: expect.any(Number),
          state: 'Completed',
          answer: 'The API returns 409.',
        },
      ],
    })
  })

  test('cannot take over a private question or expose its later answer', () => {
    const { waiting, interruption, unchanged, during, answered } = observed.privateRun

    expect(waiting).toMatchObject({
      status: 'Waiting',
      pendingQuestion: { questions: [{ question: 'Private choice?' }] },
    })

    expect(interruption).toMatchObject({ reason: 'Busy' })
    expect(unchanged.pendingQuestion).toEqual(waiting.pendingQuestion)
    expect(unchanged.sequence).toBe(waiting.sequence)
    expect(answered.timeline.at(-1)).toMatchObject({ role: 'Assistant', text: 'Private result.' })
    expect(during).toEqual(observed.delivery.completed)
    expect(observed.reopened).toEqual(observed.delivery.completed)
  })
})

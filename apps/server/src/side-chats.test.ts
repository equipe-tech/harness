import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ProviderError } from '@harness/agent-loop/model-provider'
import { InputId, ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { replyText } from '@harness/contracts/question'
import type { SideChatAccess } from '@harness/contracts/side-chat'
import { Effect, Option, Stream } from 'effect'

import {
  exec,
  responseEnded,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { pollUntil, reply, run, startedInput, tagged } from './scenario.test-utils.ts'
import { ask, reasonOf, sideProject, sideServer, working } from './side-chats.fixture.ts'

const side = ThreadId.make('side')
const settings = { model: 'stub', thinking: 'low', speed: 'standard' }

const plan = `Plan the parser. ${'word '.repeat(1900)}`
const write = 'await tools.exec_command({ cmd: "echo done > marker" })'

const writing = () => Stream.make(exec('write', write), responseEnded('ToolUse'))

const asking = () =>
  Stream.make(
    toolCall('ask', 'question', { questions: [{ question: 'Allow?' }] }),
    responseEnded('ToolUse'),
  )

const besideWork = Effect.gen(function* () {
  const project = yield* sideProject

  const server = yield* sideServer(project, {
    [plan]: working,
    'Why this order?': reply('Because the lexer comes first.'),
    'Write the marker': ({ messages }) =>
      messages.at(-1)?._tag === 'ToolResult' ? reply('Tried.')() : writing(),
    'Ask first': ({ messages }) =>
      [asking, writing, reply('Done.')][
        messages.filter(({ _tag }) => _tag === 'ToolResult').length
      ]?.() ?? Stream.never,
    Break: () =>
      Stream.fail(new ProviderError({ reason: 'InvalidRequest', message: 'Fixture failure.' })),
  })

  const parent = yield* server.create(plan)

  yield* pollUntil(project.store.read(parent), (events) =>
    events.some(({ _tag }) => _tag === 'ItemCompleted'),
  )

  return { ...server, project, parent, question: ask(parent, 'side', 'Why this order?') }
})

test('a side chat runs beside its working parent with the same tools and one input per ID', () =>
  run(
    Effect.gen(function* () {
      const { project, parent, question, rpc, requests, rows, settled } = yield* besideWork
      const before = rows(parent)
      const start = rpc.StartSideChat(question)

      expect(yield* Effect.all([start, start], { concurrency: 'unbounded' })).toEqual([side, side])

      yield* settled(side)

      expect(yield* start).toBe(side)

      expect(
        yield* reasonOf(rpc.StartSideChat({ ...question, inputId: InputId.make('another') })),
      ).toBe('InvalidInput')

      expect(yield* reasonOf(rpc.StartSideChat(ask(side, 'nested', 'Deeper?')))).toBe(
        'WorkerThread',
      )

      const events = yield* project.store.read(parent)
      const item = events.find(({ _tag }) => _tag === 'ItemCompleted')
      const { inherited } = Option.getOrThrow(yield* project.threads.find(side))

      expect(inherited?.through).toBe((item?.sequence ?? 0) - 1)

      const [asked, answered] = requests.map(({ tools, systemPrompt, messages }) => ({
        tools,
        systemPrompt,
        first: messages[0],
      }))

      const history = yield* project.store.read(side)

      expect(requests).toHaveLength(2)
      expect(answered).toEqual(asked)
      expect(requests[1]?.tools.map(({ name }) => name)).toContain('start_thread')
      expect(JSON.stringify(requests[1]?.tools)).toContain('rename_branch')
      expect(tagged(history, 'InputQueued').map(({ text }) => text)).toEqual(['Why this order?'])
      expect(tagged(history, 'ParentObserved')).toMatchObject([{ status: 'Running' }])

      const { timeline, meters, ...detail } = yield* rpc.GetThread({ id: side })

      expect(detail).toMatchObject({
        title: 'Why this order?',
        coordinator: parent,
        sideChat: { access: 'ReadOnly' },
        alert: { kind: 'Done' },
      })

      const alert = { id: side, kind: 'Done', sequence: detail.alert?.sequence ?? 0 } as const

      expect(yield* rpc.GetThreadAlertPreviews({ keys: [alert] })).toEqual([
        { ...alert, text: 'Because the lexer comes first.' },
      ])

      expect(timeline.map((entry) => entry._tag)).toEqual(['Message', 'Message'])
      expect(meters?.contextSize?.tokens).toBeGreaterThan(5000)
      expect(rows(parent)).toEqual(before)
    }),
  ))

const emptyReply = () => Stream.make(responseEnded())

test('the saved captain and side-chat meters match requests with the pinned orders and short catalog', () =>
  run(
    Effect.gen(function* () {
      const project = yield* sideProject
      const text = 'Plan the release.'
      const question = 'What comes first?'
      const orders = 'Have one small change reviewed before sending the rest.'

      const { rpc, requests, settled } = yield* sideServer(project, {
        [text]: emptyReply,
        [question]: emptyReply,
      })

      const path = project.project

      const saved = yield* rpc.SaveStandingOrders({ project: path, text: orders, revision: 0 })

      const captain = yield* rpc.AppointCaptain({
        ...settings,
        project: path,
        text,
        inputId: InputId.make('appoint-for-meter'),
      })

      yield* settled(captain)

      yield* rpc.SaveStandingOrders({
        project: path,
        text: 'Publish no reports.',
        revision: saved.revision,
      })

      yield* rpc.StartSideChat(ask(captain, 'captain-meter-side', question))

      const sideChat = ThreadId.make('captain-meter-side')

      yield* settled(sideChat)

      expect(requests.map(({ threadId }) => threadId)).toEqual([captain, sideChat])

      for (const { threadId, messages, systemPrompt, tools } of requests) {
        expect(systemPrompt).toContain('# Captain')
        expect(systemPrompt).toContain(orders)
        expect(JSON.stringify(tools)).not.toContain('exec_command')

        const sent = messages.map((message) =>
          message._tag === 'UserMessage' ? { _tag: 'UserMessage', text: message.text } : message,
        )

        const characters =
          systemPrompt.length + JSON.stringify(tools).length + JSON.stringify(sent).length

        const { meters } = yield* rpc.GetThread({ id: threadId })

        expect(meters?.contextSize?.tokens).toBe(Math.ceil(characters / 4))
      }
    }),
  ))

const answerFirst = Effect.fnUntraced(function* (
  { rpc, settled, change }: Effect.Success<typeof besideWork>,
  access: SideChatAccess,
) {
  const { alert, pendingQuestion, status } = yield* pollUntil(
    rpc.GetThread({ id: side }),
    (detail) => detail.pendingQuestion !== undefined,
  )

  if (!pendingQuestion || alert?.kind !== 'Waiting') {
    throw new Error('Expected a pending question with an alert')
  }

  const key = { id: side, kind: alert.kind, sequence: alert.sequence }

  expect(status).toBe('Waiting')

  expect(yield* rpc.GetThreadAlertPreviews({ keys: [key] })).toEqual([{ ...key, text: 'Allow?' }])

  yield* change(side, { _tag: 'SetAccess', access })

  expect(
    yield* reasonOf(
      change(side, { _tag: 'SetAccess', access: access === 'Edits' ? 'ReadOnly' : 'Edits' }),
    ),
  ).toBe('OpenRun')

  const { questions, toolCallId } = pendingQuestion
  const answer = { _tag: 'Answered', answers: [{ choices: [], text: 'Yes' }] } as const

  yield* rpc.SubmitThreadInput({
    id: side,
    inputId: InputId.make('answer'),
    text: replyText(questions, answer),
    answer: { toolCallId, reply: answer },
  })

  return yield* settled(side)
})

test('a run keeps the access it began with while it waits or pauses, and a change reaches the next run', () =>
  run(
    Effect.gen(function* () {
      const work = yield* besideWork
      const { project, parent, rpc, authority, settled, held, send, change, list, listed } = work
      const marker = join(project.project, 'marker')
      const allow = change(side, { _tag: 'SetAccess', access: 'Edits' })
      const forbid = change(side, { _tag: 'SetAccess', access: 'ReadOnly' })

      yield* rpc.StartSideChat(ask(parent, 'side', 'Ask first'))

      const answered = yield* answerFirst(work, 'ReadOnly')

      expect(tagged(answered, 'QuestionAnswered')).toHaveLength(1)
      expect(tagged(answered, 'RunEnded')).toHaveLength(1)
      expect(yield* project.fs.exists(marker)).toBe(false)
      expect(yield* authority.withOwnership(side, () => reasonOf(allow))).toBe('Busy')

      yield* change(side, { _tag: 'Finish' })

      yield* allow

      const finished = yield* listed(({ sideChat }) => sideChat?.access === 'Edits')

      expect(finished.sideChat).toEqual({ access: 'Edits', finishedAt: expect.any(Number) })

      yield* send(side, 'Break')

      yield* held(side)

      expect(yield* reasonOf(forbid)).toBe('OpenRun')
      expect((yield* rpc.GetThread({ id: side })).sideChat).toEqual({ access: 'Edits' })

      yield* send(side, 'Write the marker')

      yield* settled(side)

      expect(yield* project.fs.readFileString(marker)).toBe('done\n')

      yield* project.fs.remove(marker)

      yield* forbid

      yield* send(side, 'Write the marker')

      yield* settled(side)

      expect(yield* project.fs.exists(marker)).toBe(false)

      const older = yield* list({}).pipe(Stream.runHead, Effect.map(Option.getOrThrow))

      expect(older.threads.map(({ id }) => id)).toEqual([parent])

      yield* change(side, { _tag: 'OpenAsThread' })

      yield* change(side, { _tag: 'OpenAsThread' })

      const thread = yield* listed(({ id, coordinator }) => id === side && !coordinator)

      expect(thread).toMatchObject({
        title: 'Ask first',
        project: project.project,
        position: expect.any(Number),
      })

      expect(thread).not.toHaveProperty('sideChat')
    }),
  ))

test('a first message that is rejected or lost leaves no side chat, and a retry sends it once', () =>
  run(
    Effect.gen(function* () {
      const project = yield* sideProject
      const { threads, store } = project
      const replies = { Plan: reply('Planned.'), 'Why?': reply('Because.') }

      const create = (id: string, from: ThreadId, through: number) =>
        threads.sideChats.create({
          id: ThreadId.make(id),
          parent: from,
          through,
          access: 'Edits',
          settings,
          account: null,
        })

      const parent = yield* Effect.gen(function* () {
        const server = yield* sideServer(project, replies)
        const id = yield* server.create('Plan')

        yield* server.settled(id)

        yield* create('retried', id, 2)

        expect(yield* server.rpc.StartSideChat(ask(id, 'retried', 'Why?'))).toBe(
          ThreadId.make('retried'),
        )

        yield* server.settled(ThreadId.make('retried'))

        const unknownSkill = {
          start: 0,
          end: 4,
          target: { _tag: 'Skill', name: 'none', source: 'Project' },
        } as const

        expect(
          yield* reasonOf(
            server.rpc.StartSideChat(ask(id, 'rejected', '$none', { mentions: [unknownSkill] })),
          ),
        ).toBe('InvalidInput')

        expect(
          yield* reasonOf(server.rpc.StartSideChat(ask(id, 'model', 'Why?', { model: 'gone' }))),
        ).toBe('InvalidSettings')

        const moved = `${project.project}-moved`

        yield* project.fs.rename(project.project, moved)

        expect(yield* reasonOf(server.rpc.StartSideChat(ask(id, 'stranded', 'Why?')))).toBe(
          'WorkingDirectoryMissing',
        )

        yield* project.fs.rename(moved, project.project)

        expect((yield* threads.sideChats.list(id)).map((chat) => String(chat.id))).toEqual([
          'retried',
        ])

        yield* create('lost', id, 3)

        return id
      }).pipe(Effect.scoped)

      const retried = yield* store.read(ThreadId.make('retried'))

      expect(tagged(retried, 'InputQueued')).toHaveLength(1)

      expect(Option.getOrThrow(yield* threads.find(ThreadId.make('retried'))).inherited).toEqual({
        from: parent,
        through: 2,
      })

      yield* sideServer(project, replies)

      yield* pollUntil(threads.sideChats.list(parent), (chats) => chats.length === 1)

      expect((yield* threads.sideChats.list(parent)).map(({ id }) => String(id))).toEqual([
        'retried',
      ])
    }),
  ))

test('a restart cancels an ownerless worker but keeps and continues a running side chat', () =>
  run(
    Effect.gen(function* () {
      const project = yield* sideProject
      const { threads, store, project: cwd } = project
      const parent = yield* threads.create({ cwd, systemPrompt: '', ...settings })
      const worker = ThreadId.make('worker')

      yield* store.appendBatch(parent, [
        ...startedInput(InputId.make('plan'), RunId.make('plan')),
        { _tag: 'RunEnded', runId: RunId.make('plan') },
      ])

      yield* threads.prepareWorker(worker, parent)

      yield* threads.sideChats.create({
        id: side,
        parent,
        through: 3,
        access: 'ReadOnly',
        settings,
        account: null,
      })

      yield* store.appendBatch(worker, startedInput(InputId.make('work'), RunId.make('work')))

      const cut = RunId.make('cut')

      yield* store.appendBatch(parent, [
        ...startedInput(InputId.make('cut'), cut),
        {
          _tag: 'ItemCompleted',
          runId: cut,
          responseId: ResponseId.make('cut'),
          item: { _tag: 'AssistantText', text: 'The lexer' },
        },
      ])

      yield* store.appendBatch(side, startedInput(InputId.make('ask'), RunId.make('ask')))

      const server = yield* sideServer(project, {
        Start: reply('Continued.'),
        'What was that?': reply('A cut answer.'),
      })

      yield* pollUntil(store.read(worker), (events) => events.at(-1)?._tag === 'RunCancelled')

      expect((yield* store.read(side)).map(({ _tag }) => _tag)).toEqual([
        'InputQueued',
        'InputAccepted',
      ])

      yield* server.execution.follow({ id: side, after: 2, resume: true }).pipe(Stream.runDrain)

      const events = yield* server.settled(side)

      expect(tagged(events, 'RunEnded')).toMatchObject([{ runId: 'ask' }])
      expect(tagged(events, 'RunCancelled')).toEqual([])

      const late = yield* server.rpc.StartSideChat(ask(parent, 'late', 'What was that?'))

      expect(Option.getOrThrow(yield* threads.find(late)).inherited?.through).toBe(6)
    }),
  ))

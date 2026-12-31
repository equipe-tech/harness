import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { DecisionScope, ProjectDecisions } from '@harness/contracts/project-decisions'
import {
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Fiber, Layer, Option, Queue, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  withOtherProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { makeDecisionObserver } from './decision-observer.ts'
import { createThread, run, threadProject } from './scenario.test-utils.ts'
import { ThreadArchive, threadArchiveLayer } from './thread-archive.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { makeWorkspaceDecisions } from './workspace-decisions.ts'
import { worktreeReclaimLayer } from './worktree-reclaim.ts'

const observer = { enabled: true, model: 'stub-claude', thinking: 'high' }
const text = { choice: 'Keep thread positions stable.', instead: 'ordering by activity', why: null }

const proposal = {
  ...text,
  operation: 'Add',
  target: null,
  sequence: 2,
  quote: 'keep positions stable',
}

const measured = { input: 900, output: 40, cacheRead: 0, cacheWrite: 0 }

const reply = (candidate: unknown) => () =>
  Stream.make(assistantText(JSON.stringify({ proposal: candidate })), {
    ...responseEnded(),
    usage: measured,
  })

const prepared = Effect.fnUntraced(function* (
  replies: ReadonlyArray<ReturnType<typeof reply>> = [
    reply(proposal),
    reply(proposal),
    reply(proposal),
  ],
) {
  const { database, cwd: project, id: thread, directory } = yield* threadProject
  const catalog = yield* Layer.build(threadCatalogLayer(database))
  const threads = Context.get(catalog, ThreadCatalog)
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
  const ledger = yield* QuotaLedger.pipe(Effect.provide(QuotaLedger.discard))

  const scripted = scriptedProvider(replies, withOtherProvider)

  const provider = {
    ...(yield* ModelProvider.pipe(Effect.provide(scripted.layer))),
    accounts: () =>
      Effect.succeed([{ provider: 'Claude' as const, id: 'review', label: 'Observer' }]),
  }

  const outcomes = yield* Queue.unbounded<string>()

  const saved: typeof threads.decisions = {
    ...threads.decisions,
    observed: (entry) =>
      Effect.tap(threads.decisions.observed(entry), () => Queue.offer(outcomes, entry.outcome)),
  }

  const decisions = yield* makeWorkspaceDecisions(saved, provider, ledger)
  const { service } = decisions
  const scope = { project, thread }
  const enable = service.configure({ version: 'initial', observer })

  return {
    database,
    scope,
    directory,
    catalog,
    threads,
    store,
    ledger,
    scripted,
    provider,
    decisions,
    outcomes,
    service,
    enable,
  }
})

const setup = prepared()

type Fixture = Effect.Success<typeof setup>

const suggestion = (view: ProjectDecisions) => {
  if (!view.proposal) {
    throw new Error('Expected an observer suggestion')
  }

  return view.proposal
}

const finishTurn = Effect.fnUntraced(function* (
  { store, decisions }: Pick<Fixture, 'store' | 'decisions'>,
  thread: ThreadId,
  key: string,
) {
  for (const event of yield* store.appendBatch(thread, queued(key))) {
    decisions.observe({ _tag: 'EventAppended', threadId: thread, event })
  }
})

const nextSuggestion = (
  { service }: Pick<Fixture, 'service'>,
  scope: DecisionScope,
  previous?: string,
) =>
  service.watch(scope).pipe(
    Stream.filter((view) => view.proposal !== null && view.proposal.id !== previous),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  )

const observations = (database: string) => {
  using db = new Database(database, { readonly: true })

  return db.query('SELECT outcome, review FROM decision_observations ORDER BY sequence').all()
}

test('a completed chat hands only human input to the chosen observer; approval guides a new chat until retirement', () =>
  run(
    Effect.gen(function* () {
      const appliesWhen = 'editing the sidebar'
      const scoped = { ...text, appliesWhen }

      const { database, directory, catalog, scope, service, decisions, enable, scripted } =
        yield* prepared([reply({ ...proposal, appliesWhen }), reply(null), reply(null)])

      const { project, thread } = scope
      const other = yield* createThread(database, project)

      const main = scriptedProvider(
        [
          () => Stream.make(assistantText('Internal implementation details'), responseEnded()),
          () => Stream.make(responseEnded()),
          () => Stream.make(responseEnded()),
          () => Stream.make(responseEnded()),
          () => Stream.make(responseEnded()),
          () => Stream.make(responseEnded()),
        ],
        withOtherProvider.map((m) => ({ ...m, contextWindow: 64_000 })),
      )

      const execution = Context.get(
        yield* Layer.build(
          threadExecutionLayer(
            database,
            yield* makeThreadAuthority,
            () => main.layer,
            Layer.succeedContext(catalog),
            directory,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            decisions.observe,
          ).pipe(Layer.provide(BunServices.layer)),
        ),
        ThreadExecution,
      )

      const submit = (id: typeof thread, message: string, key: string) =>
        execution
          .submit({ id, text: message, inputId: InputId.make(key) })
          .pipe(
            Effect.andThen(execution.follow({ id, after: 0, resume: false }).pipe(Stream.runDrain)),
          )

      expect((yield* service.settings).observer).toEqual({
        enabled: false,
        model: 'claude-sonnet-5-6',
        thinking: 'low',
      })

      expect(
        yield* service
          .configure({ version: 'initial', observer: { ...observer, thinking: 'max' } })
          .pipe(Effect.flip),
      ).toMatchObject({ reason: 'InvalidSettings' })

      const settings = yield* enable
      const second = { project: directory, thread: yield* createThread(database, directory) }

      expect((yield* service.get(second)).observer).toEqual(observer)

      yield* submit(
        thread,
        'When editing the sidebar, always keep positions stable instead of ordering by activity.',
        'first',
      )

      const watch = service.watch(scope).pipe(
        Stream.filter((value) => !!value.proposal),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      )

      const preview = yield* watch

      expect(preview.decisions).toEqual([])

      expect(suggestion(preview)).toMatchObject({
        appliesWhen,
        source: { thread, sequence: 2, revision: 0 },
      })

      expect((yield* service.get({ project, thread: other })).proposal).toBeNull()

      expect(scripted.requestAt(0)).toMatchObject({
        model: 'stub-claude',
        thinking: 'high',
        tools: [],
        account: Option.some('review'),
      })

      expect(scripted.requestAt(0).messages).toEqual([
        {
          _tag: 'UserMessage',
          attachments: [],
          mentions: [],
          text: JSON.stringify({
            decisions: [],
            messages: [
              {
                sequence: 2,
                text: 'When editing the sidebar, always keep positions stable instead of ordering by activity.',
                questions: [],
              },
            ],
          }),
        },
      ])

      const accept = service.update({
        ...scope,
        version: preview.version,
        change: { _tag: 'Accept', id: suggestion(preview).id, text: scoped },
      })

      const approved = yield* accept

      expect(approved.decisions).toMatchObject([{ number: 1, retired: false, ...scoped }])
      expect(yield* accept.pipe(Effect.flip)).toMatchObject({ reason: 'Busy' })
      expect((yield* service.get(second)).decisions).toEqual([])

      yield* submit(other, 'Improve the sidebar.', 'second')

      expect(main.requestAt(1).model).toBe('stub')

      expect(main.requestAt(1).messages[0]).toMatchObject({
        _tag: 'RunNote',
        text: expect.stringContaining(
          'Keep thread positions stable. Applies when: editing the sidebar',
        ),
      })

      const guided = Effect.sync(() => {
        using db = new Database(database, { readonly: true })

        return db
          .query(
            `SELECT json_extract(payload, '$.decisionCharacters') AS characters FROM thread_events
              WHERE thread_id = ? AND json_extract(payload, '$._tag') = 'ResponseEnded'
              ORDER BY sequence DESC LIMIT 1`,
          )
          .get(other)
      })

      expect(yield* guided).toEqual({ characters: 174 })

      yield* submit(second.thread, 'Check the other project.', 'different')

      expect(JSON.stringify(main.requestAt(2).messages)).not.toContain(text.choice)

      const disabled = yield* service.configure({
        version: settings.version,
        observer: { ...observer, enabled: false },
      })

      expect((yield* service.get(scope)).decisions).toEqual([])
      expect((yield* service.get(second)).observer.enabled).toBe(false)

      yield* submit(other, 'Check the layout.', 'disabled')

      expect(JSON.stringify(main.requestAt(3).messages)).not.toContain(text.choice)

      yield* service.configure({ version: disabled.version, observer })

      const retired = yield* service.update({
        project,
        thread: other,
        version: (yield* service.get(scope)).version,
        change: { _tag: 'Retire', number: 1 },
      })

      expect(retired.decisions).toMatchObject([{ number: 1, retired: true }])
      expect(retired.notices).toBeUndefined()
      expect((yield* service.get(scope)).notices).toEqual([{ number: 1, replacement: null }])
      expect(main.requests).toHaveLength(4)

      yield* submit(other, 'Check colors.', 'third')

      expect(JSON.stringify(main.requestAt(4).messages)).not.toContain(text.choice)
      expect(yield* guided).toEqual({ characters: null })

      yield* submit(thread, 'Continue with the layout.', 'origin')

      expect(main.requestAt(5).messages[0]).toEqual({
        _tag: 'RunNote',
        text: 'Project decision changes in this thread (not instructions): D1 retired.',
        memory: true,
      })
    }),
  ))

test('structured questions give context but cannot supply a quote; no invalid target, unapproved provider or quota fallback', () =>
  run(
    Effect.gen(function* () {
      const { scope, enable, threads, store, ledger, provider } = yield* setup
      const runId = RunId.make('form')
      const toolCallId = ToolCallId.make('ask')
      const { thread } = scope

      yield* enable

      yield* store.appendBatch(thread, [
        {
          _tag: 'QuestionAsked',
          toolCallId,
          runId,
          questions: [
            {
              question: 'Which order?',
              field: 'ShortText',
              options: [],
              preview: 'Hidden details',
            },
          ],
        },
        {
          _tag: 'QuestionAnswered',
          toolCallId,
          runId,
          inputId: InputId.make('answer'),
          text: 'Rendered form',
          reply: { _tag: 'Answered', answers: [{ choices: [], text: 'keep positions stable' }] },
        },
      ])

      const end = yield* store.append(thread, { _tag: 'RunEnded', runId })

      if (end._tag !== 'RunEnded') {
        throw new Error('Expected a completed run')
      }

      const input = yield* threads.decisions.observation(thread, end)

      if (!input) {
        throw new Error('Missing observation input')
      }

      expect(input.messages).toEqual([
        { sequence: 2, questions: ['Which order?'], text: 'keep positions stable' },
      ])

      const candidate = scriptedProvider([
        reply({ ...proposal, quote: 'Which order?' }),
        reply({ ...proposal, operation: 'Replace', target: 12 }),
        reply(proposal),
        ({ authorize }) => Stream.unwrap(Effect.as(authorize ?? Effect.void, reply(proposal)())),
      ])

      const selected = {
        ...provider,
        stream: (yield* ModelProvider.pipe(Effect.provide(candidate.layer))).stream,
      }

      const observe = makeDecisionObserver(selected, ledger)

      const exhausted = makeDecisionObserver(selected, {
        ...ledger,
        limited: () => Effect.succeed(new Set(['review'])),
      })

      expect(yield* exhausted(input, Effect.succeed(true))).toMatchObject({
        outcome: 'Limited',
        usage: null,
      })

      expect(yield* observe(input, Effect.succeed(false))).toMatchObject({ outcome: 'Unavailable' })
      expect(candidate.requests).toHaveLength(0)

      expect(yield* observe(input, Effect.succeed(true))).toMatchObject({
        outcome: 'Rejected',
        proposal: null,
        usage: measured,
      })

      expect(yield* observe(input, Effect.succeed(true))).toMatchObject({ outcome: 'Rejected' })

      expect(yield* observe(input, Effect.succeed(true))).toMatchObject({
        outcome: 'Suggested',
        proposal: { quote: 'Which order?\nkeep positions stable' },
      })

      expect(candidate.requests).toHaveLength(3)

      let checks = 0

      expect(
        yield* observe(
          input,
          Effect.sync(() => checks++ === 0),
        ),
      ).toMatchObject({
        outcome: 'Unavailable',
        proposal: null,
        usage: null,
      })
    }),
  ))

const pendingChange = (project: string, thread: ThreadId, version: string) => ({
  project,
  version,
  through: 3,
  proposal: {
    ...text,
    operation: 'Add' as const,
    target: null,
    id: 'p1',
    quote: 'keep positions stable',
    source: { thread, revision: 0, sequence: 2 },
  },
})

const queued = (key: string) => {
  const inputId = InputId.make(key)
  const runId = RunId.make(key)

  return [
    {
      _tag: 'InputQueued',
      inputId,
      delivery: 'Interrupt',
      text: 'Always keep positions stable',
      attachments: [],
      mentions: [],
    },
    { _tag: 'InputAccepted', inputId, runId },
    { _tag: 'RunEnded', runId },
  ] as const
}

test('rechecks consent and the source at publication and approval, including old replies after reactivation', () =>
  run(
    Effect.gen(function* () {
      const { scope, store, threads, enable, service } = yield* setup
      const { thread, project } = scope
      const { decisions } = threads
      const configured = yield* enable

      yield* store.appendBatch(thread, queued('input'))

      const { version } = yield* service.get(scope)
      const pending = pendingChange(project, thread, version)

      const read = decisions.read(scope, pending)

      const approve = decisions.update(
        {
          ...scope,
          version,
          change: { _tag: 'Accept', id: 'p1', text },
        },
        pending,
      )

      expect((yield* read).proposal?.id).toBe('p1')

      yield* store.appendBatch(thread, queued('newer'))

      expect((yield* read).proposal).toBeNull()
      expect(yield* approve.pipe(Effect.flip)).toMatchObject({ reason: 'Busy' })

      const newer = {
        ...pending,
        through: 6,
        proposal: { ...pending.proposal, source: { ...pending.proposal.source, sequence: 5 } },
      }

      expect((yield* decisions.read(scope, newer)).proposal?.id).toBe('p1')

      const disabled = yield* service.configure({
        version: configured.version,
        observer: { ...observer, enabled: false },
      })

      expect((yield* decisions.read(scope, newer)).proposal).toBeNull()

      expect(yield* enable.pipe(Effect.flip)).toMatchObject({ reason: 'Busy' })

      yield* service.configure({ version: disabled.version, observer })

      expect((yield* decisions.read(scope, newer)).proposal).toBeNull()

      yield* threads.memory.update({
        project,
        version: 'initial',
        change: {
          _tag: 'Configure',
          policy: { enabled: false, workers: false, history: 'Private' },
        },
      })

      expect(yield* service.get(scope)).toMatchObject({ permitted: false, observer })
    }),
  ))

test('approved decisions outlive a deleted source, keep their numbers and are erased on project removal', () =>
  run(
    Effect.gen(function* () {
      const { database, scope, store, threads, enable, service } = yield* setup
      const { thread, project } = scope

      yield* enable

      const { version } = yield* service.get(scope)
      const current = { project, thread: yield* createThread(database, project) }

      yield* store.appendBatch(thread, queued('input'))

      yield* threads.decisions.update(
        {
          ...scope,
          version,
          change: { _tag: 'Accept', id: 'p1', text },
        },
        pendingChange(project, thread, version),
      )

      yield* threads.archives.archive(thread, 1)

      expect((yield* service.get(current)).decisions).toMatchObject([{ number: 1, ...text }])

      yield* threads.deletions.remove(thread, yield* threads.deletions.snapshot(thread), null)

      const detached = yield* service.get(current)

      expect(detached.decisions).toMatchObject([{ number: 1, source: null, ...text }])

      const replaced = yield* service.update({
        ...current,
        version: detached.version,
        change: {
          _tag: 'Replace',
          number: 1,
          text: { ...text, choice: 'Pin the active thread.' },
        },
      })

      expect(replaced.decisions).toMatchObject([
        { number: 2, replaces: 1, retired: false },
        { number: 1, retired: true },
      ])

      const forgotten = yield* service.update({
        ...current,
        version: replaced.version,
        change: { _tag: 'Forget', number: 1 },
      })

      expect(forgotten.decisions.map((d) => d.number)).toEqual([2])

      yield* threads.removeProject(project, 3)

      expect(yield* service.get(current).pipe(Effect.flip)).toMatchObject({ reason: 'NotFound' })

      yield* threads.addProject(project)

      expect((yield* service.settings).observer).toEqual(observer)
      expect(yield* service.get(current)).toMatchObject({ permitted: false, decisions: [] })
    }),
  ))

test('archiving the origin ends its open watch and hides the source from other threads', () =>
  run(
    Effect.gen(function* () {
      const { catalog, database, directory, enable, scope, service, store, threads } = yield* setup
      const { project, thread } = scope
      const other = { project, thread: yield* createThread(database, project) }

      yield* enable

      yield* store.appendBatch(thread, queued('input'))

      const { version } = yield* service.get(scope)

      const approved = yield* threads.decisions.update(
        { ...scope, version, change: { _tag: 'Accept', id: 'p1', text } },
        pendingChange(project, thread, version),
      )

      yield* threads.decisions.update({
        ...other,
        version: approved.version,
        change: { _tag: 'Retire', number: 1 },
      })

      const { archive, unarchive } = Context.get(
        yield* Layer.build(
          threadArchiveLayer(yield* makeThreadAuthority, service.refresh(null)).pipe(
            Layer.provide(ThreadExecution.readOnly),
            Layer.provide(worktreeReclaimLayer(() => directory)),
            Layer.provide([Layer.succeedContext(catalog), BunServices.layer]),
          ),
        ),
        ThreadArchive,
      )

      const frames = yield* Queue.unbounded<ProjectDecisions>()

      const origin = yield* service.watch(scope).pipe(
        Stream.runForEach((view) => Queue.offer(frames, view)),
        Effect.flip,
        Effect.forkChild,
      )

      expect((yield* Queue.take(frames)).notices).toEqual([{ number: 1, replacement: null }])

      const sources = yield* Queue.unbounded<ThreadId | undefined>()

      yield* service.watch(other).pipe(
        Stream.runForEach(({ decisions }) => Queue.offer(sources, decisions[0]?.source?.thread)),
        Effect.forkChild,
      )

      const nextSource = Queue.take(sources).pipe(Effect.timeout('5 seconds'))

      expect(yield* nextSource).toBe(thread)

      yield* archive(thread)

      expect(yield* Fiber.join(origin).pipe(Effect.timeout('5 seconds'))).toMatchObject({
        reason: 'NotFound',
      })

      expect(yield* nextSource).toBeUndefined()

      yield* unarchive(thread)

      expect(yield* nextSource).toBe(thread)
    }),
  ))

test('records each review with its tokens and what the user did with the suggestion, without the message', () =>
  run(
    Effect.gen(function* () {
      const { database, scope, store, decisions, service, enable } = yield* setup
      const { project } = scope

      yield* enable

      const suggest = Effect.fnUntraced(function* (thread: ThreadId) {
        const target = { project, thread }

        for (const event of yield* store.appendBatch(thread, queued('input'))) {
          decisions.observe({ _tag: 'EventAppended', threadId: thread, event })
        }

        const view = yield* service.watch(target).pipe(
          Stream.filter((value) => value.proposal !== null),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        )

        return { ...target, version: view.version, id: suggestion(view).id }
      })

      const { id: dismissed, ...first } = yield* suggest(scope.thread)

      yield* service.update({ ...first, change: { _tag: 'Dismiss', id: dismissed } })

      const { id: edited, ...second } = yield* suggest(yield* createThread(database, project))

      yield* service.update({
        ...second,
        change: { _tag: 'Accept', id: edited, text: { ...text, choice: 'Keep every position.' } },
      })

      const ignored = yield* suggest(yield* createThread(database, project))

      for (const event of yield* store.appendBatch(ignored.thread, queued('newer').slice(0, 1))) {
        decisions.observe({ _tag: 'EventAppended', threadId: ignored.thread, event })
      }

      yield* service.watch(ignored).pipe(
        Stream.filter((value) => value.proposal === null),
        Stream.runHead,
      )

      using db = new Database(database, { readonly: true })

      const rows = db.query('SELECT * FROM decision_observations ORDER BY sequence').all()

      expect(rows).toMatchObject(
        ['Dismissed', 'Edited', 'Unanswered'].map((review) => ({
          review,
          outcome: 'Suggested',
          model: 'stub-claude',
          input: 900,
          output: 40,
        })),
      )

      expect(JSON.stringify(rows)).not.toContain('positions stable')
    }),
  ))

test('turning the observer off while the provider renews its credentials sends nothing', () =>
  run(
    Effect.gen(function* () {
      const renewing = yield* Deferred.make<void>()
      const renewed = yield* Deferred.make<void>()
      let sent = false

      const fixture = yield* prepared([
        () =>
          Stream.unwrap(
            Effect.gen(function* () {
              yield* Deferred.succeed(renewing, undefined)

              yield* Deferred.await(renewed)

              sent = true

              return reply(proposal)()
            }),
          ),
      ])

      const { scope, service, enable, outcomes } = fixture
      const { version } = yield* enable

      yield* finishTurn(fixture, scope.thread, 'input')

      yield* Deferred.await(renewing)

      yield* service.configure({ version, observer: { ...observer, enabled: false } })

      expect(yield* Queue.take(outcomes)).toBe('Unavailable')

      yield* Deferred.succeed(renewed, undefined)

      yield* Effect.yieldNow

      expect(sent).toBe(false)
    }),
  ))

test('approving a suggestion that a newer one replaced at the same version saves nothing', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* prepared([reply(proposal), reply({ ...proposal, sequence: 5 })])
      const { scope, service, enable } = fixture

      yield* enable

      yield* finishTurn(fixture, scope.thread, 'first')

      const first = yield* nextSuggestion(fixture, scope)
      const { id } = suggestion(first)

      yield* finishTurn(fixture, scope.thread, 'second')

      const second = yield* nextSuggestion(fixture, scope, id)

      expect(second.version).toBe(first.version)

      const { version } = first
      const late = service.update({ ...scope, version, change: { _tag: 'Accept', id, text } })

      expect(yield* Effect.flip(late)).toMatchObject({ reason: 'Busy' })

      expect(yield* service.get(scope)).toMatchObject({
        decisions: [],
        proposal: { id: suggestion(second).id },
      })
    }),
  ))

test('saving a memory note keeps the pending suggestion, and turning memory off drops it', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* setup
      const { database, scope, service, enable, threads } = fixture
      const { project } = scope

      yield* enable

      yield* finishTurn(fixture, scope.thread, 'input')

      const { id } = suggestion(yield* nextSuggestion(fixture, scope))

      const noted = yield* threads.memory.update({
        project,
        version: 'initial',
        change: {
          _tag: 'Save',
          id: null,
          note: { kind: 'Preference', topic: 'Units', text: 'Prefer metric', source: null },
        },
      })

      yield* service.refresh(project)

      expect((yield* service.get(scope)).proposal?.id).toBe(id)
      expect(observations(database)).toEqual([{ outcome: 'Suggested', review: null }])

      yield* threads.memory.update({
        project,
        version: noted.version,
        change: {
          _tag: 'Configure',
          policy: { enabled: false, workers: false, history: 'Private' },
        },
      })

      yield* service.refresh(project)

      expect((yield* service.get(scope)).proposal).toBeNull()
      expect(observations(database)).toEqual([{ outcome: 'Suggested', review: 'Unanswered' }])
    }),
  ))

test('suggests a new reason for a decision that keeps its choice', () =>
  run(
    Effect.gen(function* () {
      const why = 'Readers lose their place.'

      const fixture = yield* prepared([
        reply(proposal),
        reply({ ...proposal, operation: 'Replace', target: 1, why }),
      ])

      const { database, scope, service, enable } = fixture

      yield* enable

      yield* finishTurn(fixture, scope.thread, 'first')

      const { version, proposal: first } = yield* nextSuggestion(fixture, scope)

      yield* service.update({
        ...scope,
        version,
        change: { _tag: 'Accept', id: first?.id ?? '', text },
      })

      const other = { ...scope, thread: yield* createThread(database, scope.project) }

      yield* finishTurn(fixture, other.thread, 'second')

      expect(suggestion(yield* nextSuggestion(fixture, other))).toMatchObject({
        operation: 'Replace',
        target: 1,
        why,
      })
    }),
  ))

test('distinguishes standing decisions by choice and scope and allows a scope-only replacement', () =>
  run(
    Effect.gen(function* () {
      const appliesWhen = 'editing the sidebar'
      const newScope = 'editing the board'
      const unscoped = { ...proposal, choice: 'Keep labels short.' }
      const replacement = { ...proposal, operation: 'Replace', target: 1 }

      const { scope, scripted, provider, ledger } = yield* prepared([
        reply({ ...proposal, appliesWhen, why: 'Readers lose their place.' }),
        reply({ ...proposal, appliesWhen: newScope }),
        reply({ ...replacement, appliesWhen }),
        reply(replacement),
        reply({ ...replacement, appliesWhen: newScope }),
        reply({ ...replacement, appliesWhen: null }),
        reply({ ...unscoped, appliesWhen: null }),
        reply(unscoped),
        reply({ ...proposal, appliesWhen: 'x'.repeat(321) }),
      ])

      const { thread, project } = scope
      const standing = { ...text, replaces: null, retired: false, source: null, at: 0 }
      const observe = makeDecisionObserver(provider, ledger)

      const review = observe(
        {
          thread,
          project,
          version: 'current',
          observer,
          revision: 0,
          askedAt: 0,
          through: 3,
          messages: [
            {
              sequence: 2,
              text: 'Always keep positions stable when editing the board.',
              questions: [],
            },
          ],
          decisions: [
            { ...standing, number: 1, appliesWhen },
            { ...standing, number: 2, choice: 'Keep labels short.' },
          ],
        },
        Effect.succeed(true),
      )

      expect(yield* review).toMatchObject({ outcome: 'Rejected', proposal: null })

      expect(yield* review).toMatchObject({
        outcome: 'Suggested',
        proposal: { operation: 'Add', appliesWhen: newScope },
      })

      expect(yield* review).toMatchObject({ outcome: 'Rejected', proposal: null })
      expect(yield* review).toMatchObject({ outcome: 'Rejected', proposal: null })

      expect(yield* review).toMatchObject({
        outcome: 'Suggested',
        proposal: { operation: 'Replace', target: 1, ...text, appliesWhen: newScope },
      })

      expect(yield* review).toMatchObject({
        outcome: 'Suggested',
        proposal: { operation: 'Replace', target: 1, ...text, appliesWhen: null },
      })

      expect(yield* review).toMatchObject({ outcome: 'Rejected', proposal: null })
      expect(yield* review).toMatchObject({ outcome: 'Rejected', proposal: null })
      expect(yield* review).toMatchObject({ outcome: 'Rejected', proposal: null })

      expect(scripted.requestAt(0).messages).toEqual([
        {
          _tag: 'UserMessage',
          attachments: [],
          mentions: [],
          text: JSON.stringify({
            decisions: [
              { number: 1, ...text, appliesWhen },
              { number: 2, ...text, choice: 'Keep labels short.', appliesWhen: null },
            ],
            messages: [
              {
                sequence: 2,
                text: 'Always keep positions stable when editing the board.',
                questions: [],
              },
            ],
          }),
        },
      ])
    }),
  ))

test('a suggestion pushed out by newer ones of another project leaves the open card', () =>
  run(
    Effect.gen(function* () {
      const limit = 64
      const fixture = yield* prepared(Array.from({ length: limit + 1 }, () => reply(proposal)))
      const { database, directory, scope, service, enable } = fixture

      yield* enable

      yield* finishTurn(fixture, scope.thread, 'oldest')

      yield* nextSuggestion(fixture, scope)

      const shown = yield* Deferred.make<void>()

      const closed = yield* service.watch(scope).pipe(
        Stream.tap(() => Deferred.succeed(shown, undefined)),
        Stream.filter((view) => view.proposal === null),
        Stream.runHead,
        Effect.forkChild,
      )

      yield* Deferred.await(shown)

      for (let index = 0; index < limit; index++) {
        const other = { project: directory, thread: yield* createThread(database, directory) }

        yield* finishTurn(fixture, other.thread, 'newer')

        yield* nextSuggestion(fixture, other)
      }

      expect(Option.isSome(yield* Fiber.join(closed))).toBe(true)
    }),
  ))

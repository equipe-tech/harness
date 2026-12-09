import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { InputId } from '@harness/contracts/ids'
import type { SubmittedMention } from '@harness/contracts/mention'
import { Deferred, Effect, Option, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { selection, setup } from './attachments.fixture.ts'
import { git, readCheckout } from './git-checkout.ts'

const commit = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit']

const skillFile = (name: string, description?: string, ...fields: ReadonlyArray<string>) =>
  [
    '---',
    `name: ${name}`,
    ...(description ? [`description: ${description}`] : []),
    ...fields,
    '---',
    'Body',
  ].join('\n')

const location = (root: string, entry: string) => join(root, '.agents', 'skills', entry, 'SKILL.md')

const oversized = skillFile('oversized', 'x'.repeat(16 * 1024))

const skill = (source: 'Project' | 'Personal', name = 'testing'): SubmittedMention => ({
  start: 4,
  end: 4 + name.length + 1,
  target: { _tag: 'Skill', name, source },
})

const scenario = Effect.gen(function* () {
  const requested = yield* Deferred.make<ModelRequest>()

  const { fs, rpc, store, threads, id, directory, home } = yield* setup((request) =>
    Stream.fromEffect(Deferred.succeed(requested, request)).pipe(
      Stream.drain,
      Stream.concat(Stream.make(assistantText('Done.'), responseEnded())),
    ),
  )

  const write = (root: string, entry: string, content: string) =>
    Effect.andThen(
      fs.makeDirectory(join(root, '.agents', 'skills', entry), { recursive: true }),
      fs.writeFileString(join(root, '.agents', 'skills', entry, 'SKILL.md'), content),
    )

  yield* git(directory, ['init', '--quiet', '--initial-branch=main'])

  yield* git(directory, [...commit, '--quiet', '--allow-empty', '--message', 'Start'])

  yield* git(directory, ['switch', '--quiet', '--create', 'skills'])

  yield* write(directory, 'review', skillFile('review', 'Review a change'))

  yield* write(directory, 'oversized', oversized)

  yield* git(directory, ['add', '.agents/skills'])

  yield* git(directory, [...commit, '--quiet', '--message', 'Add review'])

  yield* git(directory, ['switch', '--quiet', 'main'])

  yield* Effect.all([
    write(directory, 'testing', skillFile('testing', 'Choose test layers')),
    write(directory, 'testing-copy', skillFile('testing', 'A second testing skill')),
    write(directory, 'broken', skillFile('broken')),
    write(directory, 'spaced', skillFile('Run this now', 'Not a skill name')),
    write(directory, 'oversized', oversized),
    write(home, 'unslop', skillFile('unslop', 'Cut AI tells')),
    write(home, 'testing', skillFile('testing', 'Personal testing')),
    write(
      home,
      'manual',
      skillFile('manual', 'Only on <request>', 'disable-model-invocation: true'),
    ),
  ])

  const text = 'Run /testing on the reopen path'
  const path = join(directory, '.agents', 'skills', 'testing', 'SKILL.md')
  const request = { id, inputId: InputId.make('skilled'), text, mentions: [skill('Project')] }

  const create = {
    ...selection,
    project: directory,
    checkout: { _tag: 'Current' as const },
    inputId: InputId.make('new-skilled'),
    text,
    mentions: [skill('Project')],
  }

  const listed = yield* rpc.ListSkills({ scope: { _tag: 'Thread', id } })

  const onBranch = yield* Effect.all(
    [
      { _tag: 'Branch' as const, branch: 'skills' },
      { _tag: 'NewWorktree' as const, base: 'skills' },
    ].map((checkout) =>
      rpc.ListSkills({ scope: { _tag: 'NewChat', project: directory, checkout } }),
    ),
  )

  const switchRejected = yield* rpc
    .CreateThread({
      ...create,
      inputId: InputId.make('switch-skilled'),
      checkout: { _tag: 'Branch', branch: 'skills' },
    })
    .pipe(Effect.flip)

  const branchAfterRejection = (yield* readCheckout(directory).pipe(
    Effect.provide(BunServices.layer),
  )).branch

  const rejected = yield* Effect.all({
    unknown: rpc
      .SubmitThreadInput({
        ...request,
        text: 'Run /missing now',
        mentions: [skill('Project', 'missing')],
      })
      .pipe(Effect.flip),
    otherSource: rpc
      .SubmitThreadInput({
        ...request,
        text: 'Run /unslop now',
        mentions: [skill('Project', 'unslop')],
      })
      .pipe(Effect.flip),
    creation: rpc
      .CreateThread({
        ...create,
        text: 'Run /missing now',
        mentions: [skill('Project', 'missing')],
      })
      .pipe(Effect.flip),
  })

  const before = yield* store.read(id)
  const noThread = yield* threads.createdBy(create.inputId)
  const receipt = yield* rpc.SubmitThreadInput(request)

  const sent = yield* Deferred.await(requested)

  const sourceRetry = yield* rpc
    .SubmitThreadInput({ ...request, mentions: [skill('Personal')] })
    .pipe(Effect.flip)

  const reviewText = 'Run /review on it'

  const worktreeThread = yield* rpc.CreateThread({
    ...create,
    inputId: InputId.make('worktree-skilled'),
    checkout: { _tag: 'NewWorktree', base: 'skills' },
    text: reviewText,
    mentions: [skill('Project', 'review')],
  })

  const { cwd: worktree, systemPrompt } = Option.getOrThrow(yield* threads.find(worktreeThread))

  const currentThread = yield* rpc.CreateThread({
    ...create,
    inputId: InputId.make('current-catalog'),
    text: 'Hello',
    mentions: [],
  })

  const currentPrompt = Option.getOrThrow(yield* threads.find(currentThread)).systemPrompt

  const manualThread = yield* rpc.CreateThread({
    ...create,
    inputId: InputId.make('manual-skilled'),
    text: 'Run /manual now',
    mentions: [skill('Personal', 'manual')],
  })

  const manualHistory = yield* store.read(manualThread)

  yield* fs.remove(join(directory, '.agents'), { recursive: true })

  return {
    listed,
    rejected,
    before,
    noThread,
    receipt,
    sent,
    retried: yield* rpc.SubmitThreadInput(request),
    history: yield* store.read(id),
    path,
    onBranch,
    switchRejected,
    branchAfterRejection,
    sourceRetry,
    worktree,
    systemPrompt,
    currentPrompt,
    manualHistory,
    home,
    worktreeHistory: yield* store.read(worktreeThread),
  }
}).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds'))

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await Effect.runPromise(scenario)
})

test('lists the valid skills of the thread directory and of the user, first directory per name', () => {
  expect(observed.listed).toEqual([
    { name: 'testing', description: 'Choose test layers', source: 'Project' },
    { name: 'manual', description: 'Only on <request>', source: 'Personal' },
    { name: 'testing', description: 'Personal testing', source: 'Personal' },
    { name: 'unslop', description: 'Cut AI tells', source: 'Personal' },
  ])
})

test('lists the project skills of the chosen branch or worktree base without switching', () => {
  const fromBranch = [
    { name: 'review', description: 'Review a change', source: 'Project' as const },
    { name: 'manual', description: 'Only on <request>', source: 'Personal' as const },
    { name: 'testing', description: 'Personal testing', source: 'Personal' as const },
    { name: 'unslop', description: 'Cut AI tells', source: 'Personal' as const },
  ]

  expect(observed.onBranch).toEqual([fromBranch, fromBranch])
})

test('rejects a skill that the chosen branch lacks before it switches the project', () => {
  expect(observed.switchRejected.reason).toBe('InvalidInput')
  expect(observed.branchAfterRejection).toBe('main')
})

test('stores the skill path inside the new worktree for a skill that only its base has', () => {
  const { worktree, worktreeHistory } = observed

  expect(worktreeHistory.filter(({ _tag }) => _tag === 'InputQueued')).toMatchObject([
    {
      mentions: [
        {
          target: {
            _tag: 'Skill',
            name: 'review',
            source: 'Project',
            path: join(worktree, '.agents', 'skills', 'review', 'SKILL.md'),
          },
        },
      ],
    },
  ])
})

test('lists the model-invocable skills of a new thread with their locations in its system prompt', () => {
  const { systemPrompt, worktree, home } = observed

  expect(
    systemPrompt.endsWith(
      [
        'The following skills provide specialized instructions for specific tasks.',
        "Use the read tool to load a skill's file when the task matches its description.",
        "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
        '',
        '<available_skills>',
        '  <skill>',
        '    <name>review</name>',
        '    <description>Review a change</description>',
        `    <location>${location(worktree, 'review')}</location>`,
        '  </skill>',
        '  <skill>',
        '    <name>testing</name>',
        '    <description>Personal testing</description>',
        `    <location>${location(home, 'testing')}</location>`,
        '  </skill>',
        '  <skill>',
        '    <name>unslop</name>',
        '    <description>Cut AI tells</description>',
        `    <location>${location(home, 'unslop')}</location>`,
        '  </skill>',
        '</available_skills>',
      ].join('\n'),
    ),
  ).toBe(true)
})

test('lists a project skill instead of a personal skill with the same name', () => {
  const { currentPrompt, path, home } = observed

  expect(currentPrompt).toContain(`<location>${path}</location>`)
  expect(currentPrompt).not.toContain(join(home, '.agents', 'skills', 'testing'))
})

test('stores the path of a mentioned skill that the catalog leaves out', () => {
  const { currentPrompt, manualHistory, home } = observed

  expect(currentPrompt).not.toContain('<name>manual</name>')

  expect(manualHistory.filter(({ _tag }) => _tag === 'InputQueued')).toMatchObject([
    {
      mentions: [
        {
          target: {
            _tag: 'Skill',
            name: 'manual',
            source: 'Personal',
            path: location(home, 'manual'),
          },
        },
      ],
    },
  ])
})

test('rejects a retry of a saved input that changes only the skill source', () => {
  expect(observed.sourceRetry.reason).toBe('InvalidInput')
})

test('rejects a skill that its source does not have before it records input or a thread', () => {
  const { rejected, before, noThread } = observed

  expect(Object.values(rejected).map(({ reason }) => reason)).toEqual([
    'InvalidInput',
    'InvalidInput',
    'InvalidInput',
  ])

  expect(before).toEqual([])
  expect(Option.isNone(noThread)).toBe(true)
})

test('stores the resolved skill path and tells the model to read it', () => {
  const { history, sent, path } = observed

  expect(history.filter(({ _tag }) => _tag === 'InputQueued')).toMatchObject([
    { mentions: [{ target: { _tag: 'Skill', name: 'testing', source: 'Project', path } }] },
  ])

  expect(sent.messages[0]).toMatchObject({
    _tag: 'UserMessage',
    text: `Run /testing on the reopen path\n\n["/testing" is the skill at "${path}". Read that file and follow it.]`,
  })
})

test('returns the saved receipt for a retry after the skill directory disappears', () => {
  expect(observed.receipt).toBe(InputId.make('skilled'))
  expect(observed.retried).toBe(InputId.make('skilled'))
})

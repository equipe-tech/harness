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

const skillFile = (name: string, description?: string) =>
  [
    '---',
    `name: ${name}`,
    ...(description ? [`description: ${description}`] : []),
    '---',
    'Body',
  ].join('\n')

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

  yield* Effect.all([
    write(directory, 'testing', skillFile('testing', 'Choose test layers')),
    write(directory, 'broken', skillFile('broken')),
    write(directory, 'spaced', skillFile('Run this now', 'Not a skill name')),
    write(home, 'unslop', skillFile('unslop', 'Cut AI tells')),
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

  const rejected = yield* Effect.all({
    unknown: rpc
      .SubmitThreadInput({
        ...request,
        text: 'Run /missing now',
        mentions: [skill('Project', 'missing')],
      })
      .pipe(Effect.flip),
    otherSource: rpc
      .SubmitThreadInput({ ...request, mentions: [skill('Personal')] })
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
  }
}).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.timeout('30 seconds'))

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await Effect.runPromise(scenario)
})

test('lists the valid skills of the thread directory and of the user', () => {
  expect(observed.listed).toEqual([
    { name: 'testing', description: 'Choose test layers', source: 'Project' },
    { name: 'unslop', description: 'Cut AI tells', source: 'Personal' },
  ])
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

import { expect, test } from 'bun:test'

import { EnvironmentId, InputId, ThreadId } from '@harness/contracts/ids'
import { Effect, Option, Stream } from 'effect'

import { threadDetail } from '../../server/src/thread-detail.fixture.ts'
import { projectIntent, projectRequest, projectState } from './node-project-thread.ts'
import { watchedConfirmation } from './node-projects.ts'

const draft = {
  environmentId: EnvironmentId.make('11111111-1111-4111-8111-111111111111'),
  project: '/work',
  remoteProject: { owner: 'team', name: 'atlas' },
  model: 'fixture',
  thinking: 'low',
  speed: 'standard',
  text: 'Review the changes',
}

test.each([
  ['node', { environmentId: EnvironmentId.make('22222222-2222-4222-8222-222222222222') }],
  ['checkout', { project: '/another/atlas' }],
  ['repository', { remoteProject: { owner: 'other', name: 'atlas' } }],
  ['model', { model: 'another' }],
  ['message', { text: 'Edit the changes' }],
] as const)('a retry cannot change the %s under the same input ID', (_, change) => {
  const { inputId } = Effect.runSync(projectIntent(draft))
  const retry = projectRequest({ inputId, draft: { ...draft, ...change } })

  expect(Effect.runSync(Effect.flip(retry)).reason).toBe('InvalidInput')
})

const target = projectIntent(draft).pipe(Effect.flatMap(projectRequest))
const id = threadDetail.id

test('a background start reports reservation or checkout failure, not acceptance', () => {
  const selected = Effect.runSync(target)
  const startup = { request: selected.request, revision: 0 }
  const pending = { ...threadDetail, starting: true, status: 'Running', startup } as const

  expect(projectState(selected, id, pending).acceptance).toBe('Reserved')

  expect(
    projectState(selected, id, {
      ...pending,
      status: 'Failed',
      startup: { ...startup, failure: 'RemoteMissing' },
    }),
  ).toMatchObject({ acceptance: 'Failed', reason: 'RemoteMissing' })

  expect(
    projectState(selected, id, {
      ...pending,
      startup: { ...startup, request: { ...startup.request, model: 'other' } },
    }).acceptance,
  ).toBe('Unknown')
})

test('only the matching committed user message confirms input, independently of run success', () => {
  const selected = Effect.runSync(target)

  const message = {
    _tag: 'Message',
    role: 'User',
    inputId: selected.request.inputId,
    text: 'Review the changes',
    sequence: 1,
    sentAt: null,
  } as const

  expect(
    projectState(selected, id, {
      ...threadDetail,
      timeline: [
        { ...message, queued: true },
        { ...message, role: 'Assistant' },
        { ...message, inputId: InputId.make('unrelated') },
        { ...message, text: 'Different message' },
      ],
    }).acceptance,
  ).toBe('Unknown')

  const saved = { ...threadDetail, status: 'Failed', sequence: 1, timeline: [message] } as const

  expect(projectState(selected, ThreadId.make('different'), saved).acceptance).toBe('Unknown')
  expect(projectState(selected, id, { ...saved, project: '/other' }).acceptance).toBe('Accepted')

  expect(projectState(selected, id, saved)).toMatchObject({
    acceptance: 'Accepted',
    status: 'Failed',
  })
})

test('a queued frame cannot end confirmation before the matching first input is accepted', async () => {
  const selected = Effect.runSync(target)
  const { inputId, text } = selected.request

  const message = {
    _tag: 'Message',
    role: 'User',
    inputId,
    text,
    sequence: 1,
    sentAt: null,
  } as const

  const result = await Effect.runPromise(
    watchedConfirmation(selected, id, () =>
      Stream.make(
        { ...threadDetail, timeline: [{ ...message, queued: true }] },
        { ...threadDetail, timeline: [message], retrying: true as const },
        { ...threadDetail, timeline: [message], sequence: 2 },
      ),
    ),
  )

  expect(Option.getOrThrow(result)).toMatchObject({ acceptance: 'Accepted', sequence: 2 })
})

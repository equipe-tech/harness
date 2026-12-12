import { expect, test } from 'bun:test'

import { Schema } from 'effect'

import { CreateThread, ModelChoice, SubmitThreadInput, ThreadFrame } from './workspace-rpc.ts'

test('read metadata identifies a saved thread detail and cannot change the run state', () => {
  const accepts = Schema.is(ThreadFrame)
  const frame = { _tag: 'Metadata', id: 'thread', sequence: 3, status: 'Idle' }

  expect(accepts(frame)).toBe(true)
  expect(accepts({ ...frame, status: 'Done' })).toBe(true)
  expect(accepts({ ...frame, status: 'Running' })).toBe(false)
  expect(accepts({ ...frame, sequence: 0 })).toBe(false)
  expect(accepts({ ...frame, id: '' })).toBe(false)
})

test('reads a model choice from a server that sends no context window', () => {
  const choice = {
    id: 'sol',
    name: 'Sol',
    provider: 'Codex',
    thinkingLevels: ['low'],
    speeds: ['standard'],
  } as const

  expect(Schema.decodeUnknownSync(ModelChoice)(choice)).toEqual(choice)
})

const attachmentId = 'a'.repeat(64)

const submission = { id: 'thread', inputId: 'input' }

const creation = {
  inputId: 'input',
  project: '/work/harness',
  checkout: { _tag: 'Current' },
  model: 'sol',
  thinking: 'low',
  speed: 'standard',
}

test.each([
  ['SubmitThreadInput', SubmitThreadInput, submission],
  ['CreateThread', CreateThread, creation],
] as const)('%s accepts blank text only beside an attachment', (_, schema, fields) => {
  const accepts = Schema.is(schema)

  expect(accepts({ ...fields, text: ' \n', attachmentIds: [attachmentId] })).toBe(true)
  expect(accepts({ ...fields, text: ' \n', attachmentIds: [] })).toBe(false)
  expect(accepts({ ...fields, text: '' })).toBe(false)

  expect(accepts({ ...fields, text: 'x'.repeat(10_001), attachmentIds: [attachmentId] })).toBe(
    false,
  )
})

test('accepts a continuation only without content', () => {
  const accepts = Schema.is(SubmitThreadInput)
  const continuation = { ...submission, text: '', continuation: true }

  expect(accepts(continuation)).toBe(true)
  expect(accepts({ ...continuation, attachmentIds: [attachmentId] })).toBe(false)
  expect(accepts({ ...continuation, text: 'Continue.' })).toBe(false)
})

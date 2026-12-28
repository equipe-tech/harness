import { expect, test } from 'bun:test'

import { InputId, NoticeId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'

import { sequenced } from './thread-events.test-utils.ts'
import { initialRunInput } from './thread-projections.ts'

const lead = ThreadId.make('lead')
const runId = RunId.make('changed')
const check = InputId.make('check')

const request = (inputId: InputId): ThreadEventData => ({
  _tag: 'InputQueued',
  inputId,
  text: 'Check.',
  origin: { thread: lead, request: inputId, kind: 'Request' },
  delivery: 'FollowUp',
  attachments: [],
  mentions: [],
})

test('a request from before an account change stays held after a notice, until new input arrives', () => {
  const held: ReadonlyArray<ThreadEventData> = [
    request(check),
    { _tag: 'ProviderAccountChanged', runId },
    {
      _tag: 'RunEnded',
      runId,
      failure: { reason: 'AccountChanged', message: 'The account changed.' },
    },
    { _tag: 'ThreadNoticeQueued', notice: NoticeId.make('hold'), source: lead, text: 'Hold.' },
  ]

  const admitted = (events: ReadonlyArray<ThreadEventData>) =>
    initialRunInput(sequenced(events), { agent: [check] }).map(({ inputId }) => inputId)

  expect(admitted(held)).toEqual([])
  expect(admitted([...held, request(InputId.make('next'))])).toEqual([check])
})

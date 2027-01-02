import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import type { Mention } from '@harness/contracts/mention'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'

import { emptyMessage } from './message-draft.ts'
import type { MessageDraft } from './message-draft.ts'
import { steppedPrompt } from './prompt-history.ts'

const helper: ThreadSummary = {
  id: ThreadId.make('thread-helper'),
  project: '/work/harness',
  projectName: 'harness',
  title: 'Helper',
  provider: 'Claude',
  status: 'Idle',
  lastActivityAt: null,
}

const sent = (sequence: number, text: string, mentions: ReadonlyArray<Mention> = []) =>
  ({ _tag: 'Message', sequence, role: 'User', text, mentions, sentAt: null }) as const

const reply = (sequence: number) =>
  ({ _tag: 'Message', sequence, role: 'Assistant', text: 'Done.', sentAt: null }) as const

const thread = (...timeline: ThreadDetail['timeline']) => ({ timeline })

const blank: Parameters<typeof steppedPrompt>[0] = {
  message: emptyMessage,
  images: [],
  recall: null,
  sending: false,
}

const plain = (text: string): MessageDraft => ({ text, mentions: [] })

const at = (start: number) => ({ start, end: start })

const placedAt = (sequence: number, offset: number) => ({
  sequence,
  caret: at(offset),
  placed: at(offset),
})

test('recalls the newest user message with its file, skill, and worker chips, without its images', () => {
  const text = 'Check @src/a.ts with /review and @Helper and @Gone see shot.png now'

  const history = thread(
    sent(1, 'Older'),
    reply(2),
    sent(3, text, [
      { start: 6, end: 15, target: { _tag: 'File', path: 'src/a.ts' } },
      {
        start: 21,
        end: 28,
        target: { _tag: 'Skill', name: 'review', source: 'Project', path: '/work/SKILL.md' },
      },
      { start: 33, end: 40, target: { _tag: 'Worker', thread: helper.id } },
      { start: 45, end: 50, target: { _tag: 'Worker', thread: ThreadId.make('thread-gone') } },
      {
        start: 55,
        end: 63,
        target: { _tag: 'Image', attachmentId: AttachmentId.make('a'.repeat(64)) },
      },
    ]),
    reply(4),
  )

  expect(steppedPrompt(blank, history, [helper], 'Previous')).toEqual({
    message: {
      text: 'Check @src/a.ts with /review and @Helper and @Gone see  now',
      mentions: [
        { start: 6, end: 15, target: { _tag: 'File', path: 'src/a.ts' } },
        { start: 21, end: 28, target: { _tag: 'Skill', name: 'review', source: 'Project' } },
        { start: 33, end: 40, target: { _tag: 'Worker', thread: helper.id, provider: 'Claude' } },
      ],
    },
    recall: placedAt(3, 59),
  })
})

test('recalls the thread, group and citation chips of a sent message', () => {
  const citation = {
    thread: ThreadId.make('plan'),
    reply: 4,
    text: 'the whole passage',
    comment: 'why?',
    start: 0,
    end: 17,
    prefix: '',
    suffix: '',
  }

  const mentions = [
    { start: 0, end: 5, target: { _tag: 'Thread' as const, thread: ThreadId.make('plan') } },
    { start: 6, end: 11, target: { _tag: 'Group' as const, group: 'ship' } },
    { start: 12, end: 16, target: { _tag: 'Citation' as const, citation } },
  ]

  expect(
    steppedPrompt(blank, thread(sent(1, '@Plan @Ship why?', mentions)), [], 'Previous')?.message,
  ).toEqual({ text: '@Plan @Ship why?', mentions })
})

test('recalls the file and terminal citations of a sent message', () => {
  const lines = { startLine: 2, endLine: 3 }
  const text = 'a.ts L2 to L3 Terminal 1 lines 2-3'

  const mentions = [
    {
      start: 0,
      end: 13,
      target: {
        _tag: 'FileCitation' as const,
        citation: { path: 'src/a.ts', ...lines, text: 'b\nc', comment: 'why?' },
      },
    },
    {
      start: 14,
      end: 34,
      target: {
        _tag: 'TerminalCitation' as const,
        citation: { terminal: 'first', name: 'Terminal 1', ...lines, text: '$ ls\na.ts' },
      },
    },
  ]

  expect(steppedPrompt(blank, thread(sent(1, text, mentions)), [], 'Previous')?.message).toEqual({
    text,
    mentions,
  })
})

test('steps back to older messages and forward again to the empty draft', () => {
  const history = thread(
    sent(1, 'one'),
    sent(2, 'two'),
    sent(3, 'two'),
    sent(4, 'pic.png', [
      {
        start: 0,
        end: 7,
        target: { _tag: 'Image', attachmentId: AttachmentId.make('b'.repeat(64)) },
      },
    ]),
  )

  const step = (draft: Pick<typeof blank, 'message' | 'recall'>, previous: boolean) =>
    steppedPrompt({ ...blank, ...draft }, history, [], previous ? 'Previous' : 'Next')

  const newest = step(blank, true)
  const oldest = newest && step(newest, true)

  expect([step(blank, false), newest, oldest]).toEqual([
    undefined,
    { message: plain('two'), recall: placedAt(3, 3) },
    { message: plain('one'), recall: placedAt(1, 3) },
  ])

  const back = oldest && step(oldest, false)

  expect([oldest && step(oldest, true), back, back && step(back, false)]).toEqual([
    undefined,
    { message: plain('two'), recall: placedAt(2, 3) },
    { message: emptyMessage, recall: null },
  ])
})

test('steps from the edge of a recalled message or where the recall left the caret, never after an edit', () => {
  const history = thread(sent(1, 'older'), sent(2, 'first line\nsecond line'))
  const shown = { ...blank, message: plain('first line\nsecond line') }
  const moved = (caret: { start: number; end: number }) => ({ sequence: 2, caret, placed: at(22) })

  expect([
    steppedPrompt({ ...shown, recall: moved(at(4)) }, history, [], 'Previous'),
    steppedPrompt({ ...shown, recall: moved(at(4)) }, history, [], 'Next'),
    steppedPrompt({ ...shown, recall: moved({ start: 0, end: 4 }) }, history, [], 'Previous'),
    steppedPrompt(
      { ...shown, message: plain('first line\nsecond line!'), recall: placedAt(2, 22) },
      history,
      [],
      'Previous',
    ),
    steppedPrompt({ ...blank, message: plain('typed') }, history, [], 'Previous'),
    steppedPrompt({ ...blank, images: [{}] }, history, [], 'Previous'),
    steppedPrompt({ ...blank, sending: true }, history, [], 'Previous'),
  ]).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, undefined])

  expect([
    steppedPrompt({ ...shown, recall: placedAt(2, 22) }, history, [], 'Previous'),
    steppedPrompt({ ...shown, recall: moved(at(0)) }, history, [], 'Previous'),
    steppedPrompt({ ...shown, recall: moved(at(22)) }, history, [], 'Next'),
  ]).toEqual([
    { message: plain('older'), recall: placedAt(1, 5) },
    { message: plain('older'), recall: placedAt(1, 5) },
    { message: emptyMessage, recall: null },
  ])
})

test('keeps stepping from the recalled message after a newer prompt arrives', () => {
  const recalled = { ...blank, message: plain('two'), recall: placedAt(2, 3) }
  const grown = thread(sent(1, 'one'), sent(2, 'two'), sent(3, 'three'))

  expect([
    steppedPrompt(recalled, grown, [], 'Previous'),
    steppedPrompt(recalled, grown, [], 'Next'),
  ]).toEqual([
    { message: plain('one'), recall: placedAt(1, 3) },
    { message: plain('three'), recall: placedAt(3, 5) },
  ])
})

test('recalls the old label of a gone worker without a reference inside it', () => {
  const text = 'Ask @Fix [[[group:ship]] now'

  const history = thread(
    sent(1, text, [
      { start: 4, end: 24, target: { _tag: 'Worker', thread: ThreadId.make('gone') } },
    ]),
  )

  expect(steppedPrompt(blank, history, [], 'Previous')?.message).toEqual(
    plain('Ask @Fix [group:ship]] now'),
  )
})

const image = (start: number): Mention => ({
  start,
  end: start + 8,
  target: { _tag: 'Image', attachmentId: AttachmentId.make('c'.repeat(64)) },
})

const recalled = (message: string, start: number) =>
  steppedPrompt(blank, thread(sent(1, message, [image(start)])), [], 'Previous')?.message.text

test('recalls no reference that only appears once an image leaves the text', () => {
  const text = '[[group:ship]] [[gro shot.png up:team]] now'
  const joined = '[[gro' + 'shot.png' + 'up:team]] and [[group:ship]]'

  expect([recalled(joined, 5), recalled(text, 21)]).toEqual([
    '[group:team]] and [[group:ship]]',
    '[[group:ship]] [[gro  up:team]] now',
  ])
})

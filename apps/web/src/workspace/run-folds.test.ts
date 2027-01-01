import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, TimelineEntry, WorkStep } from '@harness/contracts/workspace-rpc'

import { imageAttachment } from '../../../../packages/agent-loop/src/attachment.fixture.ts'
import { conversationPages } from './conversation-pages.ts'
import { withoutCutRun } from './run-folds.ts'

type Tool = Extract<WorkStep, { _tag: 'Tool' }>

const user = (sequence: number, sentAt = 1000) =>
  ({ _tag: 'Message', sequence, role: 'User', text: 'Go.', sentAt }) as const

const joined = (sequence: number) => ({ ...user(sequence), joined: true }) as const

const said = (sequence: number) =>
  ({ _tag: 'Message', sequence, role: 'Assistant', text: 'Looking.', sentAt: null }) as const

const final = (sequence: number, sentAt: number | null = null) =>
  ({ ...said(sequence), sentAt, final: true }) as const

const tool = (sequence: number, step: Partial<Tool> = {}): Tool => ({
  _tag: 'Tool',
  sequence,
  kind: 'Read',
  name: 'read',
  target: 'src',
  status: 'Completed',
  startedAt: null,
  finishedAt: null,
  ...step,
})

const work = (
  sequence: number,
  steps: ReadonlyArray<WorkStep> = [tool(sequence)],
  startedAt: number | null = null,
  finishedAt: number | null = null,
) => ({ _tag: 'Work', sequence, steps, open: false, startedAt, finishedAt }) as const

const thread = (
  timeline: ReadonlyArray<TimelineEntry>,
  coordinator?: ThreadDetail['coordinator'],
): ThreadDetail => ({
  id: ThreadId.make('thread'),
  ...(coordinator && { coordinator }),
  project: '/workspace',
  projectName: 'Workspace',
  title: 'Inspect',
  provider: 'Codex',
  status: 'Done',
  lastActivityAt: null,
  sequence: 100,
  runStartedAt: null,
  model: 'codex',
  thinking: 'medium',
  speed: 'standard',
  timeline,
})

const live = (timeline: ReadonlyArray<TimelineEntry>): ThreadDetail => ({
  ...thread(timeline),
  status: 'Running',
})

const pagesOf = ({ history, latest }: ReturnType<typeof conversationPages>) => [
  ...history.items,
  ...latest.items,
]

const keys = (pages: ReturnType<typeof conversationPages>) => pagesOf(pages).map(({ key }) => key)

const rows = (pages: ReturnType<typeof conversationPages>) =>
  pagesOf(pages)
    .flatMap((page) => page.rows)
    .map((row) => (row._tag === 'RunFold' ? `fold ${row.sequence}` : row.sequence))

const folds = (pages: ReturnType<typeof conversationPages>) =>
  pagesOf(pages)
    .flatMap((page) => page.rows)
    .filter((row) => row._tag === 'RunFold')

const details = (timeline: ReadonlyArray<TimelineEntry>) =>
  folds(conversationPages(thread(timeline), 'Summary')).map(({ detail }) => detail)

test('folds a finished run behind one row and leaves every part of the final answer visible', () => {
  const pages = conversationPages(
    thread([user(1), said(2), work(3), said(4), work(5), final(6, 93_000), final(7, 94_000)]),
    'Summary',
  )

  expect(rows(pages)).toEqual([1, 'fold 2', 6, 7])

  expect(folds(pages)).toEqual([
    {
      _tag: 'RunFold',
      sequence: 2,
      through: 5,
      expanded: false,
      title: 'Worked for 1m 32s',
      detail: '2 calls',
    },
  ])

  expect(pages.latest.candidates).toEqual([0, 1, 2])
})

test('leaves running and stopped runs itemized, also before a later successful run', () => {
  const running = live([user(1), said(2), work(3), said(4)])

  const stopped = thread([
    user(1),
    said(2),
    work(3),
    { _tag: 'RunStopped', sequence: 4, cause: 'Cancelled' },
    user(5),
    final(6),
  ])

  expect(rows(conversationPages(running, 'Full'))).toEqual([1, 2, 3, 4])

  expect(rows(conversationPages(stopped, 'Summary'))).toEqual([1, 2, 3, 4, 5, 6])
})

test('folds every turn of a steered run once its last turn has the final answer', () => {
  const steered = thread([user(1), said(2), work(3), joined(4), said(5), work(6), final(7)])

  expect(rows(conversationPages(steered, 'Recent'))).toEqual([1, 'fold 2', 4, 'fold 5', 7])
})

test('starts the latest turn at the entry that each display shows first', () => {
  const steered = live([user(1), said(2), joined(3)])

  expect(conversationPages(steered, 'Recent').start?.sequence).toBe(3)
  expect(conversationPages(steered, 'Zen').start?.sequence).toBe(1)
})

test('folds the earlier work of a running run and keeps its latest update and current work', () => {
  const timeline = [user(1), said(2), work(3), said(4), work(5), said(6), said(7), work(8)]
  const pages = conversationPages(live(timeline), 'Summary')

  expect(rows(pages)).toEqual([1, 'fold 2', 6, 7, 8])

  expect(folds(pages)).toEqual([
    {
      _tag: 'RunFold',
      sequence: 2,
      through: 5,
      expanded: false,
      title: 'Working',
      detail: '2 calls',
    },
  ])

  expect(rows(conversationPages(live(timeline.slice(0, 3)), 'Summary'))).toEqual([1, 2, 3])

  expect(rows(conversationPages(live(timeline), 'Zen'))).toEqual([1])
})

test('keeps an answer visible while the work around it folds in a running run', () => {
  const answer: TimelineEntry = {
    _tag: 'Answer',
    sequence: 4,
    questions: ['Which?'],
    reply: { _tag: 'Text', text: 'A' },
  }

  const timeline = [user(1), said(2), work(3), answer, work(5), said(6), work(7), said(8)]
  const pages = conversationPages({ ...thread(timeline), status: 'Waiting' }, 'Recent')

  expect(rows(pages)).toEqual([1, 'fold 2', 4, 'fold 5', 8])

  expect(folds(pages).map(({ title }) => title)).toEqual(['Worked', 'Working'])

  expect(rows(conversationPages(live(timeline.slice(0, 5)), 'Recent'))).toEqual([1, 2, 3, 4, 5])
})

test('folds the earlier turns of a steered run while its last turn is still running', () => {
  const steered = live([user(1), said(2), work(3), joined(4), said(5), work(6)])
  const separate = live([user(1), said(2), work(3), user(4), said(5), work(6)])

  expect(rows(conversationPages(steered, 'Summary'))).toEqual([1, 'fold 2', 4, 5, 6])

  expect(rows(conversationPages(separate, 'Summary'))).toEqual([1, 2, 3, 4, 5, 6])
})

test('folds nothing new while reading is paused, also when the run is steered', () => {
  const timeline = [user(1), said(2), work(3), said(4), work(5), said(6)]
  const next = [...timeline, work(7), said(8)]
  const steered = [...next, joined(9), said(10), work(11), said(12)]

  const paused = (entries: ReadonlyArray<TimelineEntry>, through: number) =>
    rows(conversationPages(live(entries), 'Summary', {}, { through }))

  expect(paused(next, 5)).toEqual([1, 'fold 2', 6, 7, 8])

  expect(paused(next, 0)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])

  expect(paused(steered, 5)).toEqual([1, 'fold 2', 6, 7, 8, 9, 10, 11, 12])

  expect(rows(conversationPages(live(steered), 'Summary'))).toEqual([1, 'fold 2', 9, 'fold 10', 12])

  expect(paused([user(1), said(2), work(3), final(4), user(5), said(6)], 0)).toEqual([
    1,
    'fold 2',
    4,
    5,
    6,
  ])
})

test('shows every turn of a steered run again when it is cancelled', () => {
  const timeline = [user(1), said(2), work(3), joined(4), said(5), work(6)]

  expect(rows(conversationPages(live(timeline), 'Summary'))).toEqual([1, 'fold 2', 4, 5, 6])

  expect(
    rows(
      conversationPages(
        thread([...timeline, { _tag: 'RunStopped', sequence: 7, cause: 'Cancelled' }]),
        'Summary',
      ),
    ),
  ).toEqual([1, 2, 3, 4, 5, 6, 7])
})

test('keeps a fold open when the full history gives it an earlier start', () => {
  const timeline = [user(1), said(2), work(3), said(4), work(5), said(6)]
  const partial = { 4: { display: 'Summary', expanded: true } } as const
  const closed = { ...partial, 2: { display: 'Summary', expanded: false } } as const

  expect(rows(conversationPages(live(timeline), 'Summary', partial))).toEqual([
    1,
    'fold 2',
    2,
    3,
    4,
    5,
    6,
  ])

  expect(rows(conversationPages(live(timeline), 'Summary', closed))).toEqual([1, 'fold 2', 6])
})

test('opens a running run from its latest entries with the same visible rows', () => {
  const cut = withoutCutRun([work(3), said(4), work(5), said(6), work(7)])

  expect(rows(conversationPages(live(cut), 'Summary'))).toEqual(['fold 3', 6, 7])
})

test('keeps the only reply of a run without a final answer when a later run succeeds', () => {
  const separate = thread([user(1), said(2), user(3), said(4), final(5)])

  expect(rows(conversationPages(separate, 'Recent'))).toEqual([1, 2, 3, 'fold 4', 5])
})

test('keeps an answer between two folds and does not count the wait for it', () => {
  const question = tool(4, { kind: 'Question', startedAt: 11_000 })

  const pages = conversationPages(
    thread([
      user(1),
      said(2),
      work(3, [tool(3), question], 2000, 500_000),
      {
        _tag: 'Answer',
        sequence: 5,
        questions: ['Which?'],
        reply: { _tag: 'Text', text: 'A' },
        at: 600_000,
      },
      { ...said(6), sentAt: 610_000 },
      work(7, [tool(7)], 611_000, 615_000),
      final(8, 620_000),
    ]),
    'Summary',
  )

  expect(rows(pages)).toEqual([1, 'fold 2', 5, 'fold 6', 8])

  expect(folds(pages).map(({ title }) => title)).toEqual(['Worked for 10s', 'Worked for 20s'])
})

test('does not fold a single visible work block', () => {
  const hidden = work(3, [tool(3, { kind: 'Question' })])
  const timeline = [user(1), work(2), hidden, final(4)]

  expect(rows(conversationPages(thread(timeline), 'Summary'))).toEqual([1, 2, 4])

  expect(rows(conversationPages(thread(timeline, ThreadId.make('parent')), 'Summary'))).toEqual([
    1,
    'fold 2',
    4,
  ])
})

test('expands folds in Full and applies a choice only in the display where it was made', () => {
  const finished = thread([user(1), said(2), work(3), final(4)])
  const closedInFull = { 2: { display: 'Full', expanded: false } } as const
  const openedInSummary = { 2: { display: 'Summary', expanded: true } } as const

  expect(rows(conversationPages(finished, 'Full'))).toEqual([1, 'fold 2', 2, 3, 4])

  expect(rows(conversationPages(finished, 'Full', closedInFull))).toEqual([1, 'fold 2', 4])

  expect(rows(conversationPages(finished, 'Summary', openedInSummary))).toEqual([
    1,
    'fold 2',
    2,
    3,
    4,
  ])

  expect(rows(conversationPages(finished, 'Recent', openedInSummary))).toEqual([1, 'fold 2', 4])

  expect(rows(conversationPages(finished, 'Zen', openedInSummary))).toEqual([1, 4])
})

test('toggles a fold without moving other pages or rebuilding unchanged ones', () => {
  const block = work(3)

  const finished = thread([
    user(1),
    said(2),
    block,
    said(4),
    work(5),
    said(6),
    final(7),
    user(8),
    final(9),
  ])

  const opened = { 2: { display: 'Summary', expanded: true } } as const
  const collapsed = conversationPages(finished, 'Summary')
  const expanded = conversationPages(finished, 'Summary', opened)

  expect(keys(collapsed)).toEqual(['1', 'fold-2', '7', '8'])

  expect(keys(expanded)).toEqual(['1', 'fold-2', '5', '7', '8'])

  expect(pagesOf(expanded)[1]?.rows[2]).toBe(block)

  expect(conversationPages(finished, 'Summary')).toBe(collapsed)

  expect(conversationPages(finished, 'Summary', opened)).toBe(expanded)
})

test('reuses the pages of unrelated folds and turns when one fold is toggled', () => {
  const finished = thread([
    user(1),
    said(2),
    work(3),
    final(4),
    user(5),
    said(6),
    work(7),
    final(8),
    user(9),
    said(10),
    work(11),
    final(12),
  ])

  const collapsed = pagesOf(conversationPages(finished, 'Summary'))

  const reused = (expanded: boolean) =>
    pagesOf(conversationPages(finished, 'Summary', { 6: { display: 'Summary', expanded } })).map(
      (page, index) => page === collapsed[index],
    )

  expect(reused(true)).toEqual([true, true, true, true, false, true, true, true, true])

  expect(reused(false)).toEqual([true, true, true, true, true, true, true, true, true])
})

test('reports failed and stopped calls and failed background commands on the fold', () => {
  const calls = work(3, [
    tool(3, { status: 'Failed' }),
    tool(5, { status: 'Cancelled' }),
    tool(6, { status: 'Running' }),
  ])

  expect(details([user(1), said(2), calls, late(4, 'error'), final(7)])).toEqual([
    '3 calls · 2 failed · 1 cancelled · 1 interrupted',
  ])

  expect(details([user(1), said(2), late(4, 'error'), final(7)])).toEqual(['1 failed'])
})

const late = (sequence: number, status: 'completed' | 'error') =>
  ({ _tag: 'BackgroundFinished', sequence, name: 'Lint', status }) as const

test('keeps command outcomes after the final reply visible and out of the fold', () => {
  const timeline = [user(1), said(2), work(3), final(4), late(5, 'error'), late(6, 'completed')]

  expect(rows(conversationPages(thread(timeline), 'Summary'))).toEqual([1, 'fold 2', 4, 5, 6])

  expect(details(timeline)).toEqual(['1 call'])
})

const continued = (sequence: number) => ({ _tag: 'RunContinued', sequence }) as const

const stopped = (sequence: number) =>
  ({ _tag: 'RunStopped', sequence, cause: 'Cancelled' }) as const

test('the latest entries without a cut run show the same rows, folds and pages as the whole thread', () => {
  const timeline: ReadonlyArray<TimelineEntry> = [
    user(1),
    said(2),
    work(3, [tool(3), tool(4)]),
    said(5),
    final(6),
    user(7),
    work(8),
    stopped(9),
    continued(10),
    said(11),
    work(12),
    said(13),
    work(14),
    said(15),
    final(16),
    user(17),
    said(18),
    work(19),
    joined(20),
    said(21),
    work(22),
    final(23),
    user(24),
    said(25),
    work(26),
  ]

  const views = (['Summary', 'Recent', 'Full'] as const).map((display) => ({
    display,
    whole: conversationPages(thread(timeline), display),
  }))

  const lastTurn = timeline.findLastIndex(({ sequence }) => sequence === 24)

  const starts = timeline.map((_, cut) => {
    const tail = withoutCutRun(timeline.slice(cut))

    for (const { display, whole } of views) {
      const shown = conversationPages(thread(tail), display)
      const pages = keys(shown).slice(cut > lastTurn ? 1 : 0)

      expect(pages).toEqual(keys(whole).slice(keys(whole).length - pages.length))
      expect(folds(shown)).toEqual(folds(whole).slice(folds(whole).length - folds(shown).length))
      expect(rows(shown)).toEqual(rows(whole).slice(rows(whole).length - rows(shown).length))
    }

    return tail[0]?.sequence
  })

  expect(starts).toEqual([
    1, 6, 6, 6, 6, 7, 10, 10, 10, 16, 16, 16, 16, 16, 16, 17, 20, 20, 20, 23, 23, 23, 24, 25, 26,
  ])
})

const answered = (sequence: number, text: string) => ({ ...final(sequence), text })

const woken = (sequence: number) => ({ _tag: 'RunContinued', sequence, background: true }) as const

const replyFolds = (timeline: ReadonlyArray<TimelineEntry>) =>
  folds(conversationPages(thread(timeline), 'Summary'))
    .filter(({ replacedBy }) => replacedBy !== undefined)
    .map(({ sequence, through, title }) => ({ sequence, through, title }))

test('keeps one reply when background work wakes the thread and folds the replaced one', () => {
  const timeline = [
    user(1),
    work(2),
    answered(3, '## Started **two** builds. They run now.'),
    woken(4),
    work(5),
    answered(6, 'Both builds passed.'),
  ]

  expect(replyFolds(timeline)).toEqual([{ sequence: 2, through: 3, title: 'Started two builds.' }])

  expect(rows(conversationPages(thread(timeline), 'Summary'))).toEqual([1, 'fold 2', 4, 5, 6])
})

test('keeps a long report beside a short last reply and folds the replies between them', () => {
  const timeline = [
    user(1),
    answered(2, 'Waiting for the workers.'),
    woken(3),
    answered(4, 'x'.repeat(600)),
    woken(5),
    answered(6, 'One more to go.'),
    woken(7),
    answered(8, 'All done.'),
  ]

  expect(replyFolds(timeline)).toEqual([
    { sequence: 2, through: 2, title: 'Waiting for the workers.' },
    { sequence: 5, through: 6, title: 'One more to go.' },
  ])
})

test('never folds a reply across a user message, a stop or a paused reader', () => {
  const asked = [user(1), answered(2, 'First.'), user(3), answered(4, 'Second.')]

  const stopped = [
    user(1),
    answered(2, 'First.'),
    woken(3),
    { _tag: 'RunStopped', sequence: 4, cause: 'Cancelled' } as const,
  ]

  const replaced = [user(1), answered(2, 'First.'), woken(3), answered(4, 'Second.')]
  const reading = conversationPages(live(replaced), 'Summary', {}, { through: 1 })

  expect(replyFolds(asked)).toEqual([])

  expect(replyFolds(stopped)).toEqual([])

  expect(rows(reading)).toEqual([1, 2, 3, 4])
})

test('keeps a reply open while its replacement is past the reading limit, also after the run settles', () => {
  const timeline = [user(1), answered(2, 'First.'), woken(3), answered(4, 'Second.')]

  for (const snapshot of [live(timeline), thread(timeline)]) {
    expect(rows(conversationPages(snapshot, 'Summary', {}, { through: 3 }))).toEqual([1, 2, 3, 4])

    expect(rows(conversationPages(snapshot, 'Summary', {}, { through: 4 }))).toEqual([
      1,
      'fold 2',
      3,
      4,
    ])
  }
})

test('keeps work that only delivered an image and lets the keyboard reach its thumbnail', () => {
  const images = [{ ...imageAttachment, sequence: 3 }]
  const single = work(3)

  const pages = conversationPages(
    live([user(1), said(2), { ...single, steps: [], images }, said(4)]),
    'Full',
  )

  expect(rows(pages)).toEqual([1, 2, 3, 4])

  const completed = { ...single, open: false, images }

  expect(conversationPages(live([completed]), 'Full').history.candidates).toEqual(
    conversationPages(live([said(3)]), 'Full').history.candidates,
  )
})

const reported = (sequence: number, sentAt: number | null = null) =>
  ({ ...said(sequence), text: 'The import works.', sentAt, report: true }) as const

test('keeps a report that reaches a running run visible and the work around it live', () => {
  const pending = { ...work(5), open: true }
  const timeline = [user(1), said(2), work(3), said(4), pending, reported(6)]
  const pages = conversationPages(live(timeline), 'Summary')

  expect(rows(pages)).toEqual([1, 'fold 2', 4, 5, 6])

  const resumed = conversationPages(live([...timeline, said(7), work(8)]), 'Summary')

  expect(rows(resumed)).toEqual([1, 'fold 2', 6, 7, 8])
  expect(folds(resumed).map(({ title }) => title)).toEqual(['Working'])

  const ended = conversationPages(thread([...timeline, said(7), work(8), final(9)]), 'Summary')

  expect(rows(ended)).toEqual([1, 'fold 2', 6, 'fold 7', 9])
})

test('folds a run that ended with a report without counting the wait for the report', () => {
  const settled = { ...reported(4, 900_000), final: true } as const
  const timeline = [user(1), said(2), work(3, [tool(3)], 2000, 8000), settled]
  const pages = conversationPages(thread(timeline), 'Summary')

  expect(rows(pages)).toEqual([1, 'fold 2', 4])
  expect(folds(pages).map(({ title }) => title)).toEqual(['Worked for 7s'])
})

test('a report neither replaces an earlier reply nor folds behind a later one', () => {
  const settled = { ...reported(4), final: true } as const
  const timeline = [user(1), answered(2, 'First.'), woken(3), settled]

  expect(rows(conversationPages(thread(timeline), 'Summary'))).toEqual([1, 2, 3, 4])

  const later = [...timeline, woken(5), answered(6, 'Second.')]

  expect(rows(conversationPages(thread(later), 'Summary'))).toEqual([1, 'fold 2', 3, 4, 5, 6])
})

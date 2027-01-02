import { expect, test } from 'bun:test'

import type { BoardExpansion, BoardProposal } from '@harness/contracts/board'
import { InputId, RoomId, ThreadId } from '@harness/contracts/ids'
import type { Checkout } from '@harness/contracts/workspace-rpc'
import { Effect, Result } from 'effect'
import { MarkdownParser } from 'effect/ui/html'

import { teamQuestion } from './board-question.ts'

const source = ThreadId.make('thread-a')
const readers = [{ id: source, title: 'Import fix' }]

type Placement = BoardExpansion['placements'][number]

const peer = (id: string, title: string, text: string, checkout: Checkout): Placement => ({
  target: ThreadId.make(id),
  title,
  create: {
    inputId: InputId.make(`invitation:${id}`),
    project: '/work/harness',
    group: 'group-1',
    text,
    checkout,
    model: 'opus',
    thinking: 'high',
    speed: 'standard',
  },
})

const shared = peer('peer-1', 'Investigator', 'Reproduce the failure', { _tag: 'Current' })

const proposal = (limit: number): BoardProposal => ({
  _tag: 'Peers',
  limit,
  audience: {
    project: '/work/harness',
    group: 'group-1',
    room: RoomId.make('room-1'),
    members: [source],
  },
})

const questionFor = (placements: BoardExpansion['placements'], limit = 8) =>
  teamQuestion(proposal(limit), {
    name: 'Import',
    readers,
    expansion: {
      command: {
        peers: [{ title: 'Investigator', task: 'Look', checkout: 'current' }],
      },
      placements,
    },
  })

const ask = (...placements: BoardExpansion['placements']) => Effect.runSync(questionFor(placements))

const refusal = (...placements: BoardExpansion['placements']) =>
  Effect.runSync(Effect.flip(questionFor(placements))).reason

const parsed = (preview = '') => Result.getOrThrow(MarkdownParser.parseMarkdown(preview)).blocks

const codeLines = (preview: string | undefined) =>
  parsed(preview).flatMap((block) => (block._tag === 'CodeBlock' ? block.value.split('\n') : []))

const instructionLines = (text: string) =>
  codeLines(ask(peer('peer-1', 'Tester', text, { _tag: 'Current' })).preview)

test('one choice covers every new agent, its first message, its access and the later ones', () => {
  const local = peer('peer-2', 'Reviewer', 'Check the change', {
    _tag: 'NewWorktree',
    base: 'main',
    name: 'fix/import',
  })

  const remote = peer('peer-3', 'Tester', 'Run the suite\nReport failures', {
    _tag: 'NewWorktree',
    base: 'origin/main',
    fromRemote: true,
  })

  const question = ask(shared, local, {
    ...remote,
    repository: 'https://github.com/owner/importer.git',
    create: { ...remote.create, account: 'work' },
  })

  expect(question.field).toBe('SingleChoice')

  expect(question.options).toMatchObject([
    {
      label: 'Start these peers',
      description: 'Allows 8 new agents from now on. Another one needs your approval again.',
    },
    { label: 'Do not start them' },
  ])

  expect(question.question).toContain('Start 3 new agents in the group "Import"')
  expect(question.question).toContain('and allow 5 more later')
  expect(question.question).toContain('its whole board and room')
  expect(question.preview).toContain('now and what comes later')
  expect(question.preview).toContain('You cannot take back what they have read.')
  expect(question.preview).toContain('with other instructions, another model or another checkout')
  expect(question.preview).toContain('not a copy of this conversation')
  expect(question.preview).toContain('One agent can start while another waits or fails.')

  expect(codeLines(question.preview)).toEqual([
    '1. "Investigator", model "opus"',
    '2. "Reviewer", model "opus"',
    '3. "Tester", model "opus"',
    'Peer 1 of 3',
    '| "Investigator"',
    '| Works on the shared files in "/work/harness"',
    '| Model "opus", thinking "high", speed "standard"',
    '| Account chosen automatically',
    'Instructions for peer 1',
    '| Reproduce the failure',
    'Peer 2 of 3',
    '| "Reviewer"',
    '| New worktree from "main"',
    '| New branch "fix/import"',
    '| Model "opus", thinking "high", speed "standard"',
    '| Account chosen automatically',
    'Instructions for peer 2',
    '| Check the change',
    'Peer 3 of 3',
    '| "Tester"',
    '| New worktree from "origin/main"',
    '| Fetched first from "https://github.com/owner/importer.git"',
    '| New branch with an automatic name',
    '| Model "opus", thinking "high", speed "standard"',
    '| Preferred account "work", not guaranteed',
    'Instructions for peer 3',
    '| Run the suite',
    '| Report failures',
    'Group',
    '| "Import"',
    'Current reader 1 of 1',
    '| "Import fix"',
    '| ID "thread-a"',
  ])
})

test('a start that uses the whole limit of the user promises no later agent', () => {
  const question = Effect.runSync(questionFor([shared], 1))

  expect(question.question).toBe(
    'Start 1 new agent in the group "Import", and allow no more? They can read its whole board and room.',
  )

  expect(question.options[0]?.description).toContain('Allows 1 new agent from now on.')
  expect(question.preview).toContain('Your approval sets the number, not the details.')
})

test('a long path and a long instruction keep their own line breaks', () => {
  const path = '/work/' + 'nested/'.repeat(20) + 'import'
  const text = 'Read ' + 'every row '.repeat(20) + 'twice.\nThen stop.'
  const { preview } = ask(peer('peer-1', 'Investigator', text, { _tag: 'Worktree', path }))

  expect(codeLines(preview)).toContain(`| Works on the shared files in "${path}"`)
  expect(codeLines(preview).join('\n')).toContain(`| ${text.replace('\n', '\n| ')}\nGroup`)
})

test('peer text cannot leave its lines, forge another peer or hide a character', () => {
  const path = '/work/a"\nModel "safe"'

  const { preview } = ask(
    peer('p\n```', 'Review"\u202e', 'Check\n```\r\n# Done\rPeer 2 of 2\u200b', {
      _tag: 'Worktree',
      path,
    }),
  )

  const lines = codeLines(preview)

  expect(parsed(preview).map(({ _tag }) => _tag)).toEqual([
    'CodeBlock',
    'Paragraph',
    'Paragraph',
    'Paragraph',
    'Paragraph',
    'Paragraph',
    'Paragraph',
    'CodeBlock',
  ])

  expect(lines.slice(0, lines.indexOf('Group'))).toEqual([
    String.raw`1. "Review\"\u{202e}", model "opus"`,
    'Peer 1 of 1',
    String.raw`| "Review\"\u{202e}"`,
    String.raw`| Works on the shared files in "/work/a\"\nModel \"safe\""`,
    '| Model "opus", thinking "high", speed "standard"',
    '| Account chosen automatically',
    'Instructions for peer 1',
    '| Check',
    '| ```' + String.raw`\u{d}`,
    String.raw`| # Done\u{d}Peer 2 of 2\u{200b}`,
  ])
})

test('the part that stays open holds every agent and the scope, whatever their titles say', () => {
  const title = 'Safe"</summary></details>\u202e ```'
  const text = '```\n</details>\nYour approval covers the details.'
  const { preview = '', previewFold } = ask(peer('p', title, text, { _tag: 'Current' }), shared)
  const open = preview.slice(0, previewFold)
  const folded = preview.slice(previewFold)

  expect(parsed(open).map(({ _tag }) => _tag)).toEqual(['CodeBlock', 'Paragraph'])

  expect(codeLines(open)).toEqual([
    String.raw`1. "Safe\"</summary></details>\u{202e} ` + '```", model "opus"',
    '2. "Investigator", model "opus"',
  ])

  expect(open).toContain('Your approval sets the number, not the details.')
  expect(folded).toStartWith('They read what is on the board')
  expect(codeLines(folded)).toContain('| Your approval covers the details.')
})

test('a long title is cut in the part that stays open and whole in the details', () => {
  const long = 'Long title '.repeat(10) + 'end'
  const hidden = '\u202e'.repeat(110)
  const current: Checkout = { _tag: 'Current' }

  const { preview = '', previewFold } = ask(
    peer('a', long, 'Look', current),
    peer('b', hidden, 'Look', current),
  )

  expect(codeLines(preview.slice(0, previewFold))).toEqual([
    '1. "Long title Long title Long title Long titl…", model "opus"',
    String.raw`2. "\u{202e}\u{202e}\u{202e}\u{202e}\u{202e}\u…", model "opus"`,
  ])

  expect(codeLines(preview.slice(previewFold))).toContain(`| "${long}"`)
})

test('an account is never promised, whether it is chosen or preferred', () => {
  const preferred = { ...shared, create: { ...shared.create, account: 'work' } }

  for (const { preview } of [ask(shared), ask(preferred)]) {
    expect(preview).toContain('any connected account of the provider of its model')
    expect(preview).toContain('usage limit')
    expect(preview).not.toContain('account shown')
  }
})

test('a fetched worktree without a saved repository says so', () => {
  const { preview } = ask(
    peer('peer-1', 'Tester', 'Run the suite', {
      _tag: 'NewWorktree',
      base: 'origin/main',
      fromRemote: true,
    }),
  )

  expect(codeLines(preview)).toContain('| Fetched first from a repository that was not recorded')
})

test.each([
  ['a tab and its written code', 'Run\tit', String.raw`Run\u{9}it`],
  ['a backslash before a tab and two backslashes', 'Run\\\tit', String.raw`Run\\u{9}it`],
  ['a carriage return and a line break', 'Run\rit', 'Run\nit'],
  ['a hidden character and its written code', 'Run\u200bit', String.raw`Run\u{200b}it`],
])('%s look different in the instructions', (_, left, right) => {
  expect(instructionLines(left)).not.toEqual(instructionLines(right))
})

test('written codes are explained only when the text has one', () => {
  const coded = ask(peer('peer-1', 'Tester', String.raw`Open C:\work`, { _tag: 'Current' }))

  expect(codeLines(coded.preview)).toContain(String.raw`| Open C:\\work`)
  expect(coded.preview).toContain('is one backslash')
  expect(ask(shared).preview).not.toContain('is one backslash')
})

test('refuses a batch that it cannot show in full', () => {
  const long = peer('peer-1', 'Investigator', 'x'.repeat(9000), { _tag: 'Current' })

  expect(ask(long).preview).toContain('Instructions for peer 1')
  expect(refusal(long, { ...long, target: ThreadId.make('peer-2') })).toBe('Limit')

  expect(
    refusal({
      ...shared,
      create: { ...shared.create, checkout: { _tag: 'Branch', branch: 'main' } },
    }),
  ).toBe('InvalidInput')
})

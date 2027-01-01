import { expect, test } from 'bun:test'

import { ObjectiveId } from '@harness/contracts/board'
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

const proposal = (...placements: BoardExpansion['placements']): BoardProposal => ({
  inputId: InputId.make('team-request'),
  goal: 'Repair the import',
  criteria: 'The build passes',
  audience: {
    project: '/work/harness',
    group: 'group-1',
    room: RoomId.make('room-1'),
    members: [source],
    sequence: 12,
    revision: 4,
  },
  expansion: {
    objective: ObjectiveId.make('imports'),
    command: { revision: 2, peers: [{ title: 'Investigator', task: 'Look', checkout: 'current' }] },
    placements,
  },
})

const ask = (...placements: BoardExpansion['placements']) =>
  Effect.runSync(teamQuestion(proposal(...placements), 'Import', readers))

const refusal = (...placements: BoardExpansion['placements']) =>
  Effect.runSync(Effect.flip(teamQuestion(proposal(...placements), 'Import', readers))).reason

const parsed = (preview = '') => Result.getOrThrow(MarkdownParser.parseMarkdown(preview)).blocks

const codeLines = (preview: string | undefined) =>
  parsed(preview).flatMap((block) => (block._tag === 'CodeBlock' ? block.value.split('\n') : []))

const instructionLines = (text: string) =>
  codeLines(ask(peer('peer-1', 'Tester', text, { _tag: 'Current' })).preview)

test('one choice covers every new peer, its first message and everything it can read', () => {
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
    { label: 'Start these peers' },
    { label: 'Do not start them' },
  ])

  expect(question.question).toContain('Start 3 new peers in the group "Import"?')
  expect(question.question).toContain('this objective and the whole room, past and future')
  expect(question.preview).toContain('up to post 12,')

  expect(question.preview).toContain(
    'group board is at revision 4 and this objective is at revision 2',
  )

  expect(question.preview).toContain('no peer starts and this question stays open')
  expect(question.preview).toContain('not a copy of this conversation')
  expect(question.preview).toContain('does not mean that the peer has started')

  expect(codeLines(question.preview)).toEqual([
    'Peer 1 of 3',
    '| "Investigator"',
    '| ID "peer-1"',
    '| Works on the shared files in "/work/harness"',
    '| Model "opus"',
    '| Thinking "high", speed "standard"',
    '| Account chosen automatically',
    'Instructions for peer 1',
    '| Reproduce the failure',
    'Peer 2 of 3',
    '| "Reviewer"',
    '| ID "peer-2"',
    '| New worktree from "main"',
    '| New branch "fix/import"',
    '| Model "opus"',
    '| Thinking "high", speed "standard"',
    '| Account chosen automatically',
    'Instructions for peer 2',
    '| Check the change',
    'Peer 3 of 3',
    '| "Tester"',
    '| ID "peer-3"',
    '| New worktree from "origin/main"',
    '| Fetched first from "https://github.com/owner/importer.git"',
    '| New branch with an automatic name',
    '| Model "opus"',
    '| Thinking "high", speed "standard"',
    '| Preferred account "work", not guaranteed',
    'Instructions for peer 3',
    '| Run the suite',
    '| Report failures',
    'Goal',
    '| Repair the import',
    'Criteria',
    '| The build passes',
    'Group',
    '| "Import"',
    'Current reader 1 of 1',
    '| "Import fix"',
    '| ID "thread-a"',
  ])
})

test('a long path and a long instruction keep their own line breaks', () => {
  const path = '/work/' + 'nested/'.repeat(20) + 'import'
  const text = 'Read ' + 'every row '.repeat(20) + 'twice.\nThen stop.'
  const { preview } = ask(peer('peer-1', 'Investigator', text, { _tag: 'Worktree', path }))

  expect(codeLines(preview)).toContain(`| Works on the shared files in "${path}"`)
  expect(codeLines(preview).join('\n')).toContain(`| ${text.replace('\n', '\n| ')}\nGoal`)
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
    'Paragraph',
    'Paragraph',
    'Paragraph',
    'Paragraph',
    'Paragraph',
    'Paragraph',
    'Paragraph',
    'Paragraph',
    'CodeBlock',
  ])

  expect(lines.slice(0, lines.indexOf('Goal'))).toEqual([
    'Peer 1 of 1',
    String.raw`| "Review\"\u{202e}"`,
    '| ID "p\\n```"',
    String.raw`| Works on the shared files in "/work/a\"\nModel \"safe\""`,
    '| Model "opus"',
    '| Thinking "high", speed "standard"',
    '| Account chosen automatically',
    'Instructions for peer 1',
    '| Check',
    '| ```' + String.raw`\u{d}`,
    String.raw`| # Done\u{d}Peer 2 of 2\u{200b}`,
  ])
})

test('the access shown is one objective and the room now, and other objectives only by invitation', () => {
  const { preview } = ask(shared)

  expect(preview).toContain('can read this objective with all its tasks and the whole room')
  expect(preview).toContain('cannot read the other objectives of the group')
  expect(preview).toContain('invite the peer to another objective')
  expect(preview).toContain('without asking you again')
  expect(preview).not.toContain('whole board')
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

import {
  changeCriteria,
  endGuarantee,
  recoverAttempt,
  resumeMembers,
  startTeamPeers,
  useTeamGroup,
} from '@harness/agent-loop/run-authority'
import { BoardError, boardLimits } from '@harness/contracts/board'
import type { BoardExpansion, BoardProposal } from '@harness/contracts/board'
import type { ThreadId } from '@harness/contracts/ids'
import { Question } from '@harness/contracts/question'
import { Effect, Schema } from 'effect'

import { clippedExcerpt } from './clipped-text.ts'

interface Reader {
  readonly id: ThreadId
  readonly title: string | null
}

export type QuestionDetails = {
  readonly name: string
  readonly readers: ReadonlyArray<Reader>
  readonly expansion?: BoardExpansion
  readonly current?: string
  readonly held?: ReadonlyArray<{ readonly member: ThreadId; readonly title: string }>
}

type Proposal<Tag extends BoardProposal['_tag']> = Extract<BoardProposal, { _tag: Tag }>

type Placement = BoardExpansion['placements'][number]

const allowance = `Your approval adds ${boardLimits.starts} new agents to what this group can start, now or later. Any agent of the group that works on your request can start them, with other instructions, another model or another checkout than you see here. You are asked again when a start needs more than what is left.`

const protection =
  'From then on, agents can only bring in the new agents that you allow. Only you can add another thread, restore an archived one or delete the group with its board and room, and each time you confirm it.'

const markHidden = (text: string) =>
  text.replaceAll(
    /(?! )[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu,
    (character) => `\\u{${(character.codePointAt(0) ?? 0).toString(16)}}`,
  )

const quoted = (text: string) => markHidden(JSON.stringify(text))

const textLines = (text: string) =>
  text.split('\n').map((line) => markHidden(line.replaceAll('\\', String.raw`\\`)))

const section = (label: string, lines: ReadonlyArray<string>) => [
  label,
  ...lines.map((line) => `| ${line}`),
]

const readerSections = (label: string, readers: ReadonlyArray<Reader>) =>
  readers.flatMap(({ id, title }, index) =>
    section(`${label} ${index + 1} of ${readers.length}`, [
      title === null ? 'Untitled' : quoted(title),
      `ID ${quoted(id)}`,
    ]),
  )

const codes = [
  'In the text below, `\\\\` is one backslash and `\\u{...}` is a character that you cannot see.',
  'In quoted names and paths, `\\"` is a quotation mark and `\\n` is a line break.',
].join(' ')

const block = (lines: ReadonlyArray<string>) => ['```text', ...lines, '```']

const previewOf = (paragraphs: ReadonlyArray<string>, sections: ReadonlyArray<string>) => {
  const coded = sections.some((line) => line.includes('\\'))
  const notes = coded ? [...paragraphs, codes] : paragraphs

  return [...notes.flatMap((paragraph) => [paragraph, '']), ...block(sections)].join('\n')
}

const opening = ({ criteria }: Proposal<'Open'>, { name, readers }: QuestionDetails) => {
  return {
    question: `Open the shared board of the group ${quoted(name)} and allow up to ${boardLimits.starts} new agents in it? Only you can add other threads or delete the group after that.`,
    options: [{ label: useTeamGroup }, { label: 'Keep it unchanged' }],
    preview: previewOf(
      [
        'This conversation is not shared. The readers listed below can already read the whole room, and they will see everything that is added to the board.',
        allowance,
        'Each new agent is an independent thread. It can read the whole board and room, past and future, and adds to the usage of the account that serves it.',
        protection,
      ],
      [
        ...section('Group', [quoted(name)]),
        ...(criteria === undefined ? [] : section('Criteria to guarantee', textLines(criteria))),
        ...readerSections('Reader', readers),
      ],
    ),
  }
}

const fetchedFrom = (repository: string | undefined) =>
  `Fetched first from ${repository === undefined ? 'a repository that was not recorded' : quoted(repository)}`

const peerFiles = ({ create: { checkout, project }, repository }: Placement) => {
  switch (checkout._tag) {
    case 'Current':
      return Effect.succeed([`Works on the shared files in ${quoted(project)}`])
    case 'Worktree':
      return Effect.succeed([`Works on the shared files in ${quoted(checkout.path)}`])
    case 'NewWorktree': {
      const { base, fromRemote, name } = checkout

      return Effect.succeed([
        `New worktree from ${quoted(base)}`,
        ...(fromRemote ? [fetchedFrom(repository)] : []),
        name === undefined ? 'New branch with an automatic name' : `New branch ${quoted(name)}`,
      ])
    }
    default:
      return Effect.fail(new BoardError({ reason: 'InvalidInput' }))
  }
}

const peerSections = Effect.fnUntraced(function* (
  placement: Placement,
  index: number,
  count: number,
) {
  const { title, create } = placement
  const { text, model, thinking, speed, account } = create

  const details = [
    quoted(title),
    ...(yield* peerFiles(placement)),
    `Model ${quoted(model)}, thinking ${quoted(thinking)}, speed ${quoted(speed)}`,
    account === undefined
      ? 'Account chosen automatically'
      : `Preferred account ${quoted(account)}, not guaranteed`,
  ]

  return [
    ...section(`Peer ${index + 1} of ${count}`, details),
    ...section(`Instructions for peer ${index + 1}`, textLines(text)),
  ]
})

const agents = (count: number) => (count === 1 ? '1 new agent' : `${count} new agents`)

const briefTitle = (title: string) => `"${clippedExcerpt(quoted(title).slice(1, -1), 43)}"`

const peersBrief = (placements: BoardExpansion['placements']) =>
  [
    ...block(
      placements.map(
        ({ title, create: { model } }, index) =>
          `${index + 1}. ${briefTitle(title)}, model ${quoted(model)}`,
      ),
    ),
    '',
    'Your approval sets the number, not the details. Any agent of the group that works on your request can use it with other instructions, another model or another checkout than you see here.',
    '',
    '',
  ].join('\n')

const peersQuestion = Effect.fnUntraced(function* (
  { limit }: Proposal<'Peers'>,
  { placements }: BoardExpansion,
  { name, readers }: QuestionDetails,
) {
  const started = placements.length
  const later = limit - started
  const total = later > 0 ? `, and allow ${later} more later` : ', and allow no more'
  const brief = peersBrief(placements)

  const peers = yield* Effect.forEach(placements, (placement, index) =>
    peerSections(placement, index, placements.length),
  )

  return {
    question: `Start ${agents(started)} in the group ${quoted(name)}${total}? They can read its whole board and room.`,
    options: [
      {
        label: startTeamPeers,
        description: `Allows ${agents(limit)} from now on. Another one needs your approval again.`,
      },
      {
        label: 'Do not start them',
        description:
          'Starts nothing and keeps the board. To change the proposal, type your correction instead.',
      },
    ],
    preview:
      brief +
      previewOf(
        [
          'They read what is on the board and in the room now and what comes later. You cannot take back what they have read.',
          'Each agent is an independent thread. It gets the instructions below, not a copy of this conversation.',
          'Each agent adds to the usage of the account that serves it, and what it reads goes to the provider under that account. It can be any connected account of the provider of its model. Harness can skip or leave an account at its usage limit, even a preferred one.',
          'One agent can start while another waits or fails.',
        ],
        [
          ...peers.flat(),
          ...section('Group', [quoted(name)]),
          ...readerSections('Current reader', readers),
        ],
      ),
    previewFold: brief.length,
  }
})

const memberList = new Intl.ListFormat('en-GB')

const resumeQuestion = (
  { members }: Proposal<'Resume'>,
  { readers, held = [] }: QuestionDetails,
) => {
  const named = members.map(({ member }) => {
    const title = readers.find(({ id }) => id === member)?.title
    const task = held.find((entry) => entry.member === member)

    return {
      title: title ? quoted(title) : 'an untitled member',
      task: task ? `continues ${quoted(task.title)}` : 'holds no task',
    }
  })

  const who =
    named.length > 3
      ? `these ${named.length} members`
      : memberList.format(named.map(({ title }) => title))

  return {
    question: `Resume ${who}? You stopped ${named.length === 1 ? 'it' : 'them'}.`,
    options: [
      { label: resumeMembers, description: 'The work so far is kept.' },
      { label: 'Keep stopped', description: 'The team goes on without them.' },
    ],
    preview: previewOf(
      ['This covers only the members above. If you stop one again, your approval ends for it.'],
      named.map(({ title, task }) => `${title} ${task}`),
    ),
  }
}

const recoveryQuestion = (
  { task, attempt, member, title, expected, uncertain }: Proposal<'Recover'>,
  { name, readers }: QuestionDetails,
) => {
  const owner = readers.find(({ id }) => id === member)

  const heldBy =
    owner === undefined
      ? 'a thread that is not in this group now'
      : owner.title === null
        ? 'an untitled thread'
        : quoted(owner.title)

  const doubt = uncertain.length
    ? ' Harness could not confirm the result of part of that work, listed below.'
    : ''

  return {
    question: `Take the task ${quoted(title)} from its owner, which stopped without finishing it?${doubt}`,
    options: [
      {
        label: recoverAttempt,
        description: 'Opens the task, so that any member can take it or discard it.',
      },
      { label: 'Keep its owner', description: 'Changes nothing. The task stays with its owner.' },
    ],
    preview: previewOf(
      [
        'The work of the owner can still be in files, branches or other places. Opening the task does not undo any of it.',
        uncertain.length
          ? 'Check what is listed as not confirmed before someone repeats it. It may have taken effect.'
          : 'Everything that Harness recorded for this work has ended.',
        'Opening does not complete the task, and nothing starts now. Tasks that depend on it stay blocked.',
      ],
      [
        ...section('Task', [quoted(title), `ID ${quoted(task)}`]),
        ...section('Expected result', textLines(expected)),
        ...(uncertain.length ? section('Not confirmed', uncertain.map(markHidden)) : []),
        ...section('Owner', [
          `Held by ${heldBy}`,
          `Thread ID ${quoted(member)}`,
          `Attempt ID ${quoted(attempt)}`,
        ]),
        ...section('Group', [quoted(name)]),
      ],
    ),
  }
}

const criteriaQuestion = (
  { criteria }: Proposal<'Criteria'>,
  { name, current = '' }: QuestionDetails,
) => {
  const ends = criteria === null

  return {
    question: ends
      ? `End the guarantee of the group ${quoted(name)}? No final review or report will follow.`
      : `Change the criteria that the result of the group ${quoted(name)} must meet?`,
    options: [{ label: ends ? endGuarantee : changeCriteria }, { label: 'Keep the criteria' }],
    preview: previewOf(
      [
        ends
          ? 'The board and its tasks stay as they are, and the team can keep working.'
          : 'The result is checked against the new criteria. The tasks stay as they are.',
      ],
      [
        ...section('Current criteria', textLines(current)),
        ...(ends ? [] : section('New criteria', textLines(criteria))),
      ],
    ),
  }
}

const contentOf = (proposal: BoardProposal, details: QuestionDetails) => {
  switch (proposal._tag) {
    case 'Open':
      return Effect.succeed(opening(proposal, details))
    case 'Peers':
      return details.expansion
        ? peersQuestion(proposal, details.expansion, details)
        : Effect.fail(new BoardError({ reason: 'InvalidInput' }))
    case 'Resume':
      return Effect.succeed(resumeQuestion(proposal, details))
    case 'Recover':
      return Effect.succeed(recoveryQuestion(proposal, details))
    case 'Criteria':
      return Effect.succeed(criteriaQuestion(proposal, details))
  }
}

export const teamQuestion = Effect.fnUntraced(function* (
  proposal: BoardProposal,
  details: QuestionDetails,
) {
  const content = yield* contentOf(proposal, details)

  return yield* Schema.decodeEffect(Question)({ ...content, field: 'SingleChoice' }).pipe(
    Effect.mapError(() => new BoardError({ reason: 'Limit' })),
  )
})

import {
  keepSuspended,
  recoverAttempt,
  startTeamPeers,
  useTeamGroup,
} from '@harness/agent-loop/run-authority'
import { BoardError } from '@harness/contracts/board'
import type { BoardExpansion, BoardProposal, BoardRecovery } from '@harness/contracts/board'
import type { ThreadId } from '@harness/contracts/ids'
import { Question } from '@harness/contracts/question'
import { Effect, Schema } from 'effect'

interface Reader {
  readonly id: ThreadId
  readonly title: string | null
}

type Placement = BoardExpansion['placements'][number]

const protection =
  'After this, a new thread can join the group only when an agent proposes it and you approve. No other thread can join or be restored to it, and neither the group nor its room can be deleted. You cannot undo this.'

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

const teamSections = ({ goal, criteria }: BoardProposal, name: string) => [
  ...section('Goal', textLines(goal)),
  ...section('Criteria', textLines(criteria)),
  ...section('Group', [quoted(name)]),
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

const previewOf = (paragraphs: ReadonlyArray<string>, sections: ReadonlyArray<string>) => {
  const notes = sections.some((line) => line.includes('\\')) ? [...paragraphs, codes] : paragraphs

  return [...notes.flatMap((paragraph) => [paragraph, '']), '```text', ...sections, '```'].join(
    '\n',
  )
}

const formation = (proposal: BoardProposal, name: string, readers: ReadonlyArray<Reader>) => {
  const { sequence } = proposal.audience
  const count = readers.length === 1 ? '1 thread' : `${readers.length} threads`

  const history =
    sequence === 0
      ? 'The room has no posts yet.'
      : `They can already read the room history, up to post ${sequence}.`

  return {
    question: `Use the group ${quoted(name)} for this team? It has ${count} that can read the team's goal and work. ${protection}`,
    options: [{ label: useTeamGroup }, { label: 'Keep it unchanged' }],
    preview: previewOf(
      [
        'This conversation is not shared. The readers listed below can see the goal and the criteria, and everything that is later added to the room and the board.',
        `${history} Using the group adds no readers and starts no runs.`,
        protection,
      ],
      [...teamSections(proposal, name), ...readerSections('Reader', readers)],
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
  const { target, title, create } = placement
  const { text, model, thinking, speed, account } = create

  const details = [
    quoted(title),
    `ID ${quoted(target)}`,
    ...(yield* peerFiles(placement)),
    `Model ${quoted(model)}`,
    `Thinking ${quoted(thinking)}, speed ${quoted(speed)}`,
    account === undefined
      ? 'Account chosen automatically'
      : `Preferred account ${quoted(account)}, not guaranteed`,
  ]

  return [
    ...section(`Peer ${index + 1} of ${count}`, details),
    ...section(`Instructions for peer ${index + 1}`, textLines(text)),
  ]
})

const expansionQuestion = Effect.fnUntraced(function* (
  proposal: BoardProposal,
  { command, placements }: BoardExpansion,
  name: string,
  readers: ReadonlyArray<Reader>,
) {
  const { sequence, revision } = proposal.audience
  const objective = command.revision
  const count = placements.length === 1 ? '1 new peer' : `${placements.length} new peers`

  const history =
    sequence === 0
      ? 'The room has no posts yet.'
      : `That includes every room post so far, up to post ${sequence}, and posts addressed to other threads.`

  const peers = yield* Effect.forEach(placements, (placement, index) =>
    peerSections(placement, index, placements.length),
  )

  return {
    question: `Start ${count} in the group ${quoted(name)}? This gives access to this objective and the whole room, past and future, and to any other objective of the group that an agent invites a peer to. You cannot take back what a peer has read.`,
    options: [
      {
        label: startTeamPeers,
        description: 'Approves every peer listed above with the instructions shown.',
      },
      {
        label: 'Do not start them',
        description:
          'Starts nothing and keeps the board. To change the proposal, type your correction instead.',
      },
    ],
    preview: previewOf(
      [
        'Each peer is an independent thread with its own session. It gets the instructions below, not a copy of this conversation.',
        `When it starts, a peer can read this objective with all its tasks and the whole room. ${history} It cannot read the other objectives of the group.`,
        'Your approval also covers later access: everything added to this objective and the room. An agent can also invite the peer to another objective of the group, with its past and future work, without asking you again.',
        'Each peer adds to the usage of the account that serves it, and what the peer reads goes to the provider under that account. It can be any connected account of the provider of its model. Harness can skip or leave an account at its usage limit, even a preferred one.',
        `The group board is at revision ${revision} and this objective is at revision ${objective}. They count separately. If the group, its room or its board changes before you approve, no peer starts and this question stays open.`,
        'The current readers keep their access and can read what the new peers post in the room. This approval adds no other thread.',
        'Each peer starts on its own, so one can start while another waits or fails. A saved start does not mean that the peer has started.',
      ],
      [
        ...peers.flat(),
        ...teamSections(proposal, name),
        ...readerSections('Current reader', readers),
      ],
    ),
  }
})

const recoveryQuestion = (
  proposal: BoardProposal,
  { objective, revision, task, attempt, member, run, title, expected }: BoardRecovery,
  name: string,
  readers: ReadonlyArray<Reader>,
) => {
  const claimant = readers.find(({ id }) => id === member)

  const claimedBy =
    claimant === undefined
      ? 'a thread that is not in this group now'
      : claimant.title === null
        ? 'an untitled thread'
        : quoted(claimant.title)

  return {
    question: `Reopen the suspended task ${quoted(title)}? This permanently retires the attempt that holds it. You cannot undo this.`,
    options: [
      {
        label: recoverAttempt,
        description: 'Retires only the attempt shown and opens the task for a new claim.',
      },
      {
        label: keepSuspended,
        description: 'Changes nothing. The attempt keeps the task, and no thread can claim it.',
      },
    ],
    preview: previewOf(
      [
        'The attempt stopped without a result on the board. Its work can still be in files, branches or other places. Reopening the task does not undo any of it.',
        'The task reopens only if everything recorded for the attempt has ended, such as its commands and workers. Otherwise, the task stays suspended.',
        'Reopening does not complete the task. It has no result until a thread claims it again and finishes it. Nothing starts now. Tasks that depend on it stay blocked.',
        `This objective is at revision ${revision}. If the group, its room or its board changes before you approve, the task stays suspended and this question stays open.`,
      ],
      [
        ...section('Task', [quoted(title), `ID ${quoted(task)}`]),
        ...section('Expected result', textLines(expected)),
        ...section('Attempt to retire', [
          `ID ${quoted(attempt)}`,
          `Claimed by ${claimedBy}`,
          `Thread ID ${quoted(member)}`,
          `Run ID ${quoted(run)}`,
        ]),
        ...section('Objective', [`ID ${quoted(objective)}`, `Revision ${revision}`]),
        ...teamSections(proposal, name),
      ],
    ),
  }
}

const contentOf = (proposal: BoardProposal, name: string, readers: ReadonlyArray<Reader>) => {
  const { expansion, recovery } = proposal

  if (recovery) {
    return Effect.succeed(recoveryQuestion(proposal, recovery, name, readers))
  }

  return expansion
    ? expansionQuestion(proposal, expansion, name, readers)
    : Effect.succeed(formation(proposal, name, readers))
}

export const teamQuestion = Effect.fnUntraced(function* (
  proposal: BoardProposal,
  name: string,
  readers: ReadonlyArray<Reader>,
) {
  const content = yield* contentOf(proposal, name, readers)

  return yield* Schema.decodeEffect(Question)({ ...content, field: 'SingleChoice' }).pipe(
    Effect.mapError(() => new BoardError({ reason: 'Limit' })),
  )
})

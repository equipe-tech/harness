import { startTeamPeers, useTeamGroup } from '@harness/agent-loop/run-authority'
import { BoardError } from '@harness/contracts/board'
import type { BoardExpansion, BoardProposal } from '@harness/contracts/board'
import type { ThreadId } from '@harness/contracts/ids'
import { Question } from '@harness/contracts/question'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'

interface Reader {
  readonly id: ThreadId
  readonly title: string | null
}

type Placement = BoardExpansion['placements'][number]

const protection =
  'After this, a new thread can join the group only when an agent proposes it and you approve. No other thread can join or be restored to it, and neither the group nor its room can be deleted. You cannot undo this.'

const visible = (text: string) =>
  text.replaceAll(
    /(?! )[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu,
    (character) => `\\u{${(character.codePointAt(0) ?? 0).toString(16)}}`,
  )

const quoted = (text: string) => visible(JSON.stringify(text))

const mark = '| '

const section = (label: string, text: string) => [
  label,
  ...text.split(/\r\n?|\n/u).map((line) => mark + visible(line)),
]

const wrapped = (line: string) =>
  line.startsWith(mark)
    ? (line.slice(mark.length).match(/.{1,72}(?: |$)|.{1,72}/gu) ?? ['']).map((part) => mark + part)
    : [line]

const teamSections = ({ goal, criteria }: BoardProposal, name: string) => [
  ...section('Goal', goal),
  ...section('Criteria', criteria),
  ...section('Group', quoted(name)),
]

const readerSections = (label: string, readers: ReadonlyArray<Reader>) =>
  readers.flatMap(({ id, title }, index) =>
    section(
      `${label} ${index + 1} of ${readers.length}`,
      `${title === null ? 'Untitled' : quoted(title)}\nID ${quoted(id)}`,
    ),
  )

const previewOf = (paragraphs: ReadonlyArray<string>, sections: ReadonlyArray<string>) =>
  [...paragraphs.flatMap((paragraph) => [paragraph, '']), '```text', ...sections, '```'].join('\n')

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
      [...teamSections(proposal, name), ...readerSections('Reader', readers)].flatMap(wrapped),
    ),
  }
}

const peerFiles = ({ checkout, project }: CreateThread) => {
  switch (checkout._tag) {
    case 'Current':
      return Effect.succeed([`Works on the shared files in ${quoted(project)}`])
    case 'Worktree':
      return Effect.succeed([`Works on the shared files in ${quoted(checkout.path)}`])
    case 'NewWorktree': {
      const { base, fromRemote, name } = checkout

      return Effect.succeed([
        `New worktree from ${quoted(base)}${fromRemote ? ', fetched first' : ''}`,
        name === undefined ? 'New branch with an automatic name' : `New branch ${quoted(name)}`,
      ])
    }
    default:
      return Effect.fail(new BoardError({ reason: 'InvalidInput' }))
  }
}

const peerSections = Effect.fnUntraced(function* (
  { target, title, create }: Placement,
  index: number,
  count: number,
) {
  const { text, model, thinking, speed, account } = create

  const details = [
    quoted(title),
    `ID ${quoted(target)}`,
    ...(yield* peerFiles(create)),
    `Model ${quoted(model)}`,
    `Thinking ${quoted(thinking)}, speed ${quoted(speed)}`,
    account === undefined ? 'Default account' : `Account ${quoted(account)}`,
  ]

  return [
    ...section(`Peer ${index + 1} of ${count}`, details.join('\n')),
    ...section(`Instructions for peer ${index + 1}`, text),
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
      : `They can also read every room post so far, up to post ${sequence}, including posts addressed to other threads.`

  const peers = yield* Effect.forEach(placements, (placement, index) =>
    peerSections(placement, index, placements.length),
  )

  return {
    question: `Start ${count} in the group ${quoted(name)}? This gives access to everything in its room and board, past and future. You cannot take back what a peer has read.`,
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
        'Each peer is an independent thread with its own session and adds to the usage of the account shown with it. It gets the instructions below, not a copy of this conversation.',
        `New peers can read the whole board of the group, not only the objective below, and everything that is later added to the room and the board. ${history}`,
        `The group board is at revision ${revision} and this objective is at revision ${objective}. They count separately. If the group, its room or its board changes before you approve, no peer starts and this question stays open.`,
        'The current readers keep their access and can read what the new peers share there. This approval adds no other thread.',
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

export const teamQuestion = Effect.fnUntraced(function* (
  proposal: BoardProposal,
  name: string,
  readers: ReadonlyArray<Reader>,
) {
  const { expansion } = proposal

  const content = expansion
    ? yield* expansionQuestion(proposal, expansion, name, readers)
    : formation(proposal, name, readers)

  return yield* Schema.decodeEffect(Question)({ ...content, field: 'SingleChoice' }).pipe(
    Effect.mapError(() => new BoardError({ reason: 'Limit' })),
  )
})

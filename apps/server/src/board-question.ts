import { useTeamGroup } from '@harness/agent-loop/run-authority'
import { BoardError } from '@harness/contracts/board'
import type { BoardProposal } from '@harness/contracts/board'
import type { ThreadId } from '@harness/contracts/ids'
import { Question } from '@harness/contracts/question'
import { Effect, Schema } from 'effect'

interface Reader {
  readonly id: ThreadId
  readonly title: string | null
}

const protection =
  'After this, no thread can join or be restored to the group, and neither the group nor its room can be deleted. You cannot undo this.'

const visible = (text: string) =>
  text.replaceAll(
    /(?! )[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu,
    (character) => `\\u{${(character.codePointAt(0) ?? 0).toString(16)}}`,
  )

const quoted = (text: string) => visible(JSON.stringify(text))

const section = (label: string, text: string) => [
  label,
  ...text
    .split(/\r\n?|\n/u)
    .flatMap((line) => visible(line).match(/.{1,72}(?: |$)|.{1,72}/gu) ?? [''])
    .map((line) => `| ${line}`),
]

const teamPreview = (
  { audience, goal, criteria }: BoardProposal,
  name: string,
  readers: ReadonlyArray<Reader>,
) => {
  const history =
    audience.sequence === 0
      ? 'The room has no posts yet.'
      : `They can already read the room history, up to post ${audience.sequence}.`

  return [
    'This conversation is not shared. The readers listed below can see the goal and the criteria, and everything that is later added to the room and the board.',
    '',
    `${history} Using the group adds no readers and starts no runs.`,
    '',
    protection,
    '',
    '```text',
    ...section('Goal', goal),
    ...section('Criteria', criteria),
    ...section('Group', quoted(name)),
    ...readers.flatMap(({ id, title }, index) =>
      section(
        `Reader ${index + 1} of ${readers.length}`,
        `${title === null ? 'Untitled' : quoted(title)}\nID ${quoted(id)}`,
      ),
    ),
    '```',
  ].join('\n')
}

export const teamQuestion = (
  proposal: BoardProposal,
  name: string,
  readers: ReadonlyArray<Reader>,
): Effect.Effect<Question, BoardError> => {
  const count = readers.length === 1 ? '1 thread' : `${readers.length} threads`

  return Schema.decodeEffect(Question)({
    question: `Use the group ${quoted(name)} for this team? It has ${count} that can read the team's goal and work. ${protection}`,
    field: 'SingleChoice',
    options: [{ label: useTeamGroup }, { label: 'Keep it unchanged' }],
    preview: teamPreview(proposal, name, readers),
  }).pipe(Effect.mapError(() => new BoardError({ reason: 'Limit' })))
}

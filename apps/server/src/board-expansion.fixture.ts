import { InputId } from '@harness/contracts/ids'
import { Effect, Stream } from 'effect'
import type { Schema } from 'effect'

import { responseEnded, toolCall } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { answer, pendingQuestion } from './board-consent.fixture.ts'
import { reply, threadProject } from './scenario.test-utils.ts'
import { goal, planningServer, privateReference } from './team-board.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'

export const turn =
  (name: string, id: string, input: Schema.Json): Turn =>
  () =>
    Stream.make(toolCall(name, id, input), responseEnded('ToolUse'))

export const peers = [
  { title: 'Investigator', task: 'Reproduce the import failure', checkout: 'current' },
  { title: 'Reviewer', task: 'Check the change', checkout: 'current' },
]

export const proposed = { revision: 2, peers }
const start = turn('start_peers', 'propose', proposed)

export const plan = [
  turn('open_team', 'open', goal),
  turn('plan_board', 'create', {
    revision: 1,
    action: { _tag: 'Create', title: 'Reproduce', expected: 'Failing fixture', needs: [] },
  }),
  start,
]

export const opening = Effect.fnUntraced(function* (...turns: ReadonlyArray<Turn>) {
  const fixture = yield* threadProject
  const { id } = fixture
  const server = yield* planningServer(fixture, [...plan, ...turns, reply('Waiting.')])

  yield* server.execution.submit({
    id,
    inputId: InputId.make('team'),
    text: 'Form a team to investigate. ' + privateReference,
  })

  yield* server.execution.follow({ id, after: 0, resume: false }).pipe(Stream.runDrain)

  const pending = yield* pendingQuestion({ database: fixture.database, source: id }, server)

  const decide = (choice: string) =>
    server.execution.submit(
      answer(id, pending, { _tag: 'Answered', answers: [{ choices: [choice] }] }),
    )

  return { ...fixture, ...server, pending, decide, history: yield* server.store.read(id) }
})

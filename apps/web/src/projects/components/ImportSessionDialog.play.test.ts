import { expect, test } from 'bun:test'

import type {
  AgentSession,
  AgentSessionProject,
  AgentSessions,
  ImportedAgentSession,
} from '@harness/contracts/agent-session'
import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer } from 'effect'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { button } from '../../button-locator.fixture.ts'
import { ListAgentSessionProjects } from '../../queries/ListAgentSessionProjects.ts'
import { ListAgentSessions } from '../../queries/ListAgentSessions.ts'
import { ProjectDialogEvents } from '../project-dialog.ts'
import { ImportAgentSession } from '../session-commands.ts'
import { ImportSessionDialogNoDeps } from './ImportSessionDialog.ts'
import { run } from './project-dialog-play.test-utils.ts'

const now = Date.UTC(2026, 11, 20, 12)
const id = ThreadId.make('imported-thread')

const project = (name: string): AgentSessionProject => ({
  path: `/home/ana/${name}`,
  name,
  shown: `~/${name}`,
  providers: ['Claude'],
  sessions: 2,
  lastActiveAt: now,
})

const session = (title: string, fields: Partial<AgentSession> = {}): AgentSession => ({
  provider: 'Claude',
  session: title,
  title,
  messages: 4,
  omitted: 0,
  lastActiveAt: now - 3_600_000,
  branch: null,
  imported: false,
  ...fields,
})

const listing = (...sessions: ReadonlyArray<AgentSession>): AgentSessions => ({
  sessions,
  skipped: 0,
  scannedAt: now,
})

type World = {
  readonly projects?: Effect.Effect<ReadonlyArray<AgentSessionProject>, WorkspaceError>
  readonly sessions?: (path: string) => Effect.Effect<AgentSessions, WorkspaceError>
  readonly importSession?: Effect.Effect<ImportedAgentSession, WorkspaceError>
}

const dialog = (requests: Array<string>, world: World = {}) =>
  ImportSessionDialogNoDeps.pipe(
    Component.provide(
      Layer.mergeAll(
        ListAgentSessionProjects.toLayer(() =>
          Effect.map(world.projects ?? Effect.succeed([project('app')]), (projects) => ({
            projects,
            scannedAt: now,
            truncated: false,
          })),
        ),
        ListAgentSessions.toLayer(
          (request) =>
            world.sessions?.(request.project) ??
            Effect.succeed(listing(session('Fix the parser'), session('Add a page'))),
        ),
        ImportAgentSession.toLayer((request) =>
          Effect.andThen(
            Effect.sync(() => requests.push(`${request.project} ${request.session}`)),
            world.importSession ?? Effect.succeed({ id, outcome: 'Created' as const }),
          ),
        ),
      ),
    ),
  )

const option = (name: string) => HtmlLocator.role('option', { name: new RegExp(name, 'u') })

test('imports the chosen session once and opens its thread', () =>
  run(
    Effect.gen(function* () {
      const requests: Array<string> = []
      const reply = yield* Deferred.make<ImportedAgentSession>()

      const play = yield* HtmlPlay.make(
        dialog(requests, { importSession: Deferred.await(reply) }),
        {},
      )

      yield* play.click(option('Add a page'))

      yield* play.click(button('Import session'))

      yield* play.expect(button('Importing…')).toBeDisabled()

      play.root.send({ _tag: 'RequestedImport' })

      play.root.send({ _tag: 'SelectedSession', key: 'Claude:Fix the parser' })

      yield* Deferred.succeed(reply, { id, outcome: 'Created' as const })

      yield* play.expect(button('Importing…')).toHaveCount(1)

      expect(play.root.emitted).toEqual([ProjectDialogEvents.Imported({ id })])

      expect(requests).toEqual(['/home/ana/app Add a page'])
    }),
  ))

test('a failed import keeps the dialog and can be tried again', () =>
  run(
    Effect.gen(function* () {
      const requests: Array<string> = []

      const play = yield* HtmlPlay.make(
        dialog(requests, {
          importSession: Effect.fail(new WorkspaceError({ reason: 'NotFound' })),
        }),
        {},
      )

      yield* play.click(button('Import session'))

      yield* play
        .expect(HtmlLocator.role('alert'))
        .toHaveText('This session is no longer on this machine.')

      yield* play.click(button('Import session'))

      expect(requests).toHaveLength(2)
    }),
  ))

test('an imported session opens its thread and a long one says what stays behind', () =>
  run(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(
        dialog([], {
          sessions: () =>
            Effect.succeed(
              listing(session('Known', { imported: true }), session('Long', { omitted: 40 })),
            ),
        }),
        {},
      )

      yield* play.expect(button('Open thread')).toHaveCount(1)

      yield* play.click(option('Long'))

      yield* play.expect(button('Import session')).toHaveCount(1)

      yield* play
        .expect(
          Locator.text(
            'Keeps the first message and the latest ones. 40 messages stay only in the original session.',
          ),
        )
        .toHaveCount(1)
    }),
  ))

test('an older server and a machine without sessions explain the empty list', () =>
  run(
    Effect.gen(function* () {
      const outdated = yield* HtmlPlay.make(
        dialog([], { projects: Effect.fail(new WorkspaceError({ reason: 'ServerOutdated' })) }),
        {},
      )

      yield* outdated
        .expect(HtmlLocator.role('alert'))
        .toHaveText('The Harness server is older than this page. Update it, then try again.')

      const empty = yield* HtmlPlay.make(dialog([], { projects: Effect.succeed([]) }), {})

      yield* empty
        .expect(Locator.text('No Claude Code or Codex sessions on this machine.'))
        .toHaveCount(1)

      yield* empty.expect(button('Import session')).toBeDisabled()
    }),
  ))

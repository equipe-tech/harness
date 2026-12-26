import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import { Deferred, Effect, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { remoteReach } from './remote-commands.ts'
import type { RemoteCommand } from './remote-commands.ts'
import { run, serve, threadProject } from './scenario.test-utils.ts'

const commands: ReadonlyArray<readonly [string, ReturnType<typeof remoteReach>]> = [
  ['git push', 'Checkout'],
  ['git -C ../app push --force-with-lease origin HEAD', 'Checkout'],
  ['bun test && git push -u origin feat/log', 'Checkout'],
  ['gh pr create --fill', 'OpenInProject'],
  ['git push && gh pr create --fill', 'OpenInProject'],
  ['gh -R acme/app pr merge 12 --squash', 'OpenInProject'],
  ['gh pr close 12', 'OpenInProject'],
  ['gh pr reopen 12', 'Project'],
  ['gh pr ready 12', 'OpenInProject'],
  ['gh api repos/acme/app/pulls/12/merge -X PUT', 'OpenInProject'],
  ['gh pr view 12', undefined],
  ['gh pr checks 12 --watch', undefined],
  ['git stash push -m wip', undefined],
  ['git status', undefined],
]

test.each(commands)('knows what a command can change on GitHub: %s', (command, reach) => {
  expect(remoteReach(command)).toBe(reach)
})

test('reports a push from a code mode cell after its background command ends', () =>
  run(
    Effect.gen(function* () {
      const { fs, database, cwd, id } = yield* threadProject
      const release = yield* Deferred.make<void>()

      const provider = scriptedProvider([
        () =>
          Stream.make(
            toolCall('exec', 'push', {
              code: [
                'await tools.exec_command({',
                '  shell: "/bin/sh", login: false, yield_time_ms: 250,',
                '  cmd: "until test -e go; do sleep 0.05; done; : git push",',
                '})',
              ].join('\n'),
            }),
            responseEnded('ToolUse'),
          ),
        () =>
          Stream.fromEffect(Deferred.succeed(release, undefined)).pipe(
            Stream.drain,
            Stream.concat(Stream.make(assistantText('Pushed.'), responseEnded())),
          ),
      ])

      const execution = yield* serve(database, provider)
      const ended = yield* Deferred.make<RemoteCommand>()
      const heard: Array<RemoteCommand> = []

      execution.remoteCommands.subscribe((command) => {
        heard.push(command)

        Deferred.doneUnsafe(ended, Effect.succeed(command))
      })

      yield* execution.submit({ id, inputId: InputId.make('push'), text: 'Push.' })

      yield* Deferred.await(release)

      expect(heard).toEqual([])

      yield* fs.writeFileString(`${cwd}/go`, '')

      expect(yield* Deferred.await(ended)).toMatchObject({ thread: id, reach: 'Checkout' })
    }),
  ))

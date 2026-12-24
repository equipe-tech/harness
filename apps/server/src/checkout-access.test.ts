import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Fiber, FileSystem, Layer } from 'effect'

import { makeCheckoutAccess } from './checkout-access.ts'
import { git } from './git-checkout.ts'
import { failure, pollUntil, run } from './scenario.test-utils.ts'

const aliasedCheckout = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
  const database = join(directory, 'threads.sqlite')
  const physical = join(directory, 'worktrees')
  const alias = join(directory, 'alias')
  const root = join(physical, 'checkout ')
  const nested = join(alias, 'checkout ', 'client')

  yield* fs.makeDirectory(join(root, 'client'), { recursive: true })

  yield* fs.symlink(physical, alias)

  yield* git(root, ['init', '--quiet'])

  const catalog = yield* ThreadCatalog.pipe(
    Effect.provide(yield* Layer.build(threadCatalogLayer(database))),
  )

  const { checkout, reserveCommand } = makeCheckoutAccess(fs)

  return {
    catalog,
    checkout,
    database,
    fs,
    nested,
    command: reserveCommand(join(root, 'client')),
    use: checkout.use(nested),
    switchBranch: checkout.reserveSwitch(root, catalog),
  }
})

test('a repeated command release cannot unlock a checkout held by another command', () =>
  run(
    Effect.gen(function* () {
      const { command, switchBranch } = yield* aliasedCheckout
      const first = yield* command
      const second = yield* command

      first()

      first()

      expect(failure(yield* Effect.result(Effect.scoped(switchBranch)))).toMatchObject({
        reason: 'OpenRun',
      })

      second()

      const blocked = yield* Effect.scoped(
        switchBranch.pipe(Effect.andThen(Effect.result(command))),
      )

      expect(failure(blocked)).toMatchObject({ _tag: 'ToolFailure' })

      const next = yield* command

      second()

      expect(failure(yield* Effect.result(Effect.scoped(switchBranch)))).toMatchObject({
        reason: 'OpenRun',
      })

      next()

      yield* Effect.scoped(switchBranch)
    }),
  ))

test('finishing a switch releases only its own checkout', () =>
  run(
    Effect.gen(function* () {
      const { fs, checkout, catalog, use, switchBranch } = yield* aliasedCheckout
      const other = yield* fs.makeTempDirectoryScoped()

      yield* git(other, ['init', '--quiet'])

      yield* checkout.reserveSwitch(other, catalog)

      yield* Effect.scoped(switchBranch)

      yield* use

      expect(failure(yield* Effect.result(checkout.use(other)))).toMatchObject({ reason: 'Busy' })
    }),
  ))

test('a switch and a starting run exclude each other across a symlinked checkout root', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { use, switchBranch } = yield* aliasedCheckout
      const duringRun = yield* Effect.scoped(use.pipe(Effect.andThen(Effect.result(switchBranch))))

      const duringSwitch = yield* Effect.scoped(
        switchBranch.pipe(Effect.andThen(Effect.result(use))),
      )

      return { duringRun: failure(duringRun), duringSwitch: failure(duringSwitch) }
    }),
  )

  expect(result).toMatchObject({
    duringRun: { _tag: 'WorkspaceError', reason: 'OpenRun' },
    duringSwitch: { _tag: 'WorkspaceError', reason: 'Busy' },
  })
})

test('a persisted open run under a checkout alias blocks a switch until cancellation', async () => {
  const refused = await run(
    Effect.gen(function* () {
      const { catalog, database, nested, switchBranch } = yield* aliasedCheckout
      const runId = RunId.make('parked')
      const inputId = InputId.make('first')

      const id = yield* catalog.create({
        cwd: nested,
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
        systemPrompt: '',
      })

      const store = yield* ThreadStore.pipe(
        Effect.provide(yield* Layer.build(ThreadStore.sqlite(database))),
      )

      yield* store.appendBatch(id, [
        {
          _tag: 'InputQueued',
          inputId,
          text: 'Work',
          delivery: 'Interrupt',
          attachments: [],
          mentions: [],
        },
        { _tag: 'InputAccepted', runId, inputId },
        { _tag: 'RunPaused', runId, reason: 'ProviderFailed', message: 'Interrupted' },
      ])

      const attempt = yield* Effect.result(Effect.scoped(switchBranch))

      yield* store.append(id, { _tag: 'RunCancelled', runId })

      yield* Effect.scoped(switchBranch)

      return failure(attempt)
    }),
  )

  expect(refused).toMatchObject({ _tag: 'WorkspaceError', reason: 'OpenRun' })
})

test('a directory inspected before a switch is inspected again when the switch ends first', () =>
  run(
    Effect.gen(function* () {
      const { catalog, fs } = yield* aliasedCheckout
      const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
      const cwd = join(directory, 'client')
      const resolved = yield* Deferred.make<void>()
      const inspected: Array<string> = []

      yield* git(directory, ['init', '--quiet'])

      yield* fs.makeDirectory(cwd)

      const { checkout, useDirectory } = makeCheckoutAccess({
        ...fs,
        stat: (path) =>
          Effect.tap(fs.stat(path), ({ type }) => Effect.sync(() => inspected.push(type))),
        realPath: (path) =>
          path === cwd
            ? Effect.andThen(Deferred.await(resolved), Effect.succeed(cwd))
            : fs.realPath(path),
      })

      const starting = yield* useDirectory(cwd).pipe(
        Effect.result,
        Effect.scoped,
        Effect.forkChild({ startImmediately: true }),
      )

      yield* pollUntil(
        Effect.sync(() => inspected.length),
        (count) => count === 1,
      )

      yield* Effect.scoped(
        Effect.andThen(
          checkout.reserveSwitch(directory, catalog),
          Effect.andThen(fs.remove(cwd), fs.writeFileString(cwd, 'not a directory')),
        ),
      )

      yield* Deferred.succeed(resolved, undefined)

      expect(failure(yield* Fiber.join(starting))).toMatchObject({ reason: 'InvalidSettings' })
      expect(inspected).toEqual(['Directory', 'File'])

      yield* Effect.scoped(checkout.reserveSwitch(directory, catalog))
    }),
  ))

import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { environmentHeader } from '@harness/contracts/workspace-environment'
import { workspaceScopeHeader } from '@harness/contracts/workspace-rpc'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem, Redacted } from 'effect'

import { loadEnvironmentId } from './environment-identity.ts'
import { previewProjectFolders } from './preview-project-folders.ts'
import { run } from './scenario.test-utils.ts'
import { serveWorkspace } from './server.ts'
import { localWorkspace } from './workspace.ts'

const pair = Effect.fnUntraced(function* (database: string, sessionKey: Uint8Array, bound = true) {
  const token = Redacted.make(crypto.randomUUID())

  const { url, pairingLink } = yield* serveWorkspace({
    port: 0,
    token,
    sessionKey,
    ...(bound && { environmentId: yield* loadEnvironmentId(database) }),
    workspace: localWorkspace(database, yield* makeThreadAuthority),
    folders: previewProjectFolders,
  })

  if (!pairingLink) {
    return yield* Effect.die('Missing pairing link')
  }

  const code = new URLSearchParams(new URL(yield* pairingLink).hash.slice(1)).get('token')

  const redeem = Effect.promise(async () => {
    const response = await fetch(new URL('/session', url), {
      method: 'POST',
      headers: { Origin: url.origin },
      body: code,
    })

    await response.text()

    return {
      status: response.status,
      scope: response.headers.get(workspaceScopeHeader),
      legacy: response.headers.get('x-harness-legacy-workspace-scope'),
    }
  })

  const wrong = yield* Effect.promise(async () => {
    const response = await fetch(new URL('/pairing', url), {
      method: 'POST',
      headers: {
        origin: url.origin,
        authorization: `Bearer ${Redacted.value(token)}`,
        [environmentHeader]: crypto.randomUUID(),
      },
    })

    return { status: response.status, body: await response.text() }
  })

  return { paired: yield* redeem, reused: yield* redeem, wrong }
}, Effect.scoped)

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const database = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
  const key = crypto.getRandomValues(new Uint8Array(32))
  const legacy = yield* pair(database, key, false)
  const first = yield* pair(database, key)
  const restarted = yield* pair(database, key)

  return { legacy, first, restarted }
})

let result: Effect.Success<typeof scenario>

beforeAll(async () => {
  result = await run(scenario)
})

test('a fresh pairing after a server restart preserves the bound draft scope', () => {
  const firstScope = result.first.paired.scope
  const restartedScope = result.restarted.paired.scope

  expect(firstScope).toMatch(/^[\w-]+$/u)
  expect(restartedScope).toBe(firstScope)
})

test('only a successful bound pairing proves the previous draft scope for this key', () => {
  const { legacy, first } = result

  expect(legacy.paired.scope).toMatch(/^[\w-]+$/u)
  expect(legacy.paired.legacy).toBeNull()
  expect(first.paired.legacy).toBe(legacy.paired.scope)
  expect(first.paired.scope).not.toBe(legacy.paired.scope)
  expect(first.reused).toEqual({ status: 401, scope: null, legacy: null })
})

test('refuses to issue a pairing code for another environment even to the local CLI', () => {
  expect(result.first.wrong).toEqual({ status: 403, body: '' })
  expect(result.legacy.wrong).toEqual({ status: 403, body: '' })
})

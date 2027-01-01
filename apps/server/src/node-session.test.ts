import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { environmentHeader } from '@harness/contracts/workspace-environment'
import { workspaceScopeHeader } from '@harness/contracts/workspace-rpc'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem, Layer, Redacted, Stream } from 'effect'

import { NodeSession } from './browser-session.ts'
import { loadEnvironmentId } from './environment-identity.ts'
import { connect } from './environment-node.fixture.ts'
import { GitHubRepositories } from './github-repositories.ts'
import { previewProjectFolders } from './preview-project-folders.ts'
import { run } from './scenario.test-utils.ts'
import { serveWorkspace } from './server.ts'
import { localWorkspace } from './workspace.ts'

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const database = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
  const id = yield* loadEnvironmentId(database)
  const cli = crypto.randomUUID()

  const { url } = yield* serveWorkspace({
    port: 0,
    token: Redacted.make(cli),
    sessionKey: crypto.getRandomValues(new Uint8Array(32)),
    environmentId: id,
    workspace: localWorkspace(database, yield* makeThreadAuthority),
    folders: previewProjectFolders,
    repositories: Layer.succeed(GitHubRepositories, {
      list: () => Effect.succeed({ listedAt: 0, repositories: [] }),
      organizations: () => Effect.succeed([]),
      clone: () => Stream.empty,
      checkOrigin: () => NodeSession,
    }),
  })

  const issue = (token: string, node: boolean) =>
    fetch(new URL('/pairing', url), {
      method: 'POST',
      headers: {
        origin: url.origin,
        authorization: `Bearer ${token}`,
        ...(node && { [environmentHeader]: id }),
      },
    })

  const redeem = (node: boolean) =>
    Effect.promise(async () => {
      const grant = await issue(cli, node)

      const link = new URL(await grant.text())

      const response = await fetch(new URL('/session', url), {
        method: 'POST',
        headers: { origin: url.origin, ...(!node && { [environmentHeader]: id }) },
        body: new URLSearchParams(link.hash.slice(1)).get('token'),
      })

      return { session: await response.text(), scope: response.headers.get(workspaceScopeHeader) }
    })

  const inspect = Effect.fnUntraced(function* (session: string) {
    const client = yield* connect({
      _tag: 'Paired',
      expected: id,
      origin: url.origin,
      token: Redacted.make(session),
    })

    return yield* client.rpc.CheckGitHubProjectOrigin(
      { owner: 'team', name: 'project', path: '/project' },
      { headers: { [environmentHeader]: id } },
    )
  })

  const node = yield* redeem(true)
  const browser = yield* redeem(false)

  return {
    node: yield* inspect(node.session),
    browser: yield* inspect(browser.session),
    nodeScope: node.scope,
    reissue: (yield* Effect.promise(() => issue(node.session, false))).status,
    elevate: (yield* Effect.promise(() => issue(browser.session, true))).status,
  }
})

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await run(scenario)
})

test('the RPC sees the CLI grant rather than a redemption or RPC header', () => {
  expect(observed.node).toBe(true)
  expect(observed.browser).toBe(false)
  expect(observed.nodeScope).toBeNull()
})

test('neither a node nor a browser can issue a pairing code for another purpose', () => {
  expect(observed.reissue).toBe(403)
  expect(observed.elevate).toBe(403)
})

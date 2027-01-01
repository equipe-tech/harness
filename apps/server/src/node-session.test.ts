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
      adopt: () => Effect.never,
      clone: () => Stream.empty,
      checkOrigin: () => NodeSession,
    }),
  })

  const bound = { [environmentHeader]: id }
  const capability = 'x-harness-pairing-capability'
  const projects = { [capability]: 'node-projects' }
  const nodeRequest = { ...bound, ...projects }

  const issue = (token: string, headers: Record<string, string>) =>
    fetch(new URL('/pairing', url), {
      method: 'POST',
      headers: { origin: url.origin, authorization: `Bearer ${token}`, ...headers },
    })

  const status = (token: string, headers: Record<string, string>) =>
    Effect.promise(async () => (await issue(token, headers)).status)

  const redeem = (headers: Record<string, string>) =>
    Effect.promise(async () => {
      const grant = await issue(cli, headers)

      const link = new URL(await grant.text())

      const response = await fetch(new URL('/session', url), {
        method: 'POST',
        headers: { origin: url.origin, ...nodeRequest },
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
      { headers: nodeRequest },
    )
  })

  const node = yield* redeem(nodeRequest)
  const monitor = yield* redeem(bound)
  const browser = yield* redeem({})

  return {
    node: yield* inspect(node.session),
    monitor: yield* inspect(monitor.session),
    browser: yield* inspect(browser.session),
    nodeScope: node.scope,
    reissue: yield* status(node.session, {}),
    elevate: yield* status(browser.session, nodeRequest),
    unbound: yield* status(cli, projects),
    wrong: yield* status(cli, { ...projects, [environmentHeader]: crypto.randomUUID() }),
    unknown: yield* status(cli, { ...bound, [capability]: 'unknown' }),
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

test('an environment-only monitor cannot opt in to the node purpose at redemption', () => {
  expect(observed.monitor).toBe(false)
})

test('a capability requires a matching environment and an explicitly supported purpose', () => {
  expect(observed.unbound).toBe(403)
  expect(observed.wrong).toBe(403)
  expect(observed.unknown).toBe(403)
})

test('neither a node nor a browser can issue a pairing code for another purpose', () => {
  expect(observed.reissue).toBe(403)
  expect(observed.elevate).toBe(403)
})

import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Stream } from 'effect'
import { HttpClient, HttpClientResponse, HttpServerRequest } from 'effect/http'
import type { HttpClientError } from 'effect/http'

import { remoteStart } from '../../server/src/remote-project.fixture.ts'
import { WorkspaceLive } from '../../web/src/workspace/services/WorkspaceClient.ts'
import type { OpenWatch } from '../../web/src/workspace/services/WorkspaceClient.ts'
import { nodeCommand, nodeWatch } from './node-rpc.ts'

const inspect = HttpClient.makeWith<
  HttpClientError.HttpClientError,
  never,
  HttpClientError.HttpClientError,
  never
>(
  (input) =>
    Effect.gen(function* () {
      const request = yield* input
      const body = yield* HttpServerRequest.fromClientRequest(request).json.pipe(Effect.orDie)

      return HttpClientResponse.fromWeb(request, Response.json(body))
    }),
  Effect.succeed,
)

const send = (tag: Parameters<typeof nodeCommand>[0]['tag'], payload: unknown) =>
  nodeCommand({ _tag: 'Request', id: 42, tag, payload }).pipe(
    Effect.provideService(HttpClient.HttpClient, inspect),
  )

const id = ThreadId.make('chat')

const draft = {
  ...remoteStart,
  project: '/work/atlas',
  inputId: InputId.make('remote'),
  model: 'stub',
  thinking: 'low',
  speed: 'standard',
  text: 'Start',
  account: 'node-work',
}

test.each([
  ['CreateThread', draft],
  ['CreateThreadInGroup', { ...draft, group: 'one' }],
  ['GetRemoteThreadStart', draft],
  ['UpdateThreadSettings', { id, account: 'node-work' }],
  ['UpdateThreadSettings', { id, account: null }],
] as const)('%s keeps the selected account ID without adding credentials', async (tag, payload) => {
  const body = await Effect.runPromise(send(tag, payload))

  expect(JSON.parse(body)).toEqual({ _tag: 'Request', id: 42, tag, payload, headers: [] })
})

test.each([
  ['CreateThread', { ...draft, account: { token: 'forbidden' } }],
  ['UpdateThreadSettings', { id, account: 'node-work', apiKey: 'forbidden' }],
  ['UpdateThreadSettings', { id, account: '' }],
  ['GetThread', { id, account: 'node-work' }],
] as const)('%s refuses account data outside its contract', async (tag, payload) => {
  const error = await Effect.runPromise(Effect.flip(send(tag, payload)))

  expect(error.reason).toBe('InvalidInput')
})

const opens =
  (reason: 'NotFound' | 'Unavailable'): OpenWatch =>
  () =>
    Stream.fail(new WorkspaceError({ reason }))

test.each([
  ['WatchThread', { id }, 'NotFound'],
  ['WatchWorkspace', null, 'Unavailable'],
] as const)('%s opens on the socket kept for its kind', async (tag, payload, reason) => {
  const error = await nodeWatch({ _tag: 'Request', id: 42, tag, payload }, opens('NotFound')).pipe(
    Stream.runDrain,
    Effect.flip,
    Effect.provideService(WorkspaceLive, {
      open: opens('Unavailable'),
      standby: Effect.die('Unexpected standby'),
    }),
    Effect.runPromise,
  )

  expect(error.reason).toBe(reason)
})

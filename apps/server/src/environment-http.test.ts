import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import { environmentPath } from '@harness/contracts/workspace-environment'
import { workspaceRpcPath, workspaceUploadPath } from '@harness/contracts/workspace-rpc'
import { Effect, Redacted } from 'effect'
import type { HttpClientRequest } from 'effect/http'

import { workspaceRecovered } from '../../web/src/workspace/services/workspace-recovery.ts'
import { workspaceFailure } from '../../web/src/workspace/services/WorkspaceClient.ts'
import { upload } from './attachments.fixture.ts'
import { connect, id, node } from './environment-node.fixture.ts'
import { run } from './scenario.test-utils.ts'

const fixture = Effect.suspend(() => node('Reply', crypto.getRandomValues(new Uint8Array(32))))

test('an unsupported HTTP proof endpoint reaches the caller as ServerOutdated', () =>
  run(
    Effect.gen(function* () {
      const { target } = yield* fixture
      const client = yield* connect(target, () => new Response(null, { status: 404 }))

      const rejected = yield* client.rpc
        .GetThread({ id })
        .pipe(Effect.mapError(workspaceFailure), Effect.flip)

      expect(rejected.reason).toBe('ServerOutdated')
      expect(client.requests.map(({ path }) => path)).toEqual(['/environment'])
      expect(client.locked()).toBe(false)
    }),
  ))

test.each([workspaceRpcPath, workspaceUploadPath])(
  'a replaced HTTP listener at %s cannot read the payload or forge a reply',
  (path) =>
    run(
      Effect.gen(function* () {
        const { target } = yield* fixture
        let replaced = false

        const client = yield* connect(target, undefined, undefined, () =>
          replaced ? new Response('[]', { status: 200 }) : undefined,
        )

        yield* client.rpc.GetThread({ id })

        replaced = true

        const result =
          path === workspaceRpcPath
            ? yield* Effect.exit(
                client.rpc.SubmitThreadInput({
                  id,
                  inputId: InputId.make('private-input'),
                  text: 'Private message',
                }),
              )
            : yield* Effect.exit(client.rpc.UploadAttachment(upload))

        expect(result._tag).toBe('Failure')
        expect(client.requests.slice(2).map((request) => request.path)).toEqual([path])

        for (const request of client.requests.slice(2)) {
          expect(request.credential).toBe(false)
          expect(request.body).not.toContain(Redacted.value(target.token))

          expect(request.body).not.toMatch(
            /same-thread|private-input|Private message|UploadAttachment/u,
          )
        }

        expect(client.locked()).toBe(false)
      }),
    ),
)

const replay = (request: HttpClientRequest.HttpClientRequest) =>
  Effect.promise(async () => {
    if (request.body._tag !== 'Uint8Array') {
      throw new Error('Expected RPC body')
    }

    const duplicate = await fetch(request.url, {
      method: 'POST',
      headers: request.headers,
      body: Uint8Array.from(request.body.body),
    })

    return duplicate.status
  })

test('the server refuses a captured channel sequence after its first dispatch', () =>
  run(
    Effect.gen(function* () {
      const { target } = yield* fixture
      const sent: Array<HttpClientRequest.HttpClientRequest> = []

      const client = yield* connect(target, undefined, undefined, (request) => {
        sent.push(request)

        return undefined
      })

      yield* client.rpc.GetThread({ id })

      const request = sent[1]

      if (!request) {
        return yield* Effect.die('Missing protected request')
      }

      expect(yield* replay(request)).toBe(401)
    }),
  ))

test.each([environmentPath, workspaceRpcPath])(
  'a 401 on recovery at %s leaves the paired session alone',
  (refused) =>
    run(
      Effect.gen(function* () {
        const { target } = yield* fixture
        const done = Promise.withResolvers<void>()

        const client = yield* connect(target, undefined, undefined, (request) => {
          if (new URL(request.url).pathname === refused) {
            done.resolve()

            return new Response(null, { status: 401 })
          }

          return undefined
        })

        yield* workspaceRecovered(
          { cause: 'SocketCloseError', start: 0n, connectedMs: 10, hadLiveWorkspace: true },
          { threads: [], rooms: [], preview: false },
        ).pipe(Effect.provideContext(client.context))

        yield* Effect.promise(() => done.promise)

        yield* client.close

        expect(client.locked()).toBe(false)
        expect(client.blocked()).toBe(false)
      }),
    ),
)

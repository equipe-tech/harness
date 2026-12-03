import { Deferred, Effect, Exit, Redacted, Schema } from 'effect'

import { SignInFailed } from './chatgpt-auth-error.ts'
import { callbackPath } from './chatgpt-oauth.ts'

const page = (status: number, body: string) =>
  new Response(body, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    },
  })

const handleCallback = (
  request: Request,
  state: string,
  authorization: Deferred.Deferred<Redacted.Redacted<string>, SignInFailed>,
  completed: Deferred.Deferred<boolean>,
) => {
  const url = new URL(request.url)

  if (request.method !== 'GET' || url.pathname !== callbackPath) {
    return page(404, 'Not found.')
  }

  if (url.searchParams.get('state') !== state) {
    return page(400, 'Invalid sign-in state.')
  }

  if (url.searchParams.has('error')) {
    const denied = Deferred.doneUnsafe(
      authorization,
      Effect.fail(new SignInFailed({ reason: 'Denied' })),
    )

    return denied
      ? page(400, 'ChatGPT denied sign-in. Return to Harness.')
      : page(409, 'Authorization already received.')
  }

  const code = url.searchParams.get('code')

  if (!code) {
    return page(400, 'Missing authorization code.')
  }

  if (!Deferred.doneUnsafe(authorization, Effect.succeed(Redacted.make(code)))) {
    return page(409, 'Authorization already received.')
  }

  return Effect.runPromise(Deferred.await(completed)).then((success) =>
    success
      ? page(200, 'Signed in to ChatGPT. Return to Harness.')
      : page(502, 'Could not complete ChatGPT sign-in. Return to Harness.'),
  )
}

const ipv6Unavailable = Schema.is(
  Schema.Struct({
    code: Schema.Literals(['EAFNOSUPPORT', 'EADDRNOTAVAIL']),
  }),
)

const unavailable = () => new SignInFailed({ reason: 'CallbackUnavailable' })

const flushCallback = Effect.promise(
  () =>
    new Promise<void>((resolve) => {
      setImmediate(resolve)
    }),
)

export const chatGptCallback = Effect.fn(function* (state: string, port: number) {
  const authorization = yield* Deferred.make<Redacted.Redacted<string>, SignInFailed>()
  const completed = yield* Deferred.make<boolean>()

  const listen = (hostname: '127.0.0.1' | '::1', port: number) =>
    Effect.acquireRelease(
      Effect.try({
        try: () =>
          Bun.serve({
            hostname,
            port,
            reusePort: false,
            fetch: (request) => handleCallback(request, state, authorization, completed),
          }),
        catch: (error) => error,
      }),
      (server) => Effect.promise(() => server.stop(true)),
    )

  const ipv4 = yield* listen('127.0.0.1', port).pipe(Effect.mapError(unavailable))
  const boundPort = ipv4.port

  if (boundPort === undefined) {
    return yield* Effect.fail(unavailable())
  }

  yield* listen('::1', boundPort).pipe(
    Effect.asVoid,
    Effect.catchIf(ipv6Unavailable, () => Effect.void),
    Effect.mapError(unavailable),
  )

  yield* Effect.addFinalizer((exit) =>
    Deferred.succeed(completed, Exit.isSuccess(exit)).pipe(Effect.andThen(flushCallback)),
  )

  return { port: boundPort, code: Deferred.await(authorization) }
})

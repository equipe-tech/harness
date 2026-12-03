import { Deferred, Effect, Redacted } from 'effect'

import { SignInFailed } from './chatgpt-auth-error.ts'
import { callbackPath, callbackPort } from './chatgpt-oauth.ts'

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
  result: Deferred.Deferred<Redacted.Redacted<string>, SignInFailed>,
) => {
  const url = new URL(request.url)

  if (request.method !== 'GET' || url.pathname !== callbackPath) {
    return page(404, 'Not found.')
  }

  if (url.searchParams.get('state') !== state) {
    return page(400, 'Invalid sign-in state.')
  }

  if (url.searchParams.has('error')) {
    Deferred.doneUnsafe(result, Effect.fail(new SignInFailed({ reason: 'Denied' })))

    return page(400, 'ChatGPT denied sign-in. Return to Harness.')
  }

  const code = url.searchParams.get('code')

  if (!code) {
    return page(400, 'Missing authorization code.')
  }

  if (!Deferred.doneUnsafe(result, Effect.succeed(Redacted.make(code)))) {
    return page(409, 'Authorization already received.')
  }

  return page(200, 'Authorization received. Return to Harness to finish sign-in.')
}

export const chatGptCallback = Effect.fn(function* (state: string) {
  const result = yield* Deferred.make<Redacted.Redacted<string>, SignInFailed>()

  yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        Bun.serve({
          hostname: '127.0.0.1',
          port: callbackPort,
          reusePort: false,
          fetch: (request) => handleCallback(request, state, result),
        }),
      catch: () => new SignInFailed({ reason: 'CallbackUnavailable' }),
    }),
    (server) => Effect.promise(() => server.stop()),
  )

  return Deferred.await(result)
})

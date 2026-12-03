import { BunRuntime } from '@effect/platform-bun'
import { Cause, Console, DateTime, Effect, Redacted } from 'effect'

import { ChatGptAuth } from '../src/chatgpt-auth.ts'
import type { ChatGptSignInPrompt } from '../src/chatgpt-auth.ts'

const showPrompt = (prompt: ChatGptSignInPrompt) =>
  prompt._tag === 'Browser'
    ? Console.log(`Open this URL in your browser to sign in to ChatGPT:\n${prompt.url}`)
    : Console.log(`Open ${prompt.url} and enter this code: ${Redacted.value(prompt.userCode)}`)

const run = Effect.gen(function* () {
  const auth = yield* ChatGptAuth
  const [command, extra] = process.argv.slice(2)

  switch (extra === undefined ? command : undefined) {
    case 'sign-in':
    case 'device': {
      const state = yield* auth.signIn({
        method: command === 'device' ? 'Device' : 'Browser',
        onPrompt: showPrompt,
      })

      return yield* Console.log(`Signed in to ChatGPT as ${state.accountId}.`)
    }
    case 'status': {
      const state = yield* auth.status

      return yield* Console.log(
        state._tag === 'SignedOut'
          ? 'Signed out of ChatGPT.'
          : `ChatGPT account: ${state.accountId}\nAccess token expires: ${DateTime.formatIso(state.expiresAt)}`,
      )
    }
    case 'sign-out': {
      yield* auth.signOut

      return yield* Console.log('Signed out of ChatGPT.')
    }
    default:
      yield* Console.error(
        'Usage: bun packages/provider-codex/scripts/sign-in.ts sign-in|device|status|sign-out',
      )

      process.exitCode = 1
  }
})

BunRuntime.runMain(
  run.pipe(
    Effect.tapError((error) => {
      if (error._tag === 'StoreUnavailable') {
        if (error.reason === 'LockTimeout') {
          return Console.error(
            'Another Harness process is still changing the ChatGPT sign-in. Try again.',
          )
        }

        if (error.reason === 'LockFailed') {
          return Console.error(
            'Could not open or use the ChatGPT credential lock file at ~/.harness/chatgpt.lock.',
          )
        }

        return error.reason === 'InvalidCredential'
          ? Console.error(
              'The saved ChatGPT credential is unreadable. Sign in again to replace it.',
            )
          : Console.error(`Could not access the OS credential store (${error.reason}).`)
      }

      if (error.reason === 'CallbackUnavailable') {
        return Console.error(
          'Could not start the ChatGPT callback on port 1455. Free the port or use the device command.',
        )
      }

      if (error.reason === 'DeviceUnavailable') {
        return Console.error(
          'ChatGPT device sign-in is unavailable. Check your ChatGPT security settings or use browser sign-in.',
        )
      }

      return Console.error(`ChatGPT sign-in failed (${error.reason}).`)
    }),
    Effect.provide(ChatGptAuth.layerBun),
    Effect.tapCause((cause) =>
      Cause.hasDies(cause) ? Console.error(Cause.pretty(cause)) : Effect.void,
    ),
  ),
  { disableErrorReporting: true },
)

import { BunRuntime } from '@effect/platform-bun'
import { Cause, Console, DateTime, Effect, Redacted } from 'effect'

import type { SignedOut } from '../src/chatgpt-auth-error.ts'
import { ChatGptAuth } from '../src/chatgpt-auth.ts'
import type { ChatGptSignInPrompt, SignedIn } from '../src/chatgpt-auth.ts'
import { ChatGptAccountId } from '../src/credential-store.ts'

const showPrompt = (prompt: ChatGptSignInPrompt) =>
  prompt._tag === 'Browser'
    ? Console.log(`Open this URL in your browser to sign in to ChatGPT:\n${prompt.url}`)
    : Console.log(`Open ${prompt.url} and enter this code: ${Redacted.value(prompt.userCode)}`)

const describe = ({ accountId, email }: SignedIn) =>
  email === undefined ? accountId : `${email} (${accountId})`

const usage =
  'Usage: bun packages/provider-codex/scripts/sign-in.ts sign-in|device|status|sign-out [account]|default <account>'

const signIn = (method: 'Browser' | 'Device') =>
  Effect.gen(function* () {
    const auth = yield* ChatGptAuth
    const state = yield* auth.signIn({ method, onPrompt: showPrompt })

    yield* Console.log(`Signed in to ChatGPT as ${describe(state)}.`)
  })

const status = Effect.gen(function* () {
  const accounts = yield* (yield* ChatGptAuth).accounts

  yield* Console.log(
    accounts.length === 0
      ? 'Signed out of ChatGPT.'
      : accounts
          .map(
            (state, index) =>
              `${index === 0 ? 'Default' : 'Account'}: ${describe(state)}, access token expires ${DateTime.formatIso(state.expiresAt)}`,
          )
          .join('\n'),
  )
})

const signOut = (accountId: ChatGptAccountId | undefined) =>
  Effect.gen(function* () {
    yield* (yield* ChatGptAuth).signOut(accountId)

    yield* Console.log(
      accountId === undefined
        ? 'Signed out of every ChatGPT account.'
        : `Signed out of ChatGPT account ${accountId}.`,
    )
  })

const setDefault = (accountId: ChatGptAccountId) =>
  Effect.gen(function* () {
    yield* (yield* ChatGptAuth).setDefault(accountId)

    yield* Console.log(`ChatGPT account ${accountId} is now the default.`)
  })

const showUsage = Effect.sync(() => {
  process.exitCode = 1
}).pipe(Effect.andThen(Console.error(usage)))

type Action = Effect.Effect<void, Effect.Error<ReturnType<typeof signIn>> | SignedOut, ChatGptAuth>

const actions = new Map<string, (accountId: ChatGptAccountId | undefined) => Action | undefined>([
  ['sign-in', (accountId) => (accountId === undefined ? signIn('Browser') : undefined)],
  ['device', (accountId) => (accountId === undefined ? signIn('Device') : undefined)],
  ['status', (accountId) => (accountId === undefined ? status : undefined)],
  ['sign-out', signOut],
  ['default', (accountId) => (accountId === undefined ? undefined : setDefault(accountId))],
])

const action = ([command = '', account, ...extra]: ReadonlyArray<string>): Action => {
  const accountId = account === undefined ? undefined : ChatGptAccountId.make(account)
  const chosen = extra.length === 0 ? actions.get(command)?.(accountId) : undefined

  return chosen ?? showUsage
}

const run = action(process.argv.slice(2))

BunRuntime.runMain(
  run.pipe(
    Effect.tapError((error) => {
      if (error._tag === 'SignedOut') {
        return Console.error('That ChatGPT account is not signed in.')
      }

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

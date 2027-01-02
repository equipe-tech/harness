import { spawnGit } from '@harness/thread-runtime/git-executable'
import { Effect, Option, Redacted, Schema } from 'effect'

import { gitProcess } from './git-checkout.ts'
import { stopGit } from './git-read.ts'
import { gitHubCredential, gitHubHost, nonInteractive } from './github-cli.ts'

const environment = {
  ...nonInteractive,
  GCM_INTERACTIVE: 'never',
  GIT_ASKPASS: '',
  SSH_ASKPASS: 'false',
  SSH_ASKPASS_REQUIRE: 'force',
  GIT_ALLOW_PROTOCOL: 'https:ssh',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_SSL_NO_VERIFY: undefined,
}

const transport = (url: string) =>
  [
    [`http.${url}.followRedirects`, 'false'],
    [`http.${url}.sslVerify`, 'true'],
  ] as const

const gitHubLogin = [
  [gitHubCredential.key, ''],
  [gitHubCredential.key, gitHubCredential.helper],
] as const

const usesGitHubHttps = (url: string) => {
  const { protocol, host } = URL.parse(url) ?? {}

  return protocol === 'https:' && host === gitHubHost
}

const decodeTraceEvent = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      event: Schema.String,
      sid: Schema.String,
      code: Schema.optionalKey(Schema.Int),
      msg: Schema.optionalKey(Schema.String),
    }),
  ),
)

const absenceHelper =
  '!f() { grep -E "^(username|password)=" >/dev/null; code=$?; echo quit=1; test $code -eq 1; }; f'

const absence = `credential helper '${absenceHelper}' told us to quit`

const provesAbsence = (trace: string) => {
  const events = trace.split('\n').flatMap((line) => Option.toArray(decodeTraceEvent(line)))
  const own = events.filter(({ sid }) => sid === events[0]?.sid)
  const started = own.filter(({ event }) => event === 'child_start')
  const ended = own.filter(({ event }) => event === 'child_exit')

  return (
    started.length === ended.length &&
    ended.every(({ code }) => code === 0) &&
    own.some(({ event, msg }) => event === 'error' && msg === absence)
  )
}

const lacksCredential = (project: string, url: string) =>
  Effect.acquireUseRelease(
    Effect.try(() =>
      spawnGit(['-c', `${gitHubCredential.key}=${absenceHelper}`, 'credential', 'fill'], {
        cwd: project,
        env: { ...gitProcess(project).env, ...environment, LC_ALL: 'C', GIT_TRACE2_EVENT: '1' },
        stdin: Buffer.from(`url=${url}\n\n`),
        stdout: 'ignore',
        stderr: 'pipe',
      }),
    ),
    (child) => Effect.tryPromise(() => child.stderr.text()),
    (child) => Effect.promise(() => stopGit(child)),
  ).pipe(
    Effect.map(provesAbsence),
    Effect.timeout('15 seconds'),
    Effect.orElseSucceed(() => false),
  )

export const remoteStartAccess = Effect.fnUntraced(function* (
  project: string,
  url: Redacted.Redacted<string>,
) {
  const origin = Redacted.value(url)
  const signIn = usesGitHubHttps(origin) && (yield* lacksCredential(project, origin))

  return { environment, config: [...transport(origin), ...(signIn ? gitHubLogin : [])] }
})

const refusals = [
  /fatal: could not read (?:Username|Password) for /mu,
  /fatal: unable to get password from user$/mu,
  /fatal: credential helper '.*' told us to quit$/mu,
  /fatal: Authentication failed for /mu,
  /fatal: repository '.*' not found$/mu,
  /fatal: unable to access '.*': The requested URL returned error: 40[134]$/mu,
  /^error: RPC failed; HTTP 40[134] /mu,
  /^ERROR: Repository not found\./mu,
  /^\S+: Permission denied \(publickey/mu,
]

export const refusedAccess = (message: string) => refusals.some((refusal) => refusal.test(message))

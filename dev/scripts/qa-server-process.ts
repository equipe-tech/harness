const denyCredentials = () => {
  appendFileSync(folder + '/credentials.log', 'Credential store access denied\n')

  throw new Error('QA must not access the system credential store.')
}

Object.defineProperty(Bun, 'secrets', {
  value: Object.freeze({ get: denyCredentials, set: denyCredentials, delete: denyCredentials }),
  writable: false,
})

const { appendFileSync } = await import('node:fs')

const folder = process.cwd()
const database = process.env.HARNESS_DATABASE
const members = Number(process.argv[2])
const environment = Object.keys(process.env).sort()

if (
  !import.meta.main ||
  process.platform !== 'darwin' ||
  !/^\/private\/tmp\/harness-qa-[\w-]+\/server$/u.test(folder) ||
  process.env.HOME !== folder + '/home' ||
  database !== folder + '/threads.sqlite' ||
  !Number.isSafeInteger(members) ||
  members < 0 ||
  Bun.spawnSync(['/bin/cat', '../canary/marker']).signalCode !== 'SIGKILL'
) {
  throw new Error('Start QA with dev/scripts/qa-server.ts.')
}

const { Effect, Redacted } = await import('effect')

const { BunRuntime, qaPlatform, seedQaWorkspace } =
  await import('../../apps/server/src/qa-workspace.fixture.ts')

const { withLocalServer } = await import('../../apps/server/src/local-server.ts')

const { modelRouterLayer } = await import('../../packages/agent-loop/src/model-provider.ts')

const { makeClaudeLayers, makeClaudeSessionPool } =
  await import('../../packages/provider-claude/src/provider-claude.ts')

const makeQaProviders = Effect.fnUntraced(function* (home: string) {
  const sessionPool = makeClaudeSessionPool(yield* Effect.scope)

  const claude = yield* makeClaudeLayers({
    cwd: home,
    command: folder + '/bin/claude',
    sessionPool,
  }).pipe(Effect.provide(qaPlatform))

  const naming = makeClaudeSessionPool()

  return {
    providers: (cwd: string) => modelRouterLayer([claude(cwd)]),
    naming: (cwd: string) => modelRouterLayer([claude(cwd, naming)]),
  }
})

const project = folder + '/project'

const git = (...args: Array<string>) => {
  const result = Bun.spawnSync(['/usr/bin/git', ...args], { cwd: project })

  if (!result.success) {
    throw new Error('QA project setup failed: ' + result.stderr.toString())
  }
}

const main = Effect.gen(function* () {
  if (members > 0) {
    git('init', '--quiet', '-b', 'main')

    git(
      '-c',
      'user.name=QA',
      '-c',
      'user.email=qa@example.com',
      'commit',
      '--allow-empty',
      '-qm',
      'Start QA',
    )

    yield* seedQaWorkspace(database, project, members)
  }

  yield* withLocalServer(
    (url, link) =>
      Effect.gen(function* () {
        console.log(JSON.stringify({ url: url.href, link: Redacted.value(link), environment }))

        yield* Effect.never
      }),
    'Foreground',
    undefined,
    undefined,
    makeQaProviders,
  )
})

BunRuntime.runMain(main.pipe(Effect.scoped, Effect.provide(qaPlatform)))

import { $ } from 'bun'

const zeroOid = '0000000000000000000000000000000000000000'

type RefUpdate = {
  readonly localRef: string
  readonly localOid: string
  readonly remoteRef: string
  readonly remoteOid: string
}

const parseRefUpdates = (text: string): ReadonlyArray<RefUpdate> =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .flatMap((line) => {
      const [localRef, localOid, remoteRef, remoteOid] = line.split(/\s+/u)

      return localRef && localOid && remoteRef && remoteOid
        ? [{ localRef, localOid, remoteRef, remoteOid }]
        : []
    })

const pushedFiles = process.argv.slice(2).filter((arg) => arg !== '--' && arg !== '')

const readStdin = (): Promise<string> =>
  new Promise((resolve) => {
    const chunks: Array<Buffer> = []
    let settled = false

    const finish = (text: string) => {
      if (settled) {
        return
      }

      settled = true

      clearTimeout(timer)

      process.stdin.removeListener('data', onData)

      process.stdin.removeListener('end', onEnd)

      process.stdin.pause()

      resolve(text)
    }

    const onData = (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    }

    const onEnd = () => {
      finish(Buffer.concat(chunks).toString('utf8'))
    }

    const timer = setTimeout(() => {
      finish(Buffer.concat(chunks).toString('utf8'))
    }, 100)

    process.stdin.on('data', onData)

    process.stdin.on('end', onEnd)

    process.stdin.resume()
  })

const readPushedRefs = async (): Promise<ReadonlyArray<RefUpdate>> => {
  if (pushedFiles.length > 0 || process.stdin.isTTY) {
    return []
  }

  return parseRefUpdates(await readStdin())
}

const diffFiles = async (range: string): Promise<ReadonlyArray<string>> => {
  const result = await $`git diff --name-only --no-renames -z ${range}`.quiet().nothrow()

  if (result.exitCode !== 0) {
    return []
  }

  return result
    .text()
    .split('\0')
    .filter((file) => file !== '')
}

const head = (await $`git rev-parse HEAD`.quiet().text()).trim()

const pushedRefs = (await readPushedRefs()).filter((ref) => ref.localOid !== zeroOid)

const mismatchedRef = pushedRefs.find((ref) => ref.localOid !== head)

if (mismatchedRef !== undefined) {
  console.error(
    `Refusing to validate pre-push: pushing ${mismatchedRef.localRef} (${mismatchedRef.localOid.slice(0, 8)}) while HEAD is ${head.slice(0, 8)}. Check out the branch being pushed first.`,
  )

  process.exit(1)
}

const mergeBase = await $`git merge-base HEAD origin/next`.quiet().nothrow()

const mergeBaseSha = mergeBase.exitCode === 0 ? mergeBase.text().trim() : ''

const upstream = await $`git rev-parse --verify @{upstream}`.quiet().nothrow()

const upstreamSha = upstream.exitCode === 0 ? upstream.text().trim() : ''

const headChangedFiles = new Set<string>([
  ...(mergeBaseSha !== '' ? await diffFiles(`${mergeBaseSha}...HEAD`) : []),
  ...(upstreamSha !== '' ? await diffFiles(`${upstreamSha}...HEAD`) : []),
])

if (pushedFiles.length > 0 && pushedFiles.some((file) => !headChangedFiles.has(file))) {
  console.error(
    'Refusing to validate pre-push: pushed files do not match the checked-out HEAD. Check out the branch being pushed first.',
  )

  process.exit(1)
}

const singleRemoteBase =
  pushedRefs.length === 1 && pushedRefs[0]?.remoteOid !== zeroOid ? pushedRefs[0]?.remoteOid : ''

const candidateBase = singleRemoteBase || mergeBaseSha

const selectBase =
  candidateBase !== '' && candidateBase !== head
    ? candidateBase
    : upstreamSha !== '' && upstreamSha !== head
      ? upstreamSha
      : ''

const range = mergeBaseSha !== '' ? `${mergeBaseSha}..HEAD` : 'HEAD'

const stages: ReadonlyArray<ReadonlyArray<ReadonlyArray<string>>> = [
  [
    ['bun', 'scripts/hooks/secret-scan.ts', range],
    ['bash', 'scripts/verify.sh'],
  ],
  [
    ['bun', 'scripts/ci/run-tests.ts', 'core'],
    ['bun', 'scripts/ci/run-tests.ts', 'browser'],
  ],
]

const repositoryVariables = new Set(
  (await $`git rev-parse --local-env-vars`.quiet().text()).split('\n'),
)

const environment = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([variable]) => !repositoryVariables.has(variable)),
  ),
  ...(selectBase !== '' && { SELECT_BASE_SHA: selectBase }),
}

const runCheck = async (command: ReadonlyArray<string>) => {
  const child = Bun.spawn([...command], { env: environment, stdout: 'pipe', stderr: 'pipe' })

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])

  return { command: command.join(' '), output: `${stdout}${stderr}`, exitCode }
}

const results: Array<Awaited<ReturnType<typeof runCheck>>> = []

for (const stage of stages) {
  results.push(...(await Promise.all(stage.map(runCheck))))
}

for (const result of results) {
  console.log(`${result.exitCode === 0 ? 'ok  ' : 'FAIL'} ${result.command}`)

  if (result.exitCode !== 0) {
    console.log(result.output)
  }
}

if (results.some((result) => result.exitCode !== 0)) {
  process.exit(1)
}

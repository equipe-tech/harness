import { $ } from 'bun'

import { waitingMessage } from '../ci/test-slot.ts'

const zeroOid = '0000000000000000000000000000000000000000'

const readOption = (prefix: string): string => {
  const match = process.argv.slice(2).find((arg) => arg.startsWith(prefix))

  return match === undefined ? '' : match.slice(prefix.length).trim()
}

const fromRefArg = readOption('--from-ref=') || (process.env.HK_FROM_REF ?? '').trim()
const toRefArg = readOption('--to-ref=') || (process.env.HK_TO_REF ?? '').trim()

if (toRefArg === zeroOid) {
  process.exit(0)
}

const resolveCommit = async (ref: string): Promise<string> => {
  if (ref === '' || ref === zeroOid) {
    return ''
  }

  const result = await $`git rev-parse --verify ${`${ref}^{commit}`}`.quiet().nothrow()

  return result.exitCode === 0 ? result.text().trim() : ''
}

const head = (await $`git rev-parse HEAD`.quiet().text()).trim()

if (toRefArg !== '') {
  const toOid = await resolveCommit(toRefArg)

  if (toOid !== head) {
    console.error(
      `Refusing to validate pre-push: pushing ${toRefArg} (${toOid.slice(0, 8) || 'unknown'}) while HEAD is ${head.slice(0, 8)}. Check out the commit being pushed first.`,
    )

    process.exit(1)
  }
}

const mergeBase = await $`git merge-base HEAD origin/next`.quiet().nothrow()

const mergeBaseSha = mergeBase.exitCode === 0 ? mergeBase.text().trim() : ''

const fromOid = await resolveCommit(fromRefArg)

const candidateBase = fromOid || mergeBaseSha
const selectBase = candidateBase !== '' && candidateBase !== head ? candidateBase : ''
const range = mergeBaseSha !== '' ? `${mergeBaseSha}..HEAD` : 'HEAD'

const stages: ReadonlyArray<ReadonlyArray<ReadonlyArray<string>>> = [
  [
    ['bun', 'scripts/hooks/secret-scan.ts', range],
    ['bash', 'scripts/verify.sh'],
  ],
  [['bun', 'scripts/ci/run-tests.ts', 'core']],
  [['bun', 'scripts/ci/run-tests.ts', 'browser']],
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

const readShowingWaits = async (stream: ReadableStream<Uint8Array<ArrayBuffer>>) => {
  const decoder = new TextDecoder()
  let output = ''

  for await (const chunk of stream) {
    const text = decoder.decode(chunk, { stream: true })

    output += text

    if (text.includes(waitingMessage)) {
      console.log(waitingMessage)
    }
  }

  return output
}

const runCheck = async (command: ReadonlyArray<string>) => {
  const child = Bun.spawn([...command], { env: environment, stdout: 'pipe', stderr: 'pipe' })

  const [stdout, stderr, exitCode] = await Promise.all([
    readShowingWaits(child.stdout),
    new Response(child.stderr).text(),
    child.exited,
  ])

  return { command: command.join(' '), output: `${stdout}${stderr}`, exitCode }
}

const results: Array<Awaited<ReturnType<typeof runCheck>>> = []

for (const stage of stages) {
  results.push(...(await Promise.all(stage.map(runCheck))))

  if (results.some((result) => result.exitCode !== 0)) {
    break
  }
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

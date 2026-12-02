import { $ } from 'bun'

const mergeBase = await $`git merge-base HEAD origin/next`.quiet().nothrow()

const range = mergeBase.exitCode === 0 ? `${mergeBase.text().trim()}..HEAD` : 'HEAD'

const checks: ReadonlyArray<ReadonlyArray<string>> = [
  ['bun', 'scripts/hooks/secret-scan.ts', range],
  ['bash', 'scripts/verify.sh'],
  ['bun', 'run', 'test'],
]

const repositoryVariables = new Set(
  (await $`git rev-parse --local-env-vars`.quiet().text()).split('\n'),
)

const environment = Object.fromEntries(
  Object.entries(process.env).filter(([variable]) => !repositoryVariables.has(variable)),
)

const runCheck = async (command: ReadonlyArray<string>) => {
  const child = Bun.spawn([...command], { env: environment, stdout: 'pipe', stderr: 'pipe' })

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])

  return { command: command.join(' '), output: `${stdout}${stderr}`, exitCode }
}

const results = await Promise.all(checks.map(runCheck))

for (const result of results) {
  console.log(`${result.exitCode === 0 ? 'ok  ' : 'FAIL'} ${result.command}`)

  if (result.exitCode !== 0) {
    console.log(result.output)
  }
}

if (results.some((result) => result.exitCode !== 0)) {
  process.exit(1)
}

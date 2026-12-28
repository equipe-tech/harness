import { $ } from 'bun'

import { passed, reportChecks, runCheck, Validation } from '../captured-checks.ts'
import type { Stage } from '../captured-checks.ts'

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

const prepare = async () => {
  const head = (await $`git rev-parse HEAD`.quiet().text()).trim()

  if (toRefArg !== '') {
    const toOid = await resolveCommit(toRefArg)

    if (toOid !== head) {
      console.error(
        `Refusing to validate pre-push: pushing ${toRefArg} (${toOid.slice(0, 8) || 'unknown'}) while HEAD is ${head.slice(0, 8)}. Check out the commit being pushed first.`,
      )

      return undefined
    }
  }

  const mergeBase = await $`git merge-base HEAD origin/next`.quiet().nothrow()

  const mergeBaseSha = mergeBase.exitCode === 0 ? mergeBase.text().trim() : ''

  const fromOid = await resolveCommit(fromRefArg)

  const candidateBase = fromOid || mergeBaseSha
  const selectBase = candidateBase !== '' && candidateBase !== head ? candidateBase : ''
  const range = mergeBaseSha !== '' ? `${mergeBaseSha}..HEAD` : 'HEAD'
  const testRunner = 'scripts/ci/run-tests.ts'

  const stages: ReadonlyArray<ReadonlyArray<readonly [Stage, ReadonlyArray<string>]>> = [
    [
      ['scan', ['bun', 'scripts/hooks/secret-scan.ts', range]],
      ['verify', ['bash', 'scripts/verify.sh']],
    ],
    [['core', ['bun', testRunner, 'core']]],
    [['browser', ['bun', testRunner, 'browser']]],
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

  return { stages, environment }
}

const validation = new Validation('pre-push')

await validation.run(async () => {
  const prepared = await prepare()

  if (prepared === undefined) {
    return false
  }

  const { stages, environment } = prepared
  const results: Array<Awaited<ReturnType<typeof runCheck>>> = []

  for (const stage of stages) {
    results.push(
      ...(await Promise.all(
        stage.map(([name, command]) =>
          validation.stage(name, (capture) =>
            runCheck(command.join(' '), command, {
              env: environment,
              ...(name !== 'scan' && { capture }),
            }),
          ),
        ),
      )),
    )

    if (!passed(results)) {
      break
    }
  }

  return reportChecks(results)
})

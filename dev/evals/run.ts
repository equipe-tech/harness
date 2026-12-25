import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { Schema } from 'effect'

import { caseNames, findCase } from './cases.ts'
import { report } from './report.ts'
import { TrialResult } from './trial-result.ts'

const root = resolve(import.meta.dirname, '../..')

const { values } = parseArgs({
  options: {
    ref: { type: 'string', multiple: true, default: ['worktree'] },
    case: { type: 'string', multiple: true, default: [] },
    trials: { type: 'string', default: '3' },
    concurrency: { type: 'string', default: '8' },
    model: { type: 'string', default: 'claude-opus-5-6' },
    thinking: { type: 'string', default: 'high' },
    timeout: { type: 'string', default: '420' },
    'max-quota': { type: 'string', default: '90' },
  },
})

const command = async (args: ReadonlyArray<string>, cwd = root) => {
  const child = Bun.spawn([...args], { cwd, stdout: 'pipe', stderr: 'inherit' })

  const [output, code] = await Promise.all([child.stdout.text(), child.exited])

  if (code !== 0) {
    throw new Error(`${args.join(' ')} exited with code ${code}.`)
  }

  return output
}

const workingFiles = async () => {
  const listed = await command([
    'git',
    'ls-files',
    '-z',
    '--cached',
    '--others',
    '--exclude-standard',
  ])

  const paths = listed.split('\0').filter(Boolean)

  const present = await Promise.all(paths.map((path) => Bun.file(join(root, path)).exists()))

  return paths.filter((_, index) => present[index])
}

const snapshot = async (ref: string, directory: string) => {
  await mkdir(directory, { recursive: true })

  if (ref === 'worktree') {
    const archive = Bun.spawn(['tar', '-cf', '-', '--null', '-T', '-'], {
      cwd: root,
      stdin: new Blob([(await workingFiles()).join('\0')]),
      stdout: 'pipe',
    })

    await Bun.write(`${directory}.tar`, new Response(archive.stdout))

    if ((await archive.exited) !== 0) {
      throw new Error('Could not archive the working tree.')
    }
  } else {
    await command(['git', 'archive', '--output', `${directory}.tar`, ref])
  }

  await command(['tar', '-xf', `${directory}.tar`, '-C', directory])

  await cp(import.meta.dirname, join(directory, 'dev/evals'), { recursive: true })

  await command(['bun', 'install', '--frozen-lockfile', '--ignore-scripts', '--silent'], directory)

  return directory
}

const names = values.case.length > 0 ? values.case : caseNames

names.forEach(findCase)

if (!Bun.which('jq')) {
  throw new Error('The fake gh command needs jq on PATH.')
}

const output = await mkdtemp(join(tmpdir(), 'harness-evals-'))

const decodeResult = Schema.decodeUnknownSync(Schema.fromJsonString(TrialResult))
let exhausted = false

type Variant = { readonly ref: string; readonly id: string; readonly directory: string }

const runTrial = async (variant: Variant, name: string, trial: number) => {
  const directory = join(output, variant.id, `${name}-${trial}`)
  const home = join(directory, 'home')

  await mkdir(home, { recursive: true })

  const child = Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      join(variant.directory, 'dev/evals/trial.ts'),
      JSON.stringify({
        name,
        directory,
        settings: { model: values.model, thinking: values.thinking, speed: 'standard' },
        timeoutSeconds: Number(values.timeout),
        loginHome: homedir(),
      }),
    ],
    {
      cwd: variant.directory,
      env: {
        HOME: home,
        GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
        USER: process.env.USER,
        LANG: process.env.LANG,
        TMPDIR: process.env.TMPDIR,
        SHELL: '/bin/zsh',
        GH_TOKEN: 'eval',
        PATH: [dirname(process.execPath), process.env.PATH].join(':'),
      },
      stdout: Bun.file(join(directory, 'stdout.log')),
      stderr: Bun.file(join(directory, 'stderr.log')),
    },
  )

  await child.exited

  const file = Bun.file(join(directory, 'result.json'))

  if (!(await file.exists())) {
    return { name, directory, result: undefined }
  }

  const result = decodeResult(await file.text())

  exhausted ||= result.quota.some(
    ({ used, resetsAt }) => resetsAt > Date.now() && used >= Number(values['max-quota']),
  )

  return { name, directory, result }
}

console.log(`Artifacts: ${output}`)

const variants = await Promise.all(
  values.ref.map(async (ref, index): Promise<Variant> => {
    const id = `${index + 1}-${ref.replaceAll(/[^\w.-]/gu, '-')}`

    return { ref, id, directory: await snapshot(ref, join(output, 'source', id)) }
  }),
)

const queue = Array.from({ length: Number(values.trials) }, (_, trial) =>
  names.flatMap((name) => variants.map((variant) => ({ variant, name, trial: trial + 1 }))),
).flat()

const finished: Array<Awaited<ReturnType<typeof runTrial>> & { readonly source: string }> = []

const work = async () => {
  for (let next = queue.shift(); next && !exhausted; next = queue.shift()) {
    const { variant, name, trial } = next

    const trialResult = await runTrial(variant, name, trial)

    finished.push({ ...trialResult, source: `${variant.ref} (${variant.id})` })
  }
}

await Promise.all(Array.from({ length: Number(values.concurrency) }, work))

if (exhausted) {
  console.log(`Stopped at ${values['max-quota']}% of a quota window.`)
}

console.log(report(finished))

await Bun.write(join(output, 'results.json'), JSON.stringify(finished, undefined, 2))

await rm(join(output, 'source'), { recursive: true, force: true })

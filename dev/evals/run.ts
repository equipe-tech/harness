import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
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

const output = await mkdtemp(join(tmpdir(), 'harness-evals-'))

const decodeResult = Schema.decodeUnknownSync(Schema.fromJsonString(TrialResult))
let exhausted = false

const runTrial = async (source: string, name: string, trial: number) => {
  const directory = join(output, basename(source), `${name}-${trial}`)
  const home = join(directory, 'home')

  await mkdir(home, { recursive: true })

  const child = Bun.spawn(
    [
      process.execPath,
      join(source, 'dev/evals/trial.ts'),
      JSON.stringify({
        name,
        directory,
        settings: { model: values.model, thinking: values.thinking, speed: 'standard' },
        timeoutSeconds: Number(values.timeout),
        loginHome: homedir(),
      }),
    ],
    {
      cwd: source,
      env: {
        HOME: home,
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

  exhausted ||= result.quota.some(({ used }) => used >= Number(values['max-quota']))

  return { name, directory, result }
}

console.log(`Artifacts: ${output}`)

const sources = await Promise.all(
  values.ref.map((ref) => snapshot(ref, join(output, 'source', ref.replaceAll('/', '-')))),
)

const queue = Array.from({ length: Number(values.trials) }, (_, trial) =>
  names.flatMap((name) => sources.map((source) => ({ source, name, trial: trial + 1 }))),
).flat()

const finished: Array<Awaited<ReturnType<typeof runTrial>> & { readonly source: string }> = []

const work = async () => {
  for (let next = queue.shift(); next && !exhausted; next = queue.shift()) {
    const { source, name, trial } = next

    const trialResult = await runTrial(source, name, trial)

    finished.push({ ...trialResult, source: basename(source) })
  }
}

await Promise.all(Array.from({ length: Number(values.concurrency) }, work))

if (exhausted) {
  console.log(`Stopped at ${values['max-quota']}% of a quota window.`)
}

console.log(report(finished))

await Bun.write(join(output, 'results.json'), JSON.stringify(finished, undefined, 2))

await rm(join(output, 'source'), { recursive: true, force: true })

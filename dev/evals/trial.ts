import { Database } from 'bun:sqlite'
import { chmod, mkdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { Duration, Effect, Exit, FileSystem, Layer, Schema } from 'effect'

import { skillCatalog } from '../../apps/server/src/skill-catalog.ts'
import { listSkills } from '../../apps/server/src/skills.ts'
import { AgentLoop } from '../../packages/agent-loop/src/agent-loop.ts'
import { speeds, thinkingLevels } from '../../packages/agent-loop/src/model-provider.ts'
import { TaskDelegation } from '../../packages/agent-loop/src/task-delegation.ts'
import { ThreadStore } from '../../packages/agent-loop/src/thread-store.ts'
import { workerPrompt } from '../../packages/agent-loop/src/worker-role.ts'
import { ThreadId } from '../../packages/contracts/src/ids.ts'
import type { ThreadEvent } from '../../packages/contracts/src/thread-event.ts'
import { makeClaudeLayers } from '../../packages/provider-claude/src/provider-claude.ts'
import {
  makeProjectPrompt,
  personalInstructions,
} from '../../packages/thread-runtime/src/project-prompt.ts'
import { RunObserver } from '../../packages/thread-runtime/src/run-observation.ts'
import {
  harnessRuntimeLayer,
  workToolServices,
} from '../../packages/thread-runtime/src/thread-runtime.ts'
import { findCase } from './cases.ts'
import { everyCase } from './eval-case.ts'
import type { EvalCase, Workspace } from './eval-case.ts'
import { threadStub } from './thread-stub.ts'
import { observe } from './transcript.ts'
import type { TrialResult } from './trial-result.ts'

const root = resolve(import.meta.dirname, '../..')

const Arguments = Schema.Struct({
  name: Schema.String,
  directory: Schema.NonEmptyString,
  settings: Schema.Struct({
    model: Schema.String,
    thinking: Schema.Literals(thinkingLevels),
    speed: Schema.Literals(speeds),
  }),
  timeoutSeconds: Schema.Finite,
  loginHome: Schema.NonEmptyString,
})

const shell = async (command: string, cwd: string) => {
  const child = Bun.spawn(['/bin/zsh', '-lc', command], { cwd, stdout: 'pipe', stderr: 'pipe' })

  const [output, errors, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ])

  return { code, output: output + errors }
}

const required = async (command: string, cwd: string) => {
  const { code, output } = await shell(command, cwd)

  if (code !== 0) {
    throw new Error(`Setup failed with code ${code}: ${output}`)
  }
}

const instructions = ['AGENTS.md', 'CLAUDE.md', 'GLOSSARY.md', '.agents']

const projectSources = {
  instructions,
  docs: [...instructions, 'dev/docs'],
  repository: ['.'],
}

const cloneFlags = process.platform === 'darwin' ? '-Rc' : '-R'

const copySources = async (project: string, kind: keyof typeof projectSources) => {
  await Promise.all(
    projectSources[kind].map(async (path) => {
      await mkdir(dirname(join(project, path)), { recursive: true })

      const copy = Bun.spawn(['cp', cloneFlags, join(root, path), join(project, path)], {
        stdout: 'ignore',
        stderr: 'inherit',
      })

      if ((await copy.exited) !== 0) {
        throw new Error(`Could not copy ${path} into the project.`)
      }
    }),
  )

  await rm(join(project, 'dev/evals'), { recursive: true, force: true })
}

const prepareProject = async (project: string, evalCase: EvalCase) => {
  const { files = {}, project: kind = 'instructions', setup } = evalCase

  await copySources(project, kind)

  await Promise.all(
    Object.entries(files).map(([path, content]) => Bun.write(join(project, path), content)),
  )

  await required(
    [
      'git config --global user.name Eval',
      'git config --global user.email eval@localhost',
      'git init --quiet --initial-branch fix/eval',
      'git add --all',
      "git commit --quiet --message 'chore: start'",
    ].join(' && '),
    project,
  )

  if (setup) {
    await required(`set -e\n${setup}`, project)
  }
}

const prepareHome = async (home: string, { commands = {} }: EvalCase) => {
  const bin = join(home, 'bin')

  await mkdir(bin, { recursive: true })

  await Promise.all(
    Object.entries(commands).map(async ([name, script]) => {
      await Bun.write(join(bin, name), script)

      await chmod(join(bin, name), 0o755)
    }),
  )

  const directories = `${bin}:${dirname(process.execPath)}`.replaceAll("'", String.raw`'\''`)
  const profile = `export PATH='${directories}':"$PATH"\n`

  await Promise.all(
    ['.zprofile', '.bash_profile', '.profile'].map((file) => Bun.write(join(home, file), profile)),
  )
}

const systemPrompt = Effect.fnUntraced(function* (cwd: string, role: EvalCase['role']) {
  const fs = yield* FileSystem.FileSystem
  const projectPrompt = yield* makeProjectPrompt
  const instructions = yield* projectPrompt(cwd, yield* personalInstructions(homedir()))
  const skills = yield* skillCatalog(listSkills(fs, cwd, homedir()), cwd, homedir())
  const prompt = [instructions, skills].filter(Boolean).join('\n\n')

  return role === 'worker' ? prompt + workerPrompt() : prompt
})

const quotaUsed = (database: string) => {
  using db = new Database(database, { readonly: true })

  return db
    .query<TrialResult['quota'][number], [number]>(
      'SELECT CAST(window AS TEXT) AS window, used_percent AS used, resets_at AS resetsAt FROM provider_quota WHERE resets_at > ?',
    )
    .all(Date.now())
}

const runCase = Effect.fnUntraced(function* (
  { name, directory, settings, timeoutSeconds, loginHome }: typeof Arguments.Type,
  evalCase: EvalCase,
) {
  const cwd = join(directory, 'project')
  const database = join(directory, 'state', 'threads.sqlite')
  const id = ThreadId.make(name)
  const prompt = yield* systemPrompt(cwd, evalCase.role)
  const claude = yield* makeClaudeLayers({ cwd, env: { HOME: loginHome } })

  const runtime = harnessRuntimeLayer(database, cwd, { ...settings, systemPrompt: prompt }).pipe(
    Layer.provide([
      claude(),
      workToolServices(database),
      RunObserver.silent,
      evalCase.role === 'coordinator' ? TaskDelegation.layer() : Layer.empty,
      evalCase.threads ? threadStub(evalCase.threads) : Layer.empty,
    ]),
  )

  return yield* Effect.gen(function* () {
    const loop = yield* AgentLoop
    const store = yield* ThreadStore

    yield* loop.submit(id, evalCase.prompt, 'Interrupt')

    const [elapsed, exit] = yield* loop
      .run(id)
      .pipe(Effect.timeoutOption(Duration.seconds(timeoutSeconds)), Effect.exit, Effect.timed)

    return {
      seconds: Math.round(Duration.toSeconds(elapsed)),
      error: Exit.isFailure(exit) ? String(exit.cause).slice(0, 400) : undefined,
      events: yield* store.read(id),
      quota: quotaUsed(database),
    }
  }).pipe(Effect.provide(runtime))
})

const grade = async (evalCase: EvalCase, project: string, events: ReadonlyArray<ThreadEvent>) => {
  const transcript = observe(events)

  const workspace: Workspace = {
    transcript,
    run: (command) => shell(command, project),
    read: async (path) => {
      const file = Bun.file(join(project, path))

      return (await file.exists()) ? file.text() : ''
    },
  }

  const checks = await Promise.all(
    Object.entries({ solved: evalCase.solved, ...everyCase, ...evalCase.avoided }).map(
      async ([check, passes]) => [check, await passes(workspace)] as const,
    ),
  )

  return { transcript, checks: Object.fromEntries(checks) }
}

const input = Schema.decodeUnknownSync(Schema.fromJsonString(Arguments))(Bun.argv[2])
const evalCase = findCase(input.name)

const project = join(input.directory, 'project')

await mkdir(join(input.directory, 'state'), { recursive: true, mode: 0o700 })

await prepareHome(homedir(), evalCase)

await prepareProject(project, evalCase)

const run = await Effect.runPromise(
  runCase(input, evalCase).pipe(
    Effect.scoped,
    Effect.provide(workToolServices(join(input.directory, 'state', 'threads.sqlite'))),
  ),
)

const { transcript, checks } = await grade(evalCase, project, run.events)

const result: TrialResult = {
  name: input.name,
  checks,
  seconds: run.seconds,
  responses: transcript.responses,
  outputTokens: transcript.outputTokens,
  calls: transcript.calls.length,
  quota: run.quota,
  ...(run.error !== undefined && { error: run.error }),
}

await Bun.write(join(input.directory, 'transcript.json'), JSON.stringify(transcript, undefined, 2))

await Bun.write(join(input.directory, 'result.json'), JSON.stringify(result))

process.exit(0)

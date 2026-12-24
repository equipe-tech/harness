import { dirname, isAbsolute, join, relative, sep } from 'node:path'

import { Config, Data, Effect, FileSystem, Option } from 'effect'

class ProjectPromptError extends Data.TaggedError('ProjectPromptError')<{
  readonly file: string
  readonly reason: string
}> {
  override get message() {
    return `Could not read ${JSON.stringify(this.file)} (${this.reason}).`
  }
}

const basePrompt = [
  'You are a coding assistant working in the current project. Follow the user request and project instructions. Verify changes and summarize what you did. Do not commit or publish without the user asking.',
  'If you are a coordinator, not a worker, wait for CI, a deploy, or another long command this way: start it in exec with await tools.background_command({action: "start", name, command, completion: "resume", timeout}). The timeout is in seconds. Finish any independent work, then end your turn. Harness then wakes you when the command exits, but not if the command is stopped or a later run fails or is cancelled. Do not hold the turn with sleep, polling, or a watch command in exec_command.',
].join('\n')

const mayHaveRepository = (fs: FileSystem.FileSystem, cwd: string) =>
  Effect.gen(function* () {
    for (let directory = cwd; ; directory = dirname(directory)) {
      if (
        (yield* fs.exists(join(directory, '.git'))) ||
        (yield* fs.exists(join(directory, 'HEAD')))
      ) {
        return true
      }

      if (dirname(directory) === directory) {
        return false
      }
    }
  }).pipe(Effect.orElseSucceed(() => true))

const gitCommandOutput = (command: Array<string>, cwd: string) =>
  Effect.tryPromise(async () => {
    const child = Bun.spawn(command, { cwd, stdout: 'pipe', stderr: 'ignore' })

    const [code, output] = await Promise.all([child.exited, child.stdout.text()])

    return code === 0 ? output.replace(/\n$/u, '') : undefined
  })

const appleGit = gitCommandOutput(['/usr/bin/xcrun', '--find', 'git'], '/').pipe(
  Effect.map((path) => (path !== undefined && isAbsolute(path) ? path : 'git')),
  Effect.orElseSucceed(() => 'git'),
)

const gitRoot = (cwd: string, systemGit: Effect.Effect<string>) =>
  Effect.gen(function* () {
    const shim = process.platform === 'darwin' && Bun.which('git', { cwd }) === '/usr/bin/git'
    const binary = shim ? yield* systemGit : 'git'
    const root = (path: string) => gitCommandOutput([path, 'rev-parse', '--show-toplevel'], cwd)

    const output = yield* root(binary).pipe(
      Effect.catch((error) => (binary === 'git' ? Effect.fail(error) : root('git'))),
    )

    return output ?? cwd
  }).pipe(Effect.orElseSucceed(() => cwd))

const instructionsFile = (fs: FileSystem.FileSystem, file: string, heading: string) =>
  fs.readFileString(file).pipe(
    Effect.map((text) => `# ${heading}\n\n${text}`),
    Effect.catchTag('PlatformError', ({ reason }) =>
      reason._tag === 'NotFound'
        ? Effect.succeed('')
        : new ProjectPromptError({ file, reason: reason._tag }),
    ),
  )

export const personalInstructions = (home: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    instructionsFile(fs, join(home, '.agents', 'AGENTS.md'), '~/.agents/AGENTS.md'),
  )

export const makeProjectPrompt = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const systemGit = yield* Effect.cached(appleGit)

  const configured = yield* Config.all([
    Config.option(Config.String('GIT_DIR')),
    Config.option(Config.String('GIT_WORK_TREE')),
  ]).pipe(
    Effect.map((settings) => settings.some(Option.isSome)),
    Effect.orElseSucceed(() => true),
  )

  return Effect.fnUntraced(function* (cwd: string, personal: string) {
    const physical = yield* Effect.option(fs.realPath(cwd))
    const real = Option.getOrElse(physical, () => cwd)
    const checkGit = configured || Option.isNone(physical) || (yield* mayHaveRepository(fs, real))
    const root = checkGit ? yield* gitRoot(real, systemGit) : real
    const directories = relative(root, real).split(sep).filter(Boolean)

    const paths = [
      root,
      ...directories.map((_, index) => join(root, ...directories.slice(0, index + 1))),
    ]

    const sections = yield* Effect.forEach(paths, (directory) => {
      const file = join(directory, 'AGENTS.md')

      return instructionsFile(fs, file, relative(root, file))
    })

    return [basePrompt, personal, ...sections].filter(Boolean).join('\n\n')
  })
})

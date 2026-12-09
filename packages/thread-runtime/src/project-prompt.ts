import { join, relative, sep } from 'node:path'

import { Data, Effect, FileSystem } from 'effect'

class ProjectPromptError extends Data.TaggedError('ProjectPromptError')<{
  readonly file: string
  readonly reason: string
}> {
  override get message() {
    return `Could not read ${JSON.stringify(this.file)} (${this.reason}).`
  }
}

const basePrompt =
  'You are a coding assistant working in the current project. Follow the user request and project instructions. Verify changes and summarize what you did. Do not commit or publish without the user asking.'

const gitRoot = (cwd: string) =>
  Effect.tryPromise(async () => {
    const git = Bun.spawn(['git', 'rev-parse', '--show-toplevel'], {
      cwd,
      stdout: 'pipe',
      stderr: 'ignore',
    })

    const [code, output] = await Promise.all([git.exited, git.stdout.text()])

    return code === 0 ? output.replace(/\n$/u, '') : cwd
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
    instructionsFile(fs, join(home, '.harness', 'AGENTS.md'), '~/.harness/AGENTS.md'),
  )

export const projectPrompt = (cwd: string, personal: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const real = yield* fs.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd))
    const root = yield* gitRoot(real)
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

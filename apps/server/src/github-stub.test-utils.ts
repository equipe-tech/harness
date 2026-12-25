import { chmod, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const withGitHubStub = async <A>(
  stub: string,
  files: Readonly<Record<string, string>>,
  run: (stubbed: { readonly directory: string; readonly command: string }) => Promise<A>,
) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'harness-gh-')))

  const command = join(directory, 'gh')

  try {
    await writeFile(command, stub)

    await chmod(command, 0o755)

    await Promise.all(
      Object.entries(files).map(([name, content]) => writeFile(join(directory, name), content)),
    )

    return await run({ directory, command })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

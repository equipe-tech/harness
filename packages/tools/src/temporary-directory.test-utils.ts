import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const withTemporaryDirectory = async <A>(run: (directory: string) => Promise<A>) => {
  await using directory = await mkdtempDisposable(join(tmpdir(), 'harness-tools-'))

  return await run(directory.path)
}

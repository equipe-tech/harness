import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { withTemporaryFiles } from './run-tests.ts'

test('a failed run removes the files that it left in its temporary directory', async () => {
  let directory = ''

  const failed = withTemporaryFiles(async ({ TMPDIR }) => {
    directory = TMPDIR

    await Bun.write(join(TMPDIR, 'profile', 'left.txt'), 'left')

    throw new Error('The run failed.')
  })

  expect(await failed.catch(String)).toBe('Error: The run failed.')

  expect(directory).not.toBe('')

  expect(existsSync(directory)).toBe(false)
})

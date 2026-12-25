import { expect, test } from 'bun:test'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { launchRuntime } from './packaged-runtime.ts'

test('quitting during a history update stops a busy server without reporting a failure', async () => {
  const resources = await mkdtemp(join(tmpdir(), 'desktop-runtime-'))

  const server = join(resources, 'harness-server')
  const failures = new Array<string>()

  try {
    await Bun.write(server, '#!/bin/sh\necho \'desktop:"/profile"\'\nexec sleep 60\n')

    await chmod(server, 0o755)

    const runtime = launchRuntime(() => failures.push('failed'), resources)

    expect(await runtime.profile()).toBe('/profile')

    expect(await runtime.stop(true)).toBe(true)

    expect(failures).toEqual([])
  } finally {
    await rm(resources, { recursive: true, force: true })
  }
})

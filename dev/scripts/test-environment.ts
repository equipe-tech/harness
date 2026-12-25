import { join, resolve } from 'node:path'

import './browser-profile.test-utils.ts'

for (const variable of ['HARNESS_DATABASE', 'HARNESS_PORT']) {
  Reflect.deleteProperty(process.env, variable)
}

process.env.SHELL = '/unsupported'

const root = resolve(import.meta.dirname, '../..')
const agentLoop = join(root, 'packages/agent-loop/src')

const workerOverrides = new Map<string, string>()

const registerWorkerOverride = (source: string, envKey: string) => {
  const bundled = process.env[envKey]

  if (bundled) {
    workerOverrides.set(Bun.pathToFileURL(join(agentLoop, source)).href, bundled)
  }
}

registerWorkerOverride('database-worker.ts', 'HARNESS_TEST_DATABASE_WORKER')

registerWorkerOverride('cell-worker.ts', 'HARNESS_TEST_CELL_WORKER')

if (workerOverrides.size > 0) {
  const NativeWorker = globalThis.Worker

  class PrebundledWorker extends NativeWorker {
    constructor(scriptURL: string | URL, options?: WorkerOptions) {
      const href = typeof scriptURL === 'string' ? scriptURL : scriptURL.href
      const mapped = workerOverrides.get(href)

      super(mapped ? new URL(mapped) : scriptURL, options)
    }
  }

  globalThis.Worker = PrebundledWorker
}

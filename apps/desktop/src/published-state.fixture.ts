import { existsSync, watch } from 'node:fs'
import { dirname } from 'node:path'

export const published = async (state: string, child: Bun.Subprocess) => {
  const appeared = Promise.withResolvers<boolean>()

  const check = () => {
    if (existsSync(state)) {
      appeared.resolve(true)
    }
  }

  const watcher = watch(dirname(state), check)

  try {
    check()

    return await Promise.race([appeared.promise, child.exited.then(() => false)])
  } finally {
    watcher.close()
  }
}

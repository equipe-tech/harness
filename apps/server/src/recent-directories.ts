import type { ThreadId } from '@harness/contracts/ids'

const capacity = 128

export const makeRecentDirectories = () => {
  const directories = new Map<ThreadId, string>()

  return {
    find: (id: ThreadId) => directories.get(id),
    remember: (id: ThreadId, cwd: string) => {
      directories.delete(id)

      directories.set(id, cwd)

      if (directories.size > capacity) {
        for (const oldest of directories.keys()) {
          directories.delete(oldest)

          return
        }
      }
    },
  }
}

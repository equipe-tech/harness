import { closeSync, writeSync } from 'node:fs'

const script = `
groups=
while read -r action group; do
  kept=
  for known in $groups; do
    [ "$known" = "$group" ] || kept="$kept $known"
  done
  groups=$kept
  [ "$action" = watch ] && groups="$groups $group"
done
for group in $groups; do
  kill -s KILL -- "-$group" 2>/dev/null
done
rm -rf -- "$1"
`

const waitForGuard = 'read -r _ <&3 || exit 1; exec 3<&-; exec "$@"'

type Command<Out extends 'pipe' | 'inherit'> = {
  readonly cmd: ReadonlyArray<string>
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly stdout: Out
}

export const guardProcesses = (directory: string) => {
  const guard = Bun.spawn(['/bin/sh', '-c', script, 'sh', directory], {
    detached: true,
    stdin: 'pipe',
    stdout: 'ignore',
    stderr: 'ignore',
  })

  let open = true

  const send = (line: string) => {
    if (open) {
      void guard.stdin.write(`${line}\n`)

      void guard.stdin.flush()
    }
  }

  return {
    start: <Out extends 'pipe' | 'inherit'>({ cmd, cwd, env, stdout }: Command<Out>) => {
      const child = Bun.spawn(['/bin/sh', '-c', waitForGuard, 'sh', ...cmd], {
        cwd,
        env,
        detached: true,
        stdio: ['ignore', stdout, 'pipe', 'pipe'],
      })

      send(`watch ${child.pid}`)

      void child.exited.then(() => send(`forget ${child.pid}`))

      const gate = child.stdio[3]

      if (typeof gate !== 'number') {
        throw new Error('The guarded process has no start gate.')
      }

      writeSync(gate, 'start\n')

      closeSync(gate)

      return child
    },
    close: async () => {
      open = false

      void guard.stdin.end()

      const exitCode = await guard.exited

      if (exitCode !== 0) {
        throw new Error(`Could not remove ${directory}: the process guard exited with ${exitCode}.`)
      }
    },
  }
}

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
    watch: (child: Bun.Subprocess) => {
      send(`watch ${child.pid}`)

      void child.exited.then(() => send(`forget ${child.pid}`))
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

export const git = (args: ReadonlyArray<string>, cwd = process.cwd()) => {
  const result = Bun.spawnSync(['git', ...args], { cwd })

  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString().trim()}`)
  }

  return result.stdout.toString()
}

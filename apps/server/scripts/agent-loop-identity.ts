import { Console } from 'effect'

const git = (...args: ReadonlyArray<string>) =>
  Bun.spawnSync(['git', ...args], { cwd: import.meta.dir })
    .stdout.toString()
    .trim()

export const makeBenchmarkOutput = <Workload extends object>(workload: Workload) => {
  const identity = {
    benchmark: 'agent-loop',
    ...workload,
    commit: Bun.isStandaloneExecutable ? null : git('rev-parse', '--short', 'HEAD') || null,
    dirty: Bun.isStandaloneExecutable
      ? null
      : git('status', '--porcelain', '--untracked-files=no') !== '',
  }

  return <Line extends object>(line: Line) => Console.log(JSON.stringify({ ...identity, ...line }))
}

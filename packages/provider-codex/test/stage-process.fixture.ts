export const runStage = async (worker: string, ...args: ReadonlyArray<string>) => {
  const path = new URL(worker, import.meta.url).pathname

  const child = Bun.spawn([process.execPath, path, ...args], { stdout: 'pipe', stderr: 'pipe' })

  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ])

  if (code !== 0) {
    throw new Error(`${worker} ${args.join(' ')} exited with ${code}: ${stderr}`)
  }

  return stdout
}

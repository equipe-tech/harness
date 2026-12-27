import { dlopen } from 'bun:ffi'

const hangupTime = 1000
const killTime = 1000
const checkInterval = 50

const openLibrary = () =>
  dlopen('libSystem.B.dylib', {
    getsid: { args: ['int'], returns: 'int' },
  })

let library: ReturnType<typeof openLibrary> | undefined

const linuxProcess = async (pid: string) => {
  const stat = await Bun.file(`/proc/${pid}/stat`)
    .text()
    .catch(() => '')

  const [state, , , session] = stat.slice(stat.lastIndexOf(')') + 2).split(' ')

  return { pid: Number(pid), state, session: Number(session) }
}

const linuxMembers = async (leader: number) => {
  const names = await Array.fromAsync(
    new Bun.Glob('[0-9]*').scan({ cwd: '/proc', onlyFiles: false }),
  )

  const processes = await Promise.all(names.map(linuxProcess))

  return processes.flatMap(({ pid, state, session }) =>
    session === leader && state !== 'Z' ? [pid] : [],
  )
}

const darwinMembers = async (leader: number) => {
  library ??= openLibrary()

  const { getsid } = library.symbols

  const listing = Bun.spawn(['ps', '-A', '-o', 'pid=,stat='], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
  })

  const rows = (await listing.stdout.text()).trim().split('\n')

  return rows.flatMap((row) => {
    const [id, state = ''] = row.trim().split(/\s+/u)
    const pid = Number(id)

    return pid > 0 && !state.startsWith('Z') && getsid(pid) === leader ? [pid] : []
  })
}

const sessionMembers = async (leader: number) =>
  process.platform === 'linux' ? linuxMembers(leader) : darwinMembers(leader)

const signalAll = (pids: ReadonlyArray<number>, signal: 'SIGHUP' | 'SIGKILL') => {
  for (const pid of pids) {
    try {
      process.kill(pid, signal)
    } catch {
      continue
    }
  }
}

const endedWithin = async (leader: number, limit: number) => {
  const deadline = performance.now() + limit

  while ((await sessionMembers(leader)).length > 0) {
    if (performance.now() >= deadline) {
      return false
    }

    await Bun.sleep(checkInterval)
  }

  return true
}

export const endSession = async (leader: number) => {
  signalAll(await sessionMembers(leader), 'SIGHUP')

  if (await endedWithin(leader, hangupTime)) {
    return
  }

  signalAll(await sessionMembers(leader), 'SIGKILL')

  await endedWithin(leader, killTime)
}

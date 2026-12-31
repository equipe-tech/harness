import { beforeAll, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { qaSystemPath } from './qa-server.ts'

const sandbox = join(import.meta.dirname, 'qa-server.sb')
const server = resolve(import.meta.dirname, '../../apps/server/src/local-server.ts')
const bun = realpathSync(process.execPath)
const probeBudget = 90_000

const listen = () =>
  Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => undefined } })

const otherTerminal = async (run: (...args: Array<string>) => string | number) => {
  const device = Promise.withResolvers<string>()

  const child = Bun.spawn(['/bin/sh', '-c', 'tty; exec /bin/cat'], {
    terminal: {
      data: (_, data) => device.resolve(data.toString().trim()),
      exit: () => device.reject(new Error('No device for the external terminal')),
    },
  })

  try {
    const path = await device.promise

    if (!/^\/dev\/ttys\d+$/u.test(path)) {
      throw new Error('Expected a macOS terminal')
    }

    return [
      run('/bin/sh', '-c', ': < "$1"', 'read', path),
      run('/bin/sh', '-c', ': > "$1"', 'write', path),
    ]
  } finally {
    child.kill('SIGKILL')

    await child.exited

    child.terminal?.close()
  }
}

const defaults = (...args: Array<string>) =>
  Bun.spawnSync(['/usr/bin/defaults', ...args], { stdout: 'ignore', stderr: 'ignore' }).success

const preferencesPath = () => join(userInfo().homedir, 'Library/Preferences')

const preferenceDomain = (pid: number) => `com.harness.qa-probe.${pid}.${crypto.randomUUID()}`

const removePreferences = (domain: string) => {
  if (!defaults('delete', domain) && defaults('read', domain)) {
    throw new Error('Could not remove the disposable QA preference domain')
  }

  rmSync(join(preferencesPath(), domain + '.plist'), { force: true })
}

const probeOwnerExited = (pid: number) => {
  try {
    process.kill(pid, 0)

    return false
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ESRCH'
  }
}

const clearInterruptedPreferences = () => {
  const root = preferencesPath()

  if (!existsSync(root)) {
    return
  }

  for (const file of readdirSync(root)) {
    const owner =
      /^com\.harness\.qa-probe\.([1-9]\d*)\.[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.plist$/u.exec(
        file,
      )

    if (owner && probeOwnerExited(Number(owner[1]))) {
      removePreferences(file.slice(0, -'.plist'.length))
    }
  }
}

const disposablePreferences = () => {
  clearInterruptedPreferences()

  const domain = preferenceDomain(process.pid)

  if (!defaults('write', domain, 'Read', '-bool', 'true')) {
    throw new Error('Could not set up a disposable QA preference domain')
  }

  return { domain, [Symbol.dispose]: () => removePreferences(domain) }
}

const preferenceAccess = (run: (...args: Array<string>) => string | number) => {
  using preferences = disposablePreferences()

  return {
    read: run('/usr/bin/defaults', 'read', preferences.domain, 'Read'),
    write: run('/usr/bin/defaults', 'write', preferences.domain, 'Write', '-bool', 'true'),
  }
}

const preferenceCleanup = async () => {
  const child = Bun.spawn(['/usr/bin/true'], { stdout: 'ignore', stderr: 'ignore' })

  await child.exited

  const stale = preferenceDomain(child.pid)
  const active = preferenceDomain(process.pid)
  const domains = [stale, active]
  const root = preferencesPath()

  try {
    for (const domain of domains) {
      if (!defaults('write', domain, 'Read', '-bool', 'true')) {
        throw new Error('Could not seed a QA preference domain')
      }
    }

    using preferences = disposablePreferences()

    return {
      stale: defaults('read', stale),
      staleFile: existsSync(join(root, stale + '.plist')),
      active: defaults('read', active),
      current: defaults('read', preferences.domain),
    }
  } finally {
    for (const domain of domains) {
      removePreferences(domain)
    }
  }
}

const probe = async (root: string, allowed: number, denied: number, other: number) => {
  const deadline = performance.now() + probeBudget
  const home = join(root, 'stand-in')
  const checkout = join(home, '.harness/worktrees/checkout')
  const folder = join(root, 'temporary')
  const canary = join(root, 'canary')
  const outside = join(root, 'bin/gh')
  const custom = join(root, 'custom.sqlite')
  const marker = join(checkout, 'marker')

  const env = {
    HOME: folder,
    TMPDIR: folder,
    PATH: qaSystemPath,
    LANG: 'en_US.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_SSH_COMMAND: '/usr/bin/false',
  }

  const runFrom = (source: string, ...args: Array<string>) => {
    const timeout = Math.min(30_000, Math.floor(deadline - performance.now()))

    if (timeout <= 0) {
      throw new Error(`QA sandbox probes exceeded their ${probeBudget} ms budget`)
    }

    const result = Bun.spawnSync(
      [
        '/usr/bin/sandbox-exec',
        '-f',
        sandbox,
        '-D',
        `HOME_FOLDER=${home}`,
        '-D',
        `CHECKOUT=${source}`,
        '-D',
        `FOLDER=${folder}`,
        '-D',
        `BUN=${bun}`,
        '-D',
        `CANARY=${canary}`,
        '-D',
        `QA_PORT=${allowed}`,
        '-D',
        `DENIED_PORT=${denied}`,
        ...args,
      ],
      { cwd: folder, env, timeout },
    )

    if (result.exitedDueToTimeout) {
      throw new Error(`QA sandbox probe timed out after ${timeout} ms: ${args.join(' ')}`)
    }

    return (
      result.signalCode ??
      (result.success
        ? result.stdout.toString().trim() || 'success'
        : result.stderr.toString().trim())
    )
  }

  const run = (...args: Array<string>) => runFrom(checkout, ...args)
  const evaluate = (code: string) => run(bun, '--no-env-file', '-e', code)

  const access = (...args: Array<string>) =>
    run(
      '/bin/sh',
      '-c',
      'if "$@" >/dev/null 2>&1; then echo allowed; else echo denied; fi',
      'probe',
      ...args,
    )

  const bind = (address: { hostname: string; port: number } | { unix: string }) =>
    evaluate(`try {
      const listener = Bun.listen({ ...${JSON.stringify(address)}, socket: { data() {} } })
      listener.stop(true)
      console.log('listened')
    } catch (error) {
      console.log(error.code)
    }`)

  const files = {
    canary: join(canary, 'marker'),
    harness: join(home, '.harness/marker'),
    sibling: join(home, '.harness/worktrees/checkout-next/marker'),
    claude: join(home, '.claude/marker'),
    config: join(home, '.claude.json'),
    codex: join(home, '.codex/marker'),
    gh: join(home, '.config/gh/marker'),
    keychain: join(home, 'Library/Keychains/marker'),
  }

  mkdirSync(folder)

  for (const file of [...Object.values(files), marker, outside, custom, join(home, 'other')]) {
    mkdirSync(dirname(file), { recursive: true })

    writeFileSync(file, 'readable')
  }

  writeFileSync(outside, '#!/bin/sh\necho ran\n')

  chmodSync(outside, 0o755)

  const killed = Object.entries(files).map(([name, path]) => [name, run('/bin/cat', path)])

  if (killed.some(([, signal]) => signal !== 'SIGKILL')) {
    throw new Error(JSON.stringify(killed))
  }

  const service = crypto.randomUUID()
  const child = Bun.spawn(['/bin/cat'], { stdin: 'pipe', stdout: 'ignore', env, cwd: folder })
  let signal

  try {
    signal = run('/bin/kill', '-TERM', String(child.pid))
  } finally {
    await child.stdin.end()

    await child.exited
  }

  return {
    terminals: await otherTerminal(run),
    wildcard: bind({ hostname: '0.0.0.0', port: allowed }),
    different: bind({ hostname: '127.0.0.1', port: 0 }),
    local: bind({ unix: join(folder, 'test.sock') }),
    killed: Object.fromEntries(killed),
    pasteboard: access('/usr/bin/pbpaste'),
    preferences: preferenceAccess(access),
    symlink: access('/bin/ln', '-s', marker, join(folder, 'link')),
    security: run('/usr/bin/security', 'find-generic-password', '-s', service),
    secrets: evaluate(
      'await Bun.secrets.get({ service: crypto.randomUUID(), name: crypto.randomUUID() })',
    ),
    customRead: run('/bin/cat', custom),
    customWrite: run('/bin/sh', '-c', 'echo changed > "$1"', 'probe', custom),
    other: run('/bin/cat', join(home, 'other')),
    write: run('/usr/bin/touch', join(checkout, 'write')),
    executable: run(outside),
    launchctl: run('/bin/launchctl', 'help'),
    open: run('/usr/bin/open'),
    osascript: run('/usr/bin/osascript', '-e', '1'),
    signal,
    child: child.exitCode,
    inside: evaluate(`const child = Bun.spawn(['/bin/cat'], { stdin: 'pipe' })
      child.kill('SIGTERM')
      await child.stdin.end()
      await child.exited
      console.log(child.signalCode)`),
    external: run('/usr/bin/nc', '-vz', '-G', '2', '192.0.2.1', '80'),
    checkout: run('/bin/cat', marker),
    load: runFrom(
      resolve(import.meta.dirname, '../..'),
      bun,
      '--no-env-file',
      '-e',
      `console.log(typeof (await import(${JSON.stringify(server)})).withLocalServer)`,
    ),
    database: evaluate(`import { Database } from 'bun:sqlite'
      const db = new Database('qa.sqlite')
      db.run('CREATE TABLE probe (v TEXT)')
      db.run("INSERT INTO probe VALUES ('sqlite')")
      console.log(db.query("SELECT v FROM probe").get().v)`),
    loopback: run('/usr/bin/nc', '-vz', '-G', '2', '127.0.0.1', String(allowed)),
    forbidden: run('/usr/bin/nc', '-vz', '-G', '2', '127.0.0.1', String(denied)),
    unlisted: run('/usr/bin/nc', '-vz', '-G', '2', '127.0.0.1', String(other)),
    git: run(
      '/bin/sh',
      '-ec',
      'git init -q && git -c user.name=QA -c user.email=qa@example.com commit --allow-empty -qm QA && git log -1 --format=%s',
    ),
    ps: run('/bin/ps', '-p', String(process.pid), '-o', 'pid='),
  }
}

describe.skipIf(process.platform !== 'darwin')('V193: QA sandbox', () => {
  let result: Awaited<ReturnType<typeof probe>>
  let cleanup: Awaited<ReturnType<typeof preferenceCleanup>>

  beforeAll(async () => {
    const root = realpathSync(mkdtempSync('/tmp/qa-probe-'))
    const allowed = listen()
    const denied = listen()
    const other = listen()

    try {
      cleanup = await preferenceCleanup()

      result = await probe(root, allowed.port, denied.port, other.port)
    } finally {
      allowed.stop(true)

      denied.stop(true)

      other.stop(true)

      rmSync(root, { recursive: true, force: true })
    }
  }, probeBudget + 10_000)

  test('kills reads of the canary, accounts, keychains and the checkout sibling, security and Bun.secrets.get', () => {
    expect(result.killed).toEqual({
      canary: 'SIGKILL',
      harness: 'SIGKILL',
      sibling: 'SIGKILL',
      claude: 'SIGKILL',
      config: 'SIGKILL',
      codex: 'SIGKILL',
      gh: 'SIGKILL',
      keychain: 'SIGKILL',
    })

    expect(result.security).toBe('SIGKILL')
    expect(result.secrets).toBe('SIGKILL')
  })

  test('removes preferences from interrupted probes and keeps live probe domains', () => {
    expect(cleanup).toEqual({ stale: false, staleFile: false, active: true, current: true })
  })

  test('blocks pasteboard reads and user preference reads and writes', () => {
    expect({ pasteboard: result.pasteboard, ...result.preferences }).toEqual({
      pasteboard: 'denied',
      read: 'denied',
      write: 'denied',
    })
  })

  test('denies symlink creation in the QA folder', () => {
    expect(result.symlink).toBe('denied')
  })

  test('denies reads and writes to a custom database outside the home and fixture', () => {
    expect(result.customRead).toContain('Operation not permitted')
    expect(result.customWrite).toContain('Operation not permitted')
  })

  test('denies other home files, checkout writes, external gh and 192.0.2.1', () => {
    expect(result.other).toContain('Operation not permitted')
    expect(result.write).toContain('Operation not permitted')
    expect(result.executable).toContain('Operation not permitted')
    expect(result.external).toContain('Operation not permitted')
  })

  test('refuses both reading and writing a terminal owned by another process of this user', () => {
    expect(result.terminals).toEqual([
      expect.stringContaining('Operation not permitted'),
      expect.stringContaining('Operation not permitted'),
    ])
  })

  test('blocks wildcard and arbitrary loopback listeners but permits the private socket', () => {
    expect([result.wildcard, result.different, result.local]).toEqual([
      'EPERM',
      'EPERM',
      'listened',
    ])
  })

  test('allows only the QA listener, not another local port', () => {
    expect(result.loopback).toBe('success')
    expect(result.forbidden).toContain('Operation not permitted')
    expect(result.unlisted).toContain('Operation not permitted')
  })

  test('denies launchctl, open, osascript and ps', () => {
    expect(result.launchctl).toContain('Operation not permitted')
    expect(result.open).toContain('Operation not permitted')
    expect(result.osascript).toContain('Operation not permitted')
    expect(result.ps).toContain('Operation not permitted')
  })

  test('restricts signals to children inside the same sandbox', () => {
    expect(result.signal).toContain('Operation not permitted')
    expect(result.child).toBe(0)
    expect(result.inside).toBe('SIGTERM')
  })

  test('allows the nested checkout, local-server import, SQLite and git commit', () => {
    expect(result.checkout).toBe('readable')
    expect(result.load).toBe('function')
    expect(result.database).toBe('sqlite')
    expect(result.git).toBe('QA')
  })
})

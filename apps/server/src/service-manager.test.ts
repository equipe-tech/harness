import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { desktopPrograms, matchesLoadedProgram, userService } from './service-manager.ts'

const program = { executable: '/opt/Harness App/bun', entry: '/opt/Harness App/server.js' }

test('systemd must load the exact command, including argument boundaries', () => {
  const matches = (args: Array<string>) =>
    Effect.runSync(
      matchesLoadedProgram(
        'linux',
        JSON.stringify({ data: [[program.executable, args, false, 0]] }),
        program,
      ),
    )

  expect(
    matches([
      program.executable,
      '--no-env-file',
      '--no-install',
      program.entry,
      'server',
      '--quiet',
    ]),
  ).toBe(true)

  expect(
    matches([
      program.executable,
      '--no-env-file',
      '--no-install',
      '/opt/Harness',
      'App/server.js',
      'server',
      '--quiet',
    ]),
  ).toBe(false)
})

test('launchd must load the desktop executable as well as the desktop arguments', () => {
  const matches = (path: string) =>
    Effect.runSync(
      matchesLoadedProgram(
        'darwin',
        `\tprogram = ${path}\n\targuments = {\n\t\t/opt/Harness App/bun\n\t\t--no-env-file\n\t\t--no-install\n\t\t/opt/Harness App/server.js\n\t\tserver\n\t\t--quiet\n\t}`,
        program,
      ),
    )

  expect(matches(program.executable)).toBe(true)
  expect(matches('/opt/cli/bun')).toBe(false)
})

test('systemd treats database specifiers and executable arguments as literal paths', () => {
  const database = '/home/me/100%u "data".sqlite'
  const service = userService('linux', '/home/me', 1000, database, '/home/me/.config')

  const unit = service.render({
    database,
    home: '/home/me',
    path: '/usr/bin',
    port: 9411,
    executable: '/opt/Bun Runtime/bun',
    entry: '/home/me/$USER/main.ts',
  })

  expect(unit).toContain(String.raw`Environment="HARNESS_DATABASE=/home/me/100%%u \"data\".sqlite"`)
  expect(unit).toContain('ExecStart=:"/opt/Bun Runtime/bun"')
  expect(unit).toContain('"/home/me/$USER/main.ts" "server" "--quiet"')
})

test('native service commands start the quiet server directly on both platforms', () => {
  const native = { executable: '/opt/Harness App/harness', entry: undefined }
  const agent = userService('darwin', '/home/me', 1000, '/home/me/db', '/home/me/.config')
  const unit = userService('linux', '/home/me', 1000, '/home/me/db', '/home/me/.config')

  expect(agent.program(native)).toBe(
    '<array><string>/opt/Harness App/harness</string><string>server</string><string>--quiet</string></array>',
  )

  expect(unit.program(native)).toBe('ExecStart=:"/opt/Harness App/harness" "server" "--quiet"')
})

test('the packaged desktop recognizes its own service and the one an earlier version registered', () => {
  const agent = userService('darwin', '/home/me', 1000, '/home/me/db', '/home/me/.config')

  const programs = desktopPrograms(
    '/Applications/Harness.app/Contents/Resources/harness-server',
    '/$bunfs/root/apps/desktop/src/sidecar.ts',
    true,
  )

  expect(programs.map(agent.program)).toEqual([
    '<array><string>/Applications/Harness.app/Contents/Resources/harness-server</string><string>server</string><string>--quiet</string></array>',
    '<array><string>/Applications/Harness.app/Contents/Resources/runtime/bun</string><string>--no-env-file</string><string>--no-install</string><string>/Applications/Harness.app/Contents/Resources/server/server.js</string><string>server</string><string>--quiet</string></array>',
  ])
})

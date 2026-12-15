import { expect, test } from 'bun:test'

import { userService } from './service-manager.ts'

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

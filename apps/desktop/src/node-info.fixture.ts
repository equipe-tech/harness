import { BunServices } from '@effect/platform-bun'
import { Effect } from 'effect'
import { Command } from 'effect/cli'

import { nodeInfoCommand } from '../../cli/src/node-info-command.ts'

const command = process.env.SSH_ORIGINAL_COMMAND ?? ''

if (command.endsWith('exec loginctl show-user "$(id -u)" --property=Linger --value')) {
  process.stdout.write('no\n')

  process.exit(0)
}

const request = /exec "\$node" node-info(?: (--pair [a-f0-9-]+(?: --node-projects)?))?$/u.exec(
  command,
)

if (!request) {
  process.exit(1)
}

const args = request[1]?.split(' ') ?? []

await Effect.runPromise(
  Command.runWith(nodeInfoCommand, { version: 'fixture' })(args).pipe(
    Effect.provide(BunServices.layer),
  ),
)

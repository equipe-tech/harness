import { parseLinger } from '@harness/server/service-availability'
import { Effect } from 'effect'

import { nodeCommand } from './node-discovery.ts'

const lingerCommand = `PATH=/usr/bin:/bin
export PATH
exec loginctl show-user "$(id -u)" --property=Linger --value`

export const nodeLinger = (ssh: Parameters<typeof nodeCommand>[0]) =>
  nodeCommand(ssh, lingerCommand).pipe(
    Effect.timeout('10 seconds'),
    Effect.map(({ exit, output }) => parseLinger(exit === 0 ? output : undefined)),
    Effect.orElseSucceed(() => parseLinger()),
  )

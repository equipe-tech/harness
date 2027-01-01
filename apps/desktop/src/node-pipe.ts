import { DesktopNodeEvent, DesktopNodeRequest } from '@harness/contracts/desktop-nodes'
import { Option, Schema } from 'effect'

import { nodeChannels } from './node-channels.ts'

const document = Schema.String.check(Schema.isUUID(4))
const strict = { onExcessProperty: 'error' } as const

const read = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      document,
      request: Schema.NullOr(DesktopNodeRequest),
    }),
  ),
  strict,
)

const reply = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      document,
      event: DesktopNodeEvent,
    }),
  ),
  strict,
)

export const nodeRequest = (document: string, request: DesktopNodeRequest | null) =>
  nodeChannels.prefix + JSON.stringify({ document, request })

export const nodeEvent = (document: string, event: DesktopNodeEvent) =>
  nodeChannels.prefix + JSON.stringify({ document, event })

export const readNodeRequest = (line: string) =>
  Option.getOrUndefined(read(line.slice(nodeChannels.prefix.length)))

export const readNodeEvent = (line: string, current: string | undefined) => {
  const frame = Option.getOrUndefined(reply(line.slice(nodeChannels.prefix.length)))

  return frame?.document === current ? frame?.event : undefined
}

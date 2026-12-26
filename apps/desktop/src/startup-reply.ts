import { Schema } from 'effect'

const Connection = Schema.Struct({
  link: Schema.String,
  socket: Schema.NonEmptyString,
  owned: Schema.Boolean,
  upgrade: Schema.Boolean,
  error: Schema.optionalKey(Schema.String),
})

export type Connection = typeof Connection.Type

const readReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ starting: Schema.Literal(true) }),
      Schema.Struct({ updating: Schema.Boolean }),
      Schema.Struct({ upgradeFailure: Schema.NonEmptyString }),
      Schema.Struct({ inspectionFailed: Schema.Literal(true) }),
      Connection,
    ]),
  ),
)

type Startup = {
  readonly waiting: () => void
  readonly update: (updating: boolean) => Promise<void>
  readonly connect: (connection: Connection) => Promise<void>
  readonly connected: (error: string | undefined) => void
  readonly confirm: (action: 'restart' | 'connect') => Promise<boolean>
  readonly request: (action: 'restart' | 'connect') => void
  readonly quit: () => Promise<void>
  readonly reportFailure: (message: string) => void
}

export const startupReply = (startup: Startup) => async (line: string) => {
  const reply = readReply(line)

  if ('starting' in reply) {
    return startup.waiting()
  }

  if ('updating' in reply) {
    return startup.update(reply.updating)
  }

  if ('upgradeFailure' in reply) {
    startup.reportFailure(reply.upgradeFailure)

    return startup.quit()
  }

  if ('link' in reply && !reply.upgrade) {
    await startup.connect(reply)

    return startup.connected(reply.error)
  }

  const action = 'inspectionFailed' in reply ? 'connect' : 'restart'

  if (!(await startup.confirm(action))) {
    return startup.quit()
  }

  startup.request(action)
}

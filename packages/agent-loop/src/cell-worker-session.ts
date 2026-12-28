import { Option, Schema } from 'effect'

import { HostMessage } from './cell-protocol.ts'
import type { SharedTools, WorkerMessage } from './cell-protocol.ts'

type Dispatch = (event: { readonly data: unknown }) => void

declare const self: {
  onmessage: Dispatch | null
  postMessage: (message: WorkerMessage) => void
}

const decode = Schema.decodeUnknownOption(HostMessage)

const invalidSession = Schema.decodeUnknownOption(
  Schema.Struct({ session: Schema.Int.check(Schema.isGreaterThan(0)) }),
)

const invalidMessage = 'Invalid cell worker message.'

type StartMessage = Extract<HostMessage, { _tag: 'Start' }>

export type ResolvedStart = Omit<StartMessage, 'wasm' | 'tools'> & {
  readonly wasm: WebAssembly.Module
  readonly tools: SharedTools
  readonly pooled: boolean
}

export type CellLink = {
  readonly send: (message: WorkerMessage) => void
  readonly listen: (receive: (message: HostMessage) => void) => void
}

type Completed = {
  readonly terminal: WorkerMessage
  readonly clean: boolean
  readonly afterSend?: () => void
}

type WorkerConfig = {
  readonly wasm: WebAssembly.Module
  readonly catalog: number
  readonly tools: SharedTools
}

const stamp = (session: number | undefined, message: WorkerMessage): WorkerMessage =>
  session === undefined ? message : { ...message, session }

const resolveConfig = (
  { wasm, catalog, tools }: Extract<HostMessage, { _tag: 'Configure' }>,
  current: WorkerConfig | undefined,
): WorkerConfig | undefined => {
  const module = wasm === 'Reuse' ? current?.wasm : wasm

  return module && { wasm: module, catalog, tools }
}

const resolveStart = (
  message: StartMessage,
  config: WorkerConfig | undefined,
): ResolvedStart | undefined => {
  if (message.session === undefined) {
    return message.wasm && message.tools
      ? { ...message, wasm: message.wasm, tools: message.tools, pooled: false }
      : undefined
  }

  if (!config || message.catalog !== config.catalog) {
    return undefined
  }

  return { ...message, wasm: config.wasm, tools: config.tools, pooled: true }
}

export const serveCells = (
  run: (start: ResolvedStart, link: CellLink) => Promise<Completed>,
  onReset?: () => void,
) => {
  if (Bun.isMainThread) {
    throw new Error('Expected a cell worker port.')
  }

  let config: WorkerConfig | undefined
  let running = false
  let activeSession: number | undefined
  let activeReceive: ((message: HostMessage) => void) | undefined

  const close = () => {
    activeReceive = undefined

    running = false

    self.onmessage = null
  }

  const send = (session: number | undefined, message: WorkerMessage) =>
    self.postMessage(stamp(session, message))

  const fail = (session: number | undefined, message: string) => {
    send(session, { _tag: 'Error', message })

    send(session, { _tag: 'Stopped' })

    onReset?.()

    close()
  }

  const start = (message: StartMessage) => {
    const resolved = resolveStart(message, config)

    if (!resolved) {
      fail(message.session, invalidMessage)

      return
    }

    const { session, pooled } = resolved

    running = true

    activeSession = session

    activeReceive = undefined

    const link: CellLink = {
      send: (outbound) => send(session, outbound),
      listen: (receive) => {
        activeReceive = receive
      },
    }

    const stop = ({ terminal, clean, afterSend }: Completed) => {
      const reusable = pooled && clean

      send(session, terminal)

      activeReceive = undefined

      let ready = reusable

      try {
        afterSend?.()
      } catch {
        ready = false

        onReset?.()
      }

      send(session, { _tag: 'Stopped', ...(ready && { reusable: true as const }) })

      if (ready) {
        running = false
      } else {
        close()
      }
    }

    void run(resolved, link).then(stop, () => fail(session, 'Could not run the JavaScript cell.'))
  }

  const handle = (message: HostMessage) => {
    if (message._tag === 'Configure') {
      if (!running) {
        config = resolveConfig(message, config)
      }

      return
    }

    if (message._tag === 'Start') {
      if (!running) {
        start(message)
      }

      return
    }

    if (!running) {
      if (message._tag === 'Cancel' && message.session === undefined) {
        send(undefined, { _tag: 'Stopped' })

        close()
      }

      return
    }

    if (message.session !== activeSession) {
      return
    }

    activeReceive?.(message)
  }

  self.onmessage = ({ data }) => {
    const parsed = decode(data)

    if (Option.isSome(parsed)) {
      handle(parsed.value)

      return
    }

    const failedSession = Option.match(invalidSession(data), {
      onSome: ({ session }) => session,
      onNone: () => activeSession,
    })

    fail(failedSession, invalidMessage)
  }
}

import { Option, Schema } from 'effect'

import { HostMessage } from './cell-protocol.ts'
import type { WorkerMessage } from './cell-protocol.ts'

type Dispatch = (event: { readonly data: unknown }) => void

declare const self: {
  onmessage: Dispatch | null
  postMessage: (message: WorkerMessage) => void
}

const decode = Schema.decodeUnknownOption(HostMessage)

const pooledStart = Schema.is(
  Schema.Struct({ _tag: Schema.Literal('Start'), port: Schema.instanceOf(MessagePort) }),
)

const invalidMessage = 'Invalid cell worker message.'

const connect = (port?: MessagePort) => {
  const subscribe = (dispatch: Dispatch | null) => {
    if (port) {
      port.onmessage = dispatch
    } else {
      self.onmessage = dispatch
    }
  }

  const send = (message: WorkerMessage) => (port ?? self).postMessage(message)

  const close = () => {
    subscribe(null)

    port?.close()
  }

  const fail = (message: string) => {
    send({ _tag: 'Error', message })

    close()
  }

  const reject = (message: string) => {
    send({ _tag: 'Error', message })

    send({ _tag: 'Stopped' })

    close()
  }

  const listen = (receive: (message: HostMessage) => void) =>
    subscribe(({ data }) => {
      const message = decode(data)

      if (Option.isSome(message)) {
        receive(message.value)
      } else if (!port && pooledStart(data)) {
        connect(data.port).reject(invalidMessage)
      } else {
        fail(invalidMessage)
      }
    })

  return { send, listen, close, fail, reject }
}

export type CellLink = Pick<ReturnType<typeof connect>, 'send' | 'listen'>

type Start = Extract<HostMessage, { _tag: 'Start' }> & { readonly wasm: WebAssembly.Module }

type Completed = {
  readonly terminal: WorkerMessage
  readonly clean: boolean
  readonly settle?: () => void
}

export const serveCells = (run: (start: Start, link: CellLink) => Promise<Completed>) => {
  if (Bun.isMainThread) {
    throw new Error('Expected a cell worker port.')
  }

  const host = connect()
  let running = false
  let engine: WebAssembly.Module | undefined

  const start = (message: HostMessage) => {
    if (message._tag === 'Cancel') {
      host.send({ _tag: 'Stopped' })

      host.close()
    }

    if (running || message._tag !== 'Start') {
      return
    }

    const link = message.port ? connect(message.port) : host

    engine = message.wasm ?? engine

    if (!engine) {
      if (message.port) {
        link.reject(invalidMessage)
      } else {
        link.fail(invalidMessage)
      }

      return
    }

    running = true

    const stop = ({ terminal, clean, settle }: Completed) => {
      const reusable = message.port !== undefined && clean

      link.send(terminal)

      link.send({ _tag: 'Stopped', ...(reusable && { reusable: true as const }) })

      link.close()

      if (reusable) {
        settle?.()

        running = false
      } else {
        host.close()
      }
    }

    void run({ ...message, wasm: engine }, link).then(stop, () => {
      link.fail('Could not run the JavaScript cell.')

      host.close()
    })
  }

  host.listen(start)
}

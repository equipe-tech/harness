import { Option, Schema } from 'effect'
import { EvalFlags, JSException, QuickJS } from 'quickjs-wasi'
import type { Deferred, HostFunction, JSValueHandle } from 'quickjs-wasi'

import { cellDiscovery } from './cell-discovery.ts'
import { imageBridge } from './cell-image.ts'
import { guestOutput, retainCellText } from './cell-output.ts'
import { prelude } from './cell-prelude.ts'
import { cellTransportLimit, HostMessage, observerSlot, workerFlag } from './cell-protocol.ts'
import type { WorkerMessage } from './cell-protocol.ts'
import { fixedEnvironment, suspension } from './cell-suspension.ts'
import { cellKeyLimit, decodeCellJson, stageCellValues } from './cell-values.ts'

const decodeHost = Schema.decodeUnknownOption(HostMessage)

declare const self: {
  onmessage: ((event: MessageEvent<unknown>) => void) | null
  postMessage: (message: WorkerMessage) => void
}

if (Bun.isMainThread) {
  throw new Error('Expected a cell worker port.')
}

const send = (message: WorkerMessage) => self.postMessage(message)

const stop = () => {
  send({ _tag: 'Stopped' })

  self.onmessage = null
}

const memoryLimit = 32 * 1024 * 1024
const callLimit = 256
const pendingLimit = 32
const filename = 'cell.js'

const lineIn = (stack: string | undefined) => {
  const match = /\bcell\.js:(\d+)/.exec(stack ?? '')
  const line = Number(match?.[1])

  return Number.isSafeInteger(line) && line > 0 ? line : undefined
}

const formatError = (message: string, stack?: string): WorkerMessage => {
  const line = lineIn(stack)

  const { text, ...retention } = retainCellText(message)
  const error = { _tag: 'Error', message: text, ...retention } as const

  return line === undefined ? error : { ...error, line }
}

const stringBridge = (
  vm: QuickJS,
  channel:
    | { readonly lookup: ReturnType<typeof cellDiscovery> }
    | { readonly storage: ReturnType<typeof stageCellValues> },
) => {
  let remaining = 8 * 1024 * 1024
  let previous: JSValueHandle | undefined

  const deliver = (result: string | SharedArrayBuffer | undefined | false) => {
    if (result === undefined) {
      return vm.undefined
    }

    if (result === false) {
      return vm.false
    }

    remaining -= typeof result === 'string' ? Buffer.byteLength(result) : result.byteLength

    if (remaining < 0) {
      return vm.false
    }

    previous?.dispose()

    previous = vm.newString(
      typeof result === 'string' ? result : Buffer.from(result).toString('utf8'),
    )

    return previous
  }

  const access = (
    storage: ReturnType<typeof stageCellValues>,
    name: string,
    value?: JSValueHandle,
  ) => {
    const json = value?.isString ? value.toString() : null
    const bytes = Buffer.byteLength(name)

    remaining -= 128 + bytes + Buffer.byteLength(json ?? '')

    if (remaining < 0 || bytes > cellKeyLimit) {
      return vm.false
    }

    if (!value) {
      return deliver(storage.get(name))
    }

    return storage.put(name, json) ? vm.true : vm.false
  }

  const invoke: HostFunction = (key, argument) => {
    if (remaining <= 0 || !key.isString) {
      return vm.false
    }

    const name = key.toString()

    if ('storage' in channel) {
      if (argument && !argument.isNull && !argument.isString) {
        return vm.false
      }

      return access(channel.storage, name, argument)
    }

    remaining -= 128 + Buffer.byteLength(name)

    return remaining > 0 ? deliver(channel.lookup(name, argument.toBoolean())) : vm.false
  }

  return { invoke, [Symbol.dispose]: () => previous?.dispose() }
}

const makeBridge = (
  vm: QuickJS,
  flag: Int32Array,
  session: ReturnType<typeof suspension> | undefined,
) => {
  const pending = new Map<number, Deferred>()
  let issued = 0

  const invoke = (
    name: JSValueHandle,
    args: JSValueHandle,
    stack: JSValueHandle,
    flush: JSValueHandle,
  ) => {
    if (!name.isString || !args.isString || !stack.isString) {
      throw new Error('Nested tool arguments must be JSON values.')
    }

    if (issued >= callLimit || pending.size >= pendingLimit) {
      throw new Error('Cell nested tool call limit reached.')
    }

    const json = args.toString()

    if (Buffer.byteLength(json) > cellTransportLimit) {
      throw new Error('Nested tool arguments exceed the cell transport limit.')
    }

    const argsValue = Option.getOrThrowWith(
      decodeCellJson(json),
      () => new Error('Nested tool arguments must be JSON values.'),
    )

    vm.callFunction(flush, vm.undefined).dispose()

    const id = issued + 1

    const call = {
      _tag: 'Call',
      id,
      name: name.toString(),
      arguments: argsValue,
      line: lineIn(stack.toString()) ?? 1,
    } as const

    session?.call(call, pending.size)

    issued = id

    const deferred = vm.newPromise()

    pending.set(id, deferred)

    send(call)

    return deferred.handle
  }

  const emitImage = imageBridge(vm, send)

  const print: HostFunction = (head, tail, final, yielding) => {
    if (session?.suppressOutput()) {
      return vm.true
    }

    if (!tail) {
      return emitImage(head)
    }

    if (yielding.toBoolean()) {
      const observer = Atomics.exchange(flag, observerSlot, 0)

      if (observer === 0) {
        return vm.false
      }

      const output = head.isUndefined ? {} : { output: guestOutput(head, tail) }

      send({ _tag: 'Yield', observer, ...output })

      return vm.true
    }

    if (
      !final.toBoolean() &&
      Atomics.compareExchange(flag, 0, workerFlag.ready, workerFlag.outputPending) !==
        workerFlag.ready
    ) {
      return vm.false
    }

    send({ _tag: 'Output', ...guestOutput(head, tail) })

    return vm.true
  }

  const receive = (message: HostMessage) => {
    if (message._tag !== 'Result') {
      throw new Error('Unexpected cell worker message.')
    }

    const deferred = pending.get(message.id)

    if (deferred) {
      session?.receive(message)

      pending.delete(message.id)

      using value = vm.newString(JSON.stringify(message.result))

      deferred.resolve(value)

      deferred.handle.dispose()
    }
  }

  return {
    invoke,
    print,
    receive,
    pending,
    [Symbol.dispose]() {
      for (const deferred of pending.values()) {
        deferred.handle.dispose()
      }
    },
  }
}

const terminalMessage = (
  vm: QuickJS,
  render: JSValueHandle,
  result: Awaited<ReturnType<QuickJS['resolvePromise']>> | void,
  writes: ReadonlyMap<string, string | null> | undefined,
  session: ReturnType<typeof suspension> | undefined,
): WorkerMessage => {
  const checkpoint = session?.finish(result)

  if (checkpoint) {
    return checkpoint
  }

  if (result === undefined) {
    return formatError('The cell is waiting on a promise with no pending tool calls.')
  }

  if ('error' in result) {
    using error = result.error
    using message = error.getProp('message')
    using stack = error.getProp('stack')

    return formatError(
      message.isString ? message.toString() : error.toString(),
      stack.isString ? stack.toString() : undefined,
    )
  }

  using completion = result.value
  using value = vm.callFunction(render, vm.undefined, completion)

  const changes = writes?.size ? { writes: Array.from(writes) } : {}

  if (value.isString) {
    const { text, ...retention } = guestOutput(value)

    return { _tag: 'Done', value: text, ...retention, ...changes }
  }

  return { _tag: 'Done', ...changes }
}

const evaluate = async (
  vm: QuickJS,
  source: string,
  flag: Int32Array,
  flush: JSValueHandle,
  interrupted: () => boolean,
  { receive, pending }: ReturnType<typeof makeBridge>,
  session: ReturnType<typeof suspension> | undefined,
) => {
  using script = vm.evalCode(source, filename, EvalFlags.ASYNC | EvalFlags.STRICT)

  const settled = vm.resolvePromise(script)
  const idle = Promise.withResolvers<void>()

  const flushSuspended = () => {
    const previous = Atomics.compareExchange(
      flag,
      0,
      workerFlag.outputPending,
      workerFlag.flushRequested,
    )

    if (previous === workerFlag.ready) {
      vm.callFunction(flush, vm.undefined).dispose()
    }
  }

  const runJobs = () => {
    vm.executePendingJobs()

    if (pending.size === 0) {
      if (session && script.promiseState === 0) {
        vm.callFunction(flush, vm.undefined, vm.true).dispose()

        session.reach()
      }

      idle.resolve()
    } else if (script.promiseState === 0) {
      flushSuspended()
    }
  }

  listen((message) => {
    if (message._tag === 'Cancel' || interrupted()) {
      idle.resolve()

      return
    }

    try {
      if (message._tag === 'Flush') {
        flushSuspended()
      } else {
        receive(message)

        runJobs()
      }
    } catch (error) {
      idle.reject(error)
    }
  })

  runJobs()

  return await Promise.race([settled, idle.promise])
}

const guestError = (error: unknown) =>
  error instanceof JSException
    ? formatError(error.message, error.stack)
    : formatError(error instanceof Error ? error.message : 'JavaScript cell failed.')

const runCell = async ({
  wasm,
  interrupt,
  source,
  tools,
  snapshot = [],
  historical,
  durability,
}: Extract<HostMessage, { _tag: 'Start' }>) => {
  const flag = new Int32Array(interrupt)

  const interrupted = () => Atomics.load(flag, 0) === workerFlag.interrupted

  using vm = await QuickJS.create({
    wasm,
    memoryLimit,
    interruptHandler: interrupted,
    ...(durability && fixedEnvironment),
  })

  const names = JSON.stringify(tools.map(({ name }) => name))
  using session = durability ? suspension(vm, durability, source, names) : undefined
  using port = makeBridge(vm, flag, session)

  using discovery = session ? undefined : stringBridge(vm, { lookup: cellDiscovery(tools) })
  const staged = historical || session ? undefined : stageCellValues(snapshot)
  using storage = staged && stringBridge(vm, { storage: staged })

  using bridge = vm.withScope((scope) =>
    scope.escape(
      vm.callFunction(
        vm.evalCode(prelude, 'cell-prelude.js'),
        vm.undefined,
        vm.newFunction('invoke', port.invoke),
        vm.newFunction('print', port.print),
        vm.newString(names),
        discovery ? vm.newFunction('lookup', discovery.invoke) : vm.undefined,
        storage ? vm.newFunction('access', storage.invoke) : vm.undefined,
        session
          ? vm.newFunction('suspend', () => session.suspend(port.pending.size))
          : vm.undefined,
      ),
    ),
  )

  using render = bridge.getProp('render')
  using flush = bridge.getProp('flush')
  let terminal: WorkerMessage

  try {
    const result = await evaluate(vm, source, flag, flush, interrupted, port, session)

    terminal = terminalMessage(vm, render, result, staged?.writes, session)
  } catch (error) {
    terminal = guestError(error)
  }

  vm.callFunction(flush, vm.undefined, vm.true).dispose()

  send(terminal)
}

const listen = (receive: (message: HostMessage) => void) => {
  self.onmessage = ({ data }) => {
    const message = decodeHost(data)

    if (Option.isNone(message)) {
      send(formatError('Invalid cell worker message.'))

      self.onmessage = null
    } else {
      receive(message.value)
    }
  }
}

listen((message) => {
  if (message._tag === 'Start') {
    void runCell(message).then(stop, () => {
      send(formatError('Could not run the JavaScript cell.'))

      self.onmessage = null
    })
  } else if (message._tag === 'Cancel') {
    stop()
  }
})

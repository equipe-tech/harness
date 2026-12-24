import { Option } from 'effect'
import { EvalFlags, JSException, QuickJS } from 'quickjs-wasi'
import type { Deferred, HostFunction, JSValueHandle } from 'quickjs-wasi'

import { cellDiscovery } from './cell-discovery.ts'
import { imageBridge } from './cell-image.ts'
import { guestOutput, retainCellText } from './cell-output.ts'
import { pooledPrelude, prelude } from './cell-prelude.ts'
import { cellTransportLimit, observerSlot, workerFlag } from './cell-protocol.ts'
import type { HostMessage, WorkerMessage } from './cell-protocol.ts'
import { fixedEnvironment, suspension } from './cell-suspension.ts'
import { cellKeyLimit, decodeCellJson, stageCellValues } from './cell-values.ts'
import { cellMemoryLimit, makeCellVmCache } from './cell-vm.ts'
import { serveCells } from './cell-worker-session.ts'
import type { CellLink, ResolvedStart } from './cell-worker-session.ts'

const callLimit = 256
const pendingLimit = 32
const filename = 'cell.js'
const preludeFilename = 'cell-prelude.js'
const vmCache = makeCellVmCache()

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

const decodeCallArguments = (args: JSValueHandle) => {
  const json = args.toString()
  const size = Buffer.byteLength(json)

  if (size > cellTransportLimit) {
    throw new Error('Nested tool arguments exceed the cell transport limit.')
  }

  return {
    size,
    arguments: Option.getOrThrowWith(
      decodeCellJson(json),
      () => new Error('Nested tool arguments must be JSON values.'),
    ),
  }
}

const makeBridge = (
  send: CellLink['send'],
  vm: QuickJS,
  flag: Int32Array,
  session: ReturnType<typeof suspension> | undefined,
  pooled: boolean,
) => {
  const pending = new Map<number, Deferred>()
  let issued = 0

  const invoke: HostFunction = (name, args, stack, flush) => {
    if (!name.isString || !args.isString || !stack.isString) {
      throw new Error('Nested tool arguments must be JSON values.')
    }

    if (issued >= callLimit || pending.size >= pendingLimit) {
      throw new Error('Cell nested tool call limit reached.')
    }

    const decoded = decodeCallArguments(args)

    if (flush && !flush.isUndefined) {
      vm.callFunction(flush, vm.undefined).dispose()
    }

    const id = issued + 1

    const call = {
      _tag: 'Call',
      id,
      name: name.toString(),
      line: lineIn(stack.toString()) ?? 1,
      ...decoded,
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

      const { result } = message
      using value = vm.newString(pooled ? pooledPrelude.encode(result) : JSON.stringify(result))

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
  listen: CellLink['listen'],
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

const canReuse = (terminal: WorkerMessage, pending: number, interrupted: boolean) =>
  terminal._tag === 'Done' && pending === 0 && !interrupted

const runPooledCell = async (
  { wasm, interrupt, source, tools, snapshot = [] }: ResolvedStart,
  { send, listen }: CellLink,
) => {
  const flag = new Int32Array(interrupt)
  const interrupted = () => Atomics.load(flag, 0) === workerFlag.interrupted
  const names = JSON.stringify(tools.map(({ name }) => name))

  const { vm, render, flush, bind } = await vmCache.acquire(
    wasm,
    names,
    pooledPrelude.source,
    preludeFilename,
  )

  using port = makeBridge(send, vm, flag, undefined, true)
  using discovery = stringBridge(vm, { lookup: cellDiscovery(tools) })
  const staged = stageCellValues(snapshot)
  using storage = stringBridge(vm, { storage: staged })

  bind({
    interrupted,
    invoke: port.invoke,
    print: port.print,
    lookup: discovery.invoke,
    access: storage.invoke,
  })

  let terminal: WorkerMessage

  try {
    const result = await evaluate(listen, vm, source, flag, flush, interrupted, port, undefined)

    terminal = terminalMessage(vm, render, result, staged.writes, undefined)
  } catch (error) {
    terminal = guestError(error)
  }

  vm.callFunction(flush, vm.undefined, vm.true).dispose()

  const clean = canReuse(terminal, port.pending.size, interrupted())

  return {
    terminal,
    clean,
    afterSend: () => {
      if (clean) {
        vmCache.reset()
      } else {
        vmCache.clear()
      }
    },
  }
}

const runDedicatedCell = async (
  { wasm, interrupt, source, tools, snapshot = [], historical, durability }: ResolvedStart,
  { send, listen }: CellLink,
) => {
  const flag = new Int32Array(interrupt)
  const interrupted = () => Atomics.load(flag, 0) === workerFlag.interrupted

  using vm = await QuickJS.create({
    wasm,
    memoryLimit: cellMemoryLimit,
    interruptHandler: interrupted,
    ...(durability && fixedEnvironment),
  })

  const names = JSON.stringify(tools.map(({ name }) => name))
  using session = durability ? suspension(vm, durability, source, names) : undefined
  using port = makeBridge(send, vm, flag, session, false)

  using discovery = session ? undefined : stringBridge(vm, { lookup: cellDiscovery(tools) })
  const staged = historical || session ? undefined : stageCellValues(snapshot)
  using storage = staged && stringBridge(vm, { storage: staged })

  using bridge = vm.withScope((scope) =>
    scope.escape(
      vm.callFunction(
        vm.evalCode(prelude, preludeFilename),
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
    const result = await evaluate(listen, vm, source, flag, flush, interrupted, port, session)

    terminal = terminalMessage(vm, render, result, staged?.writes, session)
  } catch (error) {
    terminal = guestError(error)
  }

  vm.callFunction(flush, vm.undefined, vm.true).dispose()

  return { terminal, clean: false }
}

const runCell = (start: ResolvedStart, link: CellLink) =>
  start.pooled ? runPooledCell(start, link) : runDedicatedCell(start, link)

serveCells(runCell, vmCache.clear)

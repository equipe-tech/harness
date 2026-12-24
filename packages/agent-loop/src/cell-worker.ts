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
import { cellMemoryLimit, cellVms, installPrelude, preludeFilename } from './cell-vm.ts'
import type { CellHosts } from './cell-vm.ts'
import { serveCells } from './cell-worker-session.ts'
import type { CellLink } from './cell-worker-session.ts'

const callLimit = 256
const pendingLimit = 32
const filename = 'cell.js'
const vms = cellVms()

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

const stringBudget = () => {
  let remaining = 8 * 1024 * 1024

  return (bytes: number) => {
    remaining -= bytes

    return remaining
  }
}

const discoveryChannel = (lookup: ReturnType<typeof cellDiscovery>) => {
  const reserve = stringBudget()

  return (key: string, ranked: boolean) => {
    if (reserve(128 + Buffer.byteLength(key)) <= 0) {
      return false
    }

    const result = lookup(key, ranked)

    if (result === undefined || result === false) {
      return result
    }

    const bytes = typeof result === 'string' ? Buffer.byteLength(result) : result.byteLength

    if (reserve(bytes) < 0) {
      return false
    }

    return typeof result === 'string' ? result : Buffer.from(result).toString('utf8')
  }
}

const storageChannel = (storage: ReturnType<typeof stageCellValues>) => {
  const reserve = stringBudget()

  return (key: string, json?: string | null) => {
    const bytes = Buffer.byteLength(key)

    if (reserve(128 + bytes + Buffer.byteLength(json ?? '')) < 0 || bytes > cellKeyLimit) {
      return false
    }

    if (json !== undefined) {
      return storage.put(key, json)
    }

    const result = storage.get(key)

    return result === undefined || reserve(Buffer.byteLength(result)) >= 0 ? result : false
  }
}

const stringBridge = (
  vm: QuickJS,
  channel:
    | { readonly lookup: ReturnType<typeof discoveryChannel> }
    | { readonly storage: ReturnType<typeof storageChannel> },
) => {
  let previous: JSValueHandle | undefined

  const deliver = (result: string | boolean | undefined) => {
    if (result === undefined) {
      return vm.undefined
    }

    if (typeof result === 'boolean') {
      return result ? vm.true : vm.false
    }

    previous?.dispose()

    previous = vm.newString(result)

    return previous
  }

  const invoke: HostFunction = (key, argument) => {
    if (!key.isString) {
      return vm.false
    }

    const name = key.toString()

    if ('lookup' in channel) {
      return deliver(channel.lookup(name, argument.toBoolean()))
    }

    if (argument && !argument.isNull && !argument.isString) {
      return vm.false
    }

    return deliver(channel.storage(name, argument?.isNull ? null : argument?.toString()))
  }

  return { invoke, [Symbol.dispose]: () => previous?.dispose() }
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

type Start = Parameters<Parameters<typeof serveCells>[0]>[0]

const stageValues = ({ historical, durability, snapshot = [] }: Start) =>
  historical || durability ? undefined : stageCellValues(snapshot)

type Guest = {
  readonly vm: QuickJS
  readonly names: string
  readonly pooled: boolean
  readonly interrupted: () => boolean
  readonly attach: (hosts: CellHosts) => ReturnType<typeof installPrelude>
}

const playCell = async (
  { vm, names, pooled, interrupted, attach }: Guest,
  start: Start,
  { send, listen }: CellLink,
) => {
  const { source, tools, durability } = start
  const flag = new Int32Array(start.interrupt)
  using session = durability ? suspension(vm, durability, source, names) : undefined
  using port = makeBridge(send, vm, flag, session, pooled)

  using discovery = session
    ? undefined
    : stringBridge(vm, { lookup: discoveryChannel(cellDiscovery(tools)) })

  const staged = stageValues(start)
  using storage = staged && stringBridge(vm, { storage: storageChannel(staged) })

  const { render, flush } = attach({
    interrupted,
    invoke: port.invoke,
    print: port.print,
    lookup: discovery?.invoke,
    access: storage?.invoke,
    suspend: session && (() => session.suspend(port.pending.size)),
  })

  let terminal: WorkerMessage

  try {
    const result = await evaluate(listen, vm, source, flag, flush, interrupted, port, session)

    terminal = terminalMessage(vm, render, result, staged?.writes, session)
  } catch (error) {
    terminal = guestError(error)
  }

  vm.callFunction(flush, vm.undefined, vm.true).dispose()

  return { terminal, clean: canReuse(terminal, port.pending.size, interrupted()) }
}

const runCell = async (start: Start, link: CellLink) => {
  const { wasm, durability } = start
  const flag = new Int32Array(start.interrupt)
  const names = JSON.stringify(start.tools.map(({ name }) => name))

  const interrupted = () => Atomics.load(flag, 0) === workerFlag.interrupted

  if (start.port && !start.historical && !durability) {
    const guest = await vms.take(wasm, names)

    const played = await playCell({ ...guest, pooled: true, interrupted }, start, link)

    return { ...played, settle: () => vms.settle(wasm, guest) }
  }

  using vm = await QuickJS.create({
    wasm,
    memoryLimit: cellMemoryLimit,
    interruptHandler: interrupted,
    ...(durability && fixedEnvironment),
  })

  const attach = (hosts: CellHosts) =>
    installPrelude(vm, () => vm.evalCode(prelude, preludeFilename), names, hosts)

  return await playCell({ vm, names, pooled: false, interrupted, attach }, start, link)
}

serveCells(runCell)

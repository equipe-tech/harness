import { Option, Schema } from 'effect'
import { EvalFlags, JSException, QuickJS } from 'quickjs-wasi'
import type { Deferred, JSValueHandle } from 'quickjs-wasi'

import { outputCapacity } from './bounded-output.ts'
import { CellOutput, retainCellText } from './cell-output.ts'
import { cellTransportLimit, HostMessage } from './cell-protocol.ts'
import type { WorkerMessage } from './cell-protocol.ts'

const decodeHost = Schema.decodeUnknownOption(HostMessage)
const decodeArguments = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

declare const self: {
  onmessage: (event: MessageEvent<unknown>) => void
  postMessage: (message: WorkerMessage) => void
  close: () => void
}

if (Bun.isMainThread) {
  throw new Error('Expected a cell worker port.')
}

const send = (message: WorkerMessage) => self.postMessage(message)

const stop = () => {
  send({ _tag: 'Stopped' })

  self.close()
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

const prelude = `(invoke, print, catalog) => {
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const ScriptError = Error;
  const render = value => typeof value === 'string' ? value : stringify(value);
  const tools = Object.create(null);
  const docs = Object.create(null);
  const keys = Object.keys;
  const api = name => {
    if (name === undefined) return keys(docs);
    if (typeof name !== 'string' || docs[name] === undefined) {
      throw new ScriptError('Unknown tool. Use api() for the available names.');
    }
    return docs[name];
  };
  for (const { name, help } of parse(catalog)) {
    docs[name] = help;
    tools[name] = async (args) => {
      const error = new ScriptError();
      const response = parse(await invoke(name, stringify(args ?? {}), error.stack));
      if (response._tag === 'Failure') {
        error.message = response.message;
        throw error;
      }
      return response.value;
    };
  }
  delete globalThis.Atomics;
  delete globalThis.SharedArrayBuffer;
  Object.defineProperties(globalThis, {
    tools: { value: Object.freeze(tools) },
    api: { value: api },
    text: { value: (value) => print(render(value) ?? 'undefined') },
  });
  return result => render(result.value);
}`

const makeBridge = (vm: QuickJS) => {
  const pending = new Map<number, Deferred>()
  let issued = 0
  const buffered = new CellOutput()
  let liveBudget = outputCapacity

  const flush = () => {
    const output = buffered.drain('')

    if (output) {
      send({ _tag: 'Output', ...output })
    }
  }

  const invoke = (name: JSValueHandle, args: JSValueHandle, stack: JSValueHandle) => {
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

    const argsValue = decodeArguments(json)
    const deferred = vm.newPromise()
    const id = ++issued

    pending.set(id, deferred)

    flush()

    send({
      _tag: 'Call',
      id,
      name: name.toString(),
      arguments: argsValue,
      line: lineIn(stack.toString()) ?? 1,
    })

    return deferred.handle
  }

  const print = (value?: JSValueHandle) => {
    if (value?.isString) {
      const text = value.toString()

      liveBudget -= Buffer.byteLength(text) + 128

      if (liveBudget >= 0) {
        send({ _tag: 'Output', text })
      } else {
        buffered.append({ text })
      }
    }

    return vm.undefined
  }

  const receive = (message: HostMessage) => {
    if (message._tag === 'Cancel') {
      stop()

      return
    }

    if (message._tag !== 'Result') {
      throw new Error('Unexpected cell worker message.')
    }

    const deferred = pending.get(message.id)

    if (deferred) {
      pending.delete(message.id)

      using value = vm.newString(JSON.stringify(message.result))

      deferred.resolve(value)

      deferred.handle.dispose()
    }
  }

  const drain = () => {
    vm.executePendingJobs()

    flush()

    return pending.size === 0
  }

  return { invoke, print, receive, drain, pending, flush }
}

const terminalMessage = (
  vm: QuickJS,
  render: JSValueHandle,
  result: Awaited<ReturnType<QuickJS['resolvePromise']>> | void,
): WorkerMessage => {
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

  if (value.isString) {
    const { text, ...retention } = retainCellText(value.toString())

    return { _tag: 'Done', value: text, ...retention }
  }

  return { _tag: 'Done' }
}

const runCell = async ({
  wasm,
  interrupt,
  source,
  tools,
}: Extract<HostMessage, { _tag: 'Start' }>) => {
  const flag = new Int32Array(interrupt)

  const vm = await QuickJS.create({
    wasm,
    memoryLimit,
    interruptHandler: () => Atomics.load(flag, 0) !== 0,
  })

  const { invoke, print, receive, drain, pending, flush } = makeBridge(vm)

  try {
    using install = vm.evalCode(prelude, 'cell-prelude.js')
    using call = vm.newFunction('invoke', invoke)
    using output = vm.newFunction('print', print)
    using catalog = vm.newString(JSON.stringify(tools))
    using render = vm.callFunction(install, vm.undefined, call, output, catalog)
    using script = vm.evalCode(source, filename, EvalFlags.ASYNC | EvalFlags.STRICT)

    const settled = vm.resolvePromise(script)
    const idle = Promise.withResolvers<void>()

    listen((message) => {
      try {
        receive(message)

        if (drain()) {
          idle.resolve()
        }
      } catch (error) {
        idle.reject(error)
      }
    })

    if (drain()) {
      idle.resolve()
    }

    const result = await Promise.race([settled, idle.promise])

    const terminal = terminalMessage(vm, render, result)

    flush()

    send(terminal)
  } catch (error) {
    flush()

    if (error instanceof JSException) {
      send(formatError(error.message, error.stack))
    } else {
      send(formatError(error instanceof Error ? error.message : 'JavaScript cell failed.'))
    }
  } finally {
    for (const deferred of pending.values()) {
      deferred.handle.dispose()
    }

    vm.dispose()
  }
}

const listen = (receive: (message: HostMessage) => void) => {
  self.onmessage = ({ data }) => {
    const message = decodeHost(data)

    if (Option.isNone(message)) {
      send(formatError('Invalid cell worker message.'))

      self.close()
    } else {
      receive(message.value)
    }
  }
}

listen((message) => {
  if (message._tag === 'Start') {
    void runCell(message)
      .catch(() => send(formatError('Could not start the JavaScript runtime.')))
      .finally(stop)
  } else if (message._tag === 'Cancel') {
    stop()
  }
})

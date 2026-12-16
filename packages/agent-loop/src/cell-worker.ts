import { Option, Schema } from 'effect'
import { EvalFlags, JSException, QuickJS } from 'quickjs-wasi'
import type { Deferred, JSValueHandle } from 'quickjs-wasi'

import { outputCapacity } from './bounded-output.ts'
import { retainCellText } from './cell-output.ts'
import { cellTransportLimit, HostMessage, workerFlag } from './cell-protocol.ts'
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
  const slice = Function.call.bind(String.prototype.slice);
  const half = ${outputCapacity / 2};
  const suffix = value => slice(value, -half - 1);
  let live = 2 * half;
  let head = '';
  let tail = '';
  let pending = false;
  const flush = final => {
    if (pending && print(head, suffix(tail), final)) {
      head = tail = '';
      pending = false;
    }
  };
  const append = value => {
    const space = half - head.length;
    if (space > 0) head += slice(value, 0, space);
    if (value.length > space + half) {
      tail = suffix(value);
    } else if (value.length > space) {
      tail += slice(value, space);
      if (tail.length > 2 * half) tail = suffix(tail);
    }
  };
  const text = value => {
    const line = render(value) ?? 'undefined';
    if (pending) append('\\n');
    append(line);
    pending = true;
    live -= line.length + 128;
    if (live >= 0) flush();
  };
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
      const response = parse(await invoke(name, stringify(args ?? {}), error.stack, flush));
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
    text: { value: text },
  });
  return {
    flush,
    render(result) {
      const value = render(result.value);
      return value && value.length > 2 * half ? slice(value, 0, half) + suffix(value) : value;
    }
  };
}`

const outputPart = (value: JSValueHandle) => {
  const text = value.toString()

  if (text !== '<null>') {
    return text
  }

  using length = value.getProp('length')

  return length.toNumber() === text.length ? text : undefined
}

const guestOutput = (head: JSValueHandle, tail?: JSValueHandle) => {
  const prefix = outputPart(head)
  const suffix = tail ? outputPart(tail) : ''

  return prefix === undefined || suffix === undefined
    ? ({ text: '[Cell output incomplete: conversion failed.]', truncated: true } as const)
    : retainCellText(prefix + suffix, tail ? '' : undefined)
}

const makeBridge = (vm: QuickJS, flag: Int32Array) => {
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

    const argsValue = decodeArguments(json)

    vm.callFunction(flush, vm.undefined).dispose()

    const deferred = vm.newPromise()
    const id = ++issued

    pending.set(id, deferred)

    send({
      _tag: 'Call',
      id,
      name: name.toString(),
      arguments: argsValue,
      line: lineIn(stack.toString()) ?? 1,
    })

    return deferred.handle
  }

  const print = (head: JSValueHandle, tail: JSValueHandle, final: JSValueHandle) => {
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
      pending.delete(message.id)

      using value = vm.newString(JSON.stringify(message.result))

      deferred.resolve(value)

      deferred.handle.dispose()
    }
  }

  return { invoke, print, receive, pending }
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
    const { text, ...retention } = guestOutput(value)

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

  const interrupted = () => Atomics.load(flag, 0) === workerFlag.interrupted

  const vm = await QuickJS.create({
    wasm,
    memoryLimit,
    interruptHandler: interrupted,
  })

  const { invoke, print, receive, pending } = makeBridge(vm, flag)

  try {
    using install = vm.evalCode(prelude, 'cell-prelude.js')
    using call = vm.newFunction('invoke', invoke)
    using output = vm.newFunction('print', print)
    using catalog = vm.newString(JSON.stringify(tools))
    using bridge = vm.callFunction(install, vm.undefined, call, output, catalog)
    using render = bridge.getProp('render')
    using flush = bridge.getProp('flush')
    let terminal: WorkerMessage

    try {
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

      const result = await Promise.race([settled, idle.promise])

      terminal = terminalMessage(vm, render, result)
    } catch (error) {
      terminal =
        error instanceof JSException
          ? formatError(error.message, error.stack)
          : formatError(error instanceof Error ? error.message : 'JavaScript cell failed.')
    }

    vm.callFunction(flush, vm.undefined, vm.true).dispose()

    send(terminal)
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
    void runCell(message).then(stop, () => {
      send(formatError('Could not run the JavaScript cell.'))

      self.close()
    })
  } else if (message._tag === 'Cancel') {
    stop()
  }
})

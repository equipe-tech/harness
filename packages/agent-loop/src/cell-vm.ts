import { Clock } from 'effect'
import { QuickJS } from 'quickjs-wasi'
import type { HostFunction, JSValueHandle, Snapshot } from 'quickjs-wasi'

export const cellMemoryLimit = 32 * 1024 * 1024

const maxReusableMemory = 2 * 1024 * 1024
const maxResets = 1024
const wasiErrnoSuccess = 0
const wasiErrnoNoSys = 52
const wasiClockRealtime = 0
const wasiClockMonotonic = 1

type CellVmCallbacks = {
  readonly interrupted: () => boolean
  readonly invoke: HostFunction
  readonly print: HostFunction
  readonly lookup: HostFunction
  readonly access: HostFunction
}

type BoundCellVm = {
  readonly vm: QuickJS
  readonly render: JSValueHandle
  readonly flush: JSValueHandle
  readonly bind: (callbacks: CellVmCallbacks) => void
}

const inactiveHost =
  (vm: QuickJS): HostFunction =>
  () =>
    vm.undefined

const idleCallbacks = (vm: QuickJS): CellVmCallbacks => {
  const noop = inactiveHost(vm)

  return {
    interrupted: () => false,
    invoke: noop,
    print: noop,
    lookup: noop,
    access: noop,
  }
}

const seedCallback = (vm: QuickJS): HostFunction => {
  const words = new Uint32Array(4)

  return (index) => {
    const slot = index.toNumber()

    if (slot === 0) {
      crypto.getRandomValues(words)
    }

    return vm.newNumber(words[slot] ?? 0)
  }
}

const warmSingletons = (vm: QuickJS) => {
  const handles = [vm.global, vm.undefined, vm.null, vm.true, vm.false]

  return handles.length
}

const delegate = (get: () => HostFunction): HostFunction =>
  function (this, ...args) {
    return get().apply(this, args)
  }

type ReusableVm = {
  readonly wasm: WebAssembly.Module
  readonly names: string
  readonly lease: () => BoundCellVm
  readonly reset: () => boolean
  readonly dispose: () => void
}

const createReusableVm = async (
  wasm: WebAssembly.Module,
  names: string,
  compiledPrelude: Uint8Array,
  clock: Clock.Clock,
): Promise<ReusableVm> => {
  let current: CellVmCallbacks | undefined
  let cellStartNs: bigint | undefined

  const readClock = (clockId: number) => {
    if (clockId === wasiClockRealtime) {
      return clock.currentTimeNanosUnsafe()
    }

    if (clockId !== wasiClockMonotonic) {
      return undefined
    }

    const elapsed = cellStartNs === undefined ? 0n : clock.monotonicTimeNanosUnsafe() - cellStartNs

    return elapsed > 0n ? elapsed : 0n
  }

  const vm = await QuickJS.create({
    wasm,
    memoryLimit: cellMemoryLimit,
    interruptHandler: () => current?.interrupted() ?? false,
    wasi: (memory: WebAssembly.Memory) => ({
      clock_time_get: (clockId: number, _precision: bigint, resultPtr: number) => {
        const timeNs = readClock(clockId)

        if (timeNs === undefined) {
          return wasiErrnoNoSys
        }

        new DataView(memory.buffer).setBigUint64(resultPtr, timeNs, true)

        return wasiErrnoSuccess
      },
    }),
  })

  const idle = idleCallbacks(vm)

  current = idle

  warmSingletons(vm)

  const { render, flush } = vm.withScope((scope) => {
    const bridge = vm.callFunction(
      vm.evalBytecode(compiledPrelude),
      vm.undefined,
      vm.newFunction(
        'invoke',
        delegate(() => (current ?? idle).invoke),
      ),
      vm.newFunction(
        'print',
        delegate(() => (current ?? idle).print),
      ),
      vm.newString(names),
      vm.newFunction(
        'lookup',
        delegate(() => (current ?? idle).lookup),
      ),
      vm.newFunction(
        'access',
        delegate(() => (current ?? idle).access),
      ),
      vm.undefined,
      vm.newFunction('seed', seedCallback(vm)),
    )

    return {
      render: scope.escape(bridge.getProp('render')),
      flush: scope.escape(bridge.getProp('flush')),
    }
  })

  const snapshot: Snapshot = vm.snapshot()
  let resets = 0
  let disposed = false

  const dispose = () => {
    if (disposed) {
      return
    }

    disposed = true

    current = idle

    cellStartNs = undefined

    render.dispose()

    flush.dispose()

    vm.dispose()
  }

  const reset = () => {
    current = idle

    cellStartNs = undefined

    if (disposed || resets >= maxResets) {
      dispose()

      return false
    }

    const exports = vm._getExports()

    if (exports.memory.buffer.byteLength > maxReusableMemory) {
      dispose()

      return false
    }

    const memory = new Uint8Array(exports.memory.buffer)

    memory.set(snapshot.memory)

    if (memory.byteLength > snapshot.memory.byteLength) {
      memory.fill(0, snapshot.memory.byteLength)
    }

    exports.qjs_set_runtime_and_context(snapshot.runtimePtr, snapshot.contextPtr)

    exports.__stack_pointer.value = snapshot.stackPointer

    exports.qjs_set_memory_limit(cellMemoryLimit)

    exports.qjs_set_interrupt_handler(1)

    resets += 1

    return true
  }

  return {
    wasm,
    names,
    lease: () => {
      cellStartNs = clock.monotonicTimeNanosUnsafe()

      return {
        vm,
        render,
        flush,
        bind: (callbacks) => {
          current = callbacks
        },
      }
    },
    reset,
    dispose,
  }
}

export const makeCellVmCache = (clock: Clock.Clock = Clock.Clock.defaultValue()) => {
  let compiledPrelude: Uint8Array | undefined
  let cached: ReusableVm | undefined

  const compilePrelude = async (wasm: WebAssembly.Module, source: string, filename: string) => {
    if (compiledPrelude) {
      return compiledPrelude
    }

    using vm = await QuickJS.create({ wasm, memoryLimit: cellMemoryLimit })

    compiledPrelude = vm.compile(source, filename)

    return compiledPrelude
  }

  const acquire = async (
    wasm: WebAssembly.Module,
    names: string,
    preludeSource: string,
    preludeFilename: string,
  ) => {
    if (cached && (cached.wasm !== wasm || cached.names !== names)) {
      cached.dispose()

      cached = undefined
    }

    if (!cached) {
      const bytecode = await compilePrelude(wasm, preludeSource, preludeFilename)

      cached = await createReusableVm(wasm, names, bytecode, clock)
    }

    return cached.lease()
  }

  const reset = () => {
    if (cached && !cached.reset()) {
      cached = undefined
    }
  }

  const clear = () => {
    cached?.dispose()

    cached = undefined
  }

  return { acquire, reset, clear }
}

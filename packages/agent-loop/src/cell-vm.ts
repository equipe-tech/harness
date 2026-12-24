import { Clock, Effect } from 'effect'
import { QuickJS } from 'quickjs-wasi'
import type { HostFunction, JSValueHandle } from 'quickjs-wasi'

import { pooledPrelude } from './cell-prelude.ts'
import { locateCellSeed } from './cell-vm-seed.ts'
import type { BootClock } from './cell-vm-seed.ts'

export const cellMemoryLimit = 32 * 1024 * 1024
export const preludeFilename = 'cell-prelude.js'
const headroom = 256 * 1024
const cellsPerVm = 100
const realtime = 0
const clock = Effect.runSync(Clock.Clock)
let compiledPrelude: Uint8Array | undefined

type PreludeHosts = {
  readonly invoke: HostFunction
  readonly print: HostFunction
  readonly lookup: HostFunction | undefined
  readonly access: HostFunction | undefined
  readonly suspend: HostFunction | undefined
}

export type CellHosts = PreludeHosts & { readonly interrupted: () => boolean }

export const installPrelude = (
  vm: QuickJS,
  load: () => JSValueHandle,
  names: string,
  { invoke, print, lookup, access, suspend }: PreludeHosts,
) => {
  using bridge = vm.withScope((scope) =>
    scope.escape(
      vm.callFunction(
        load(),
        vm.undefined,
        vm.newFunction('invoke', invoke),
        vm.newFunction('print', print),
        vm.newString(names),
        lookup ? vm.newFunction('lookup', lookup) : vm.undefined,
        access ? vm.newFunction('access', access) : vm.undefined,
        suspend ? vm.newFunction('suspend', suspend) : vm.undefined,
      ),
    ),
  )

  return { render: bridge.getProp('render'), flush: bridge.getProp('flush') }
}

const loadPooledPrelude = (vm: QuickJS) => {
  compiledPrelude ??= vm.compile(pooledPrelude.source, preludeFilename)

  return vm.evalBytecode(compiledPrelude)
}

const reserveHeadroom = (vm: QuickJS) => {
  const { gcThreshold } = vm

  vm.newArrayBuffer(new Uint8Array(headroom)).dispose()

  vm.gcThreshold = gcThreshold
}

const captureImage = (vm: QuickJS, memory: WebAssembly.Memory, boot: BootClock) => {
  reserveHeadroom(vm)

  const pristine = new Uint8Array(memory.buffer).slice()
  let cells = 0

  const restore = () => {
    if (memory.buffer.byteLength !== pristine.byteLength) {
      return false
    }

    new Uint8Array(memory.buffer).set(pristine)

    return true
  }

  const seed = locateCellSeed(vm, memory, boot)

  return seed && restore() ? { seed, renew: () => ++cells < cellsPerVm && restore() } : undefined
}

const boot = async (wasm: WebAssembly.Module, names: string, reusable: boolean) => {
  const bootClock = {
    micros: BigInt(1 + Math.floor(Math.random() * 2 ** 50)),
    millis: clock.currentTimeMillisUnsafe(),
  }

  let booting = true
  let faulted = false
  let linear: WebAssembly.Memory | undefined
  let cell: CellHosts | undefined

  const vm = await QuickJS.create({
    wasm,
    memoryLimit: cellMemoryLimit,
    interruptHandler: () => cell?.interrupted() ?? false,
    wasi: (memory: WebAssembly.Memory) => {
      linear = memory

      return {
        clock_time_get: (id: number, _precision: bigint, pointer: number) => {
          const millis = booting ? bootClock.millis : clock.currentTimeMillisUnsafe()
          const micros = booting && id === realtime ? bootClock.micros : BigInt(millis) * 1000n

          new DataView(memory.buffer).setBigUint64(pointer, micros * 1000n, true)

          return 0
        },
      }
    },
  })

  const forward =
    (name: 'invoke' | 'print' | 'lookup' | 'access'): HostFunction =>
    (...args) => {
      try {
        const host = cell?.[name]

        if (!host) {
          throw new Error('No cell is attached to this VM.')
        }

        return host.apply(vm.undefined, args)
      } catch (error) {
        faulted = true

        throw error
      }
    }

  const bridge = installPrelude(vm, () => loadPooledPrelude(vm), names, {
    invoke: forward('invoke'),
    print: forward('print'),
    lookup: forward('lookup'),
    access: forward('access'),
    suspend: undefined,
  })

  const constants = [vm.global, vm.undefined, vm.null, vm.true, vm.false]
  const image = reusable && linear ? captureImage(vm, linear, bootClock) : undefined

  booting = false

  const attach = (next: CellHosts) => {
    cell = next

    image?.seed(clock.currentTimeMillisUnsafe())

    return bridge
  }

  const renew = () => {
    cell = undefined

    return !faulted && image?.renew() === true
  }

  return { vm, names, constants, verified: image !== undefined, attach, renew }
}

type CellVm = Awaited<ReturnType<typeof boot>>

export const cellVms = () => {
  let verifiable = true
  let spare: Promise<CellVm | undefined> | undefined

  const prepare = async (wasm: WebAssembly.Module, names: string) => {
    const candidate = await boot(wasm, names, true)

    if (candidate.verified) {
      return candidate
    }

    candidate.vm.dispose()

    verifiable = false

    return undefined
  }

  const take = async (wasm: WebAssembly.Module, names: string) => {
    const pending = spare

    spare = undefined

    const held = await pending

    if (held?.names === names) {
      return held
    }

    held?.vm.dispose()

    return boot(wasm, names, false)
  }

  const settle = (wasm: WebAssembly.Module, used: CellVm) => {
    if (used.renew()) {
      spare = Promise.resolve(used)

      return
    }

    used.vm.dispose()

    if (verifiable) {
      spare = prepare(wasm, used.names).catch(() => undefined)
    }
  }

  return { take, settle }
}

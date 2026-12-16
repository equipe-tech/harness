import type { Deferred, QuickJS, QuickJSOptions } from 'quickjs-wasi'

import { prelude } from './cell-prelude.ts'
import type { HostMessage, WorkerMessage } from './cell-protocol.ts'

type Durability = NonNullable<Extract<HostMessage, { _tag: 'Start' }>['durability']>

export const fixedEnvironment = {
  timezoneOffset: 0,
  wasi: (memory: WebAssembly.Memory) => ({
    clock_time_get: (_clock: number, _precision: bigint, pointer: number) => {
      new DataView(memory.buffer).setBigUint64(pointer, 1_700_000_000_000_000_000n, true)

      return 0
    },
    random_get: (pointer: number, length: number) => {
      new Uint8Array(memory.buffer, pointer, length).fill(42)

      return 0
    },
  }),
} satisfies Pick<QuickJSOptions, 'wasi' | 'timezoneOffset'>

export const suspension = (
  vm: QuickJS,
  { runtime, resume }: Durability,
  source: string,
  names: string,
) => {
  const trace = new Bun.CryptoHasher('sha256')
  let barrier: Deferred | undefined
  let continued = false
  let reads = 0
  let digest: string | undefined

  trace.update(JSON.stringify(['suspend-v1', runtime, prelude, source, names]))

  const suspend = (pending: number) => {
    if (pending) {
      throw new Error('Await pending reads before suspending.')
    }

    if (barrier) {
      throw new Error('A durable cell can suspend only once.')
    }

    barrier = vm.newPromise()

    return barrier.handle
  }

  const call = (message: Extract<WorkerMessage, { _tag: 'Call' }>, pending: number) => {
    if (barrier || pending !== 0) {
      throw new Error('Await one read at a time before suspend().')
    }

    trace.update(JSON.stringify([message.id, message.name, message.line, message.arguments]))
  }

  const receive = ({ id, result }: Extract<HostMessage, { _tag: 'Result' }>) => {
    if (result._tag !== 'Success' || typeof result.value !== 'string' || id !== ++reads) {
      throw new Error('Durable cells require successful sequential reads.')
    }

    trace.update(JSON.stringify([id, result.value]))
  }

  const reach = () => {
    if (!barrier || continued) {
      return
    }

    digest = trace.digest('hex')

    if (!resume) {
      return
    }

    if (resume.digest !== digest || resume.reads !== reads) {
      throw new Error('The durable script or its read history changed.')
    }

    continued = true

    barrier.resolve(vm.undefined)

    vm.executePendingJobs()
  }

  const finish = (
    result: Awaited<ReturnType<QuickJS['resolvePromise']>> | void,
  ): WorkerMessage | undefined => {
    if (continued || (result && 'error' in result)) {
      return undefined
    }

    if (result) {
      result.value.dispose()
    }

    return !result && digest && !resume
      ? { _tag: 'Done', checkpoint: digest }
      : { _tag: 'Error', message: 'Expected one awaited suspend() in a durable script.' }
  }

  return {
    call,
    receive,
    suspend,
    reach,
    finish,
    suppressOutput: () => !!resume && !continued,
    [Symbol.dispose]: () => barrier?.handle.dispose(),
  }
}

import type { QuickJS } from 'quickjs-wasi'

import { makeCellVmCache } from './cell-vm.ts'
import { serveCells } from './cell-worker-session.ts'

const cache = makeCellVmCache()
let previous: QuickJS | undefined

serveCells(async ({ wasm, tools }) => {
  const names = JSON.stringify(tools.map(({ name }) => name))

  const { vm } = await cache.acquire(wasm, names)

  const value = String(vm === previous)

  previous = vm

  return { terminal: { _tag: 'Done', value }, clean: true, afterSend: cache.reset }
}, cache.clear)

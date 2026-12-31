import { parse } from '@babel/parser'
import { Predicate } from 'effect'

import { fingerprint } from './instrument.ts'

export const boundaries = {
  'packages/agent-loop/src/queued-database-append.ts':
    '26020de0536db103ba86860bd29fa741a01fa42c9e74bafc56c8ad5e51b47796',
  'packages/agent-loop/src/database-protocol.ts':
    '14cbfa8527bfe2ae898378f0eb4ae2c81fa8279e2dc86759f2915b91fb5f9f83',
  'packages/agent-loop/src/database-statements.ts':
    '3cba70ede4ac3518b4ca5ef7a528141c4ee21167fd83e08cd785dfa6ee14085a',
  'packages/agent-loop/src/thread-database.ts':
    'b592ea2a0b8d9659f4383136f3fa7327160031b995fb410cd90859d955260572',
  'packages/agent-loop/src/model-context.ts':
    '79103ad05927d5234187795dc89cf59184b29f70742d0fe98daebd2d8d589fb5',
  'packages/agent-loop/src/request-attachments.ts':
    'f052e9efa682cb70322df18b51d74abeec5a56bab71d0db1937f32c42fac53a7',
  'packages/agent-loop/src/cell-worker-pool.ts':
    '0d503b3a67c8f9d1a0a256ac88f4c0a796900221e20c7ebc0e774192ad9cc3f9',
  'packages/agent-loop/src/cell-worker.ts':
    'e37c6e157caabe3f459f0672ee8c9e898a814aab60b98d5fc44d56a766e18634',
  'packages/agent-loop/src/cell-vm.ts':
    '71a7d84088559cb4171ba9f55bc4369ee22c43f50098f2cbc0450e3581d0dc72',
  'apps/server/scripts/agent-loop-options.ts':
    '5f7165e56e693fbac782906ec350f6536915d63b58b72bb68a6d144286797891',
  'apps/server/scripts/agent-loop-runtime.ts':
    '75f2a093fab94aff0375db7fe07e97fc5373a9822853250463f25ab5a7380658',
  'apps/server/scripts/agent-loop-counter.ts':
    '77d6fdfbc3ab68a845715ad4ed245ab14fb6c02ae9ca0a473e700d666d5c8eb4',
  'apps/server/scripts/agent-loop-database.ts':
    'df7f3e723352f01ed629c3f89dc560a59ab01a66c1f06534b7ff82ff9fc720f2',
  'packages/agent-loop/src/background-waits.ts':
    '834731e096033c949d19efd15838a897bd63521dec98fb6b04b893189c88d2e5',
  'packages/agent-loop/src/request-waits.ts':
    'cc9d73cd3e8bbdd1c4ed7a929949befedfae0b73774c29ed8edd5db82f84928b',
  'packages/agent-loop/src/resident-history.ts':
    'c5b0b63c3fa48c45cddb49507ce6d2e4c4c99b36278d2110f9f22d27caa6771b',
  'packages/agent-loop/src/run-end.ts':
    '1610d389fdcbf56f4853fec6057fa58ebd7ac410409fb3b51043ca444d292f2b',
  'packages/thread-runtime/src/run-observation.ts':
    '4f2a52bc5e7e36f5ea61e398776dd2724a380476a70042bcad0b2b8b04b41790',
  'packages/agent-loop/src/thread-store.ts':
    'd9fc12de50065f708c6191a00d7f7ba899ea454a932d4674254fa1baa33dce04',
}

const locations = new Set(['start', 'end', 'loc', 'trailingComma', 'parenStart'])
const displayRows = new Set(['WorkspaceThreadRow', 'WorkspaceStartRow'])

const syntax = (key: string, value: unknown) => {
  if (
    key === 'extra' &&
    Predicate.isObject(value) &&
    Object.keys(value).every((name) => locations.has(name))
  ) {
    return undefined
  }

  if (locations.has(key)) {
    return undefined
  }

  return typeof value === 'bigint' ? String(value) : value
}

export const reviewedSyntax = (path: keyof typeof boundaries, source: string) => {
  const { program } = parse(source, {
    sourceType: 'module',
    plugins: ['typescript'],
    attachComment: false,
    createParenthesizedExpressions: true,
  })

  if (path === 'packages/agent-loop/src/database-protocol.ts') {
    program.body = program.body.filter((node) => {
      const declaration = node.type === 'ExportNamedDeclaration' ? node.declaration : undefined

      return declaration?.type !== 'TSTypeAliasDeclaration' || !displayRows.has(declaration.id.name)
    })
  }

  return fingerprint(JSON.stringify(program, syntax))
}

export const checkBoundary = (path: keyof typeof boundaries, source: string) => {
  const actual = reviewedSyntax(path, source)

  if (actual !== boundaries[path]) {
    throw new Error(`Unreviewed source: ${path} (review hash: ${actual})`)
  }

  return fingerprint(source)
}

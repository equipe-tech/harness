import { parse } from '@babel/parser'
import { Predicate } from 'effect'

import { fingerprint } from './instrument.ts'

export const boundaries = {
  'packages/agent-loop/src/queued-database-append.ts':
    '26020de0536db103ba86860bd29fa741a01fa42c9e74bafc56c8ad5e51b47796',
  'packages/agent-loop/src/database-protocol.ts':
    'b05077a186d1d06d58ff3f8c8b814e2e348406542bd4a1e15fac4dd2bae40ff6',
  'packages/agent-loop/src/database-statements.ts':
    '90b4bd0a7ca09a5db90120145b7e227c7cdd2b2f122028ea91e0750dde47b1d8',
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
    '3accb375379e088f7a8de5c542f7a6d8dbb8b2fa8f7537de63539707b2019f70',
  'packages/agent-loop/src/run-end.ts':
    '1610d389fdcbf56f4853fec6057fa58ebd7ac410409fb3b51043ca444d292f2b',
  'packages/thread-runtime/src/run-observation.ts':
    '7fd9692c1c1fd437819303f4f30d78c23dd47ef94b662ea28e8e5e1d3ec0a98a',
  'packages/agent-loop/src/thread-store.ts':
    'b0685f0d560aca40806fa2cfa0068c616b5e2c17031bffeb043016a5ba10cfd1',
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

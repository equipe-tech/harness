import { parse } from '@babel/parser'
import { Predicate } from 'effect'

import { fingerprint } from './instrument.ts'

export const boundaries = {
  'packages/agent-loop/src/queued-database-append.ts':
    '26020de0536db103ba86860bd29fa741a01fa42c9e74bafc56c8ad5e51b47796',
  'packages/agent-loop/src/database-protocol.ts':
    '551e58f099f2d5bd87830c7469cbc75f3f6ac729c778f906cb9e8cd03f189bac',
  'packages/agent-loop/src/database-statements.ts':
    '90b4bd0a7ca09a5db90120145b7e227c7cdd2b2f122028ea91e0750dde47b1d8',
  'packages/agent-loop/src/thread-database.ts':
    '35895e78888e608f6bb5179e2b2c0b21a1a0c0fcf9a0f1850b2e8207ab95530a',
  'packages/agent-loop/src/model-context.ts':
    '79103ad05927d5234187795dc89cf59184b29f70742d0fe98daebd2d8d589fb5',
  'packages/agent-loop/src/request-attachments.ts':
    'f052e9efa682cb70322df18b51d74abeec5a56bab71d0db1937f32c42fac53a7',
  'packages/agent-loop/src/cell-worker-pool.ts':
    '0d503b3a67c8f9d1a0a256ac88f4c0a796900221e20c7ebc0e774192ad9cc3f9',
  'packages/agent-loop/src/cell-worker.ts':
    'f3c811a0de9ca4e5879e6bf90be3ca9841d14d920ebc1604434d2ee0d43a1722',
  'packages/agent-loop/src/cell-vm.ts':
    '60376da35f8c3cfa3f762484c63fe8cfda43246b29dd5590e65f021b9516642a',
  'apps/server/scripts/agent-loop-options.ts':
    '2c70cd7ad53e5b2faaed0e2d385b224d24e7a93c407f78210481c63ba7fe78e3',
  'apps/server/scripts/agent-loop-runtime.ts':
    '914fa4ac7e35a7360bcf944c86e95397f61bc1728b565fbf710674f9aa5f051e',
  'apps/server/scripts/agent-loop-counter.ts':
    '77d6fdfbc3ab68a845715ad4ed245ab14fb6c02ae9ca0a473e700d666d5c8eb4',
  'apps/server/scripts/agent-loop-database.ts':
    'df7f3e723352f01ed629c3f89dc560a59ab01a66c1f06534b7ff82ff9fc720f2',
  'packages/agent-loop/src/background-waits.ts':
    '834731e096033c949d19efd15838a897bd63521dec98fb6b04b893189c88d2e5',
  'packages/agent-loop/src/request-waits.ts':
    'cc9d73cd3e8bbdd1c4ed7a929949befedfae0b73774c29ed8edd5db82f84928b',
  'packages/agent-loop/src/resident-history.ts':
    '87730626bbfc4b680d632f46a4a7f0a7926cb768939600f737d9a2d2815b97ef',
  'packages/agent-loop/src/run-end.ts':
    '1610d389fdcbf56f4853fec6057fa58ebd7ac410409fb3b51043ca444d292f2b',
  'packages/thread-runtime/src/run-observation.ts':
    '274d1f0af0bfa15f1e7ed7984b5fb1860f91704a951a3037a2d5431f52bae84a',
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

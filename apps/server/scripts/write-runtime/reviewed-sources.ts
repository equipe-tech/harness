import { parse } from '@babel/parser'
import { Predicate } from 'effect'

import { fingerprint } from './instrument.ts'

export const boundaries = {
  'packages/agent-loop/src/queued-database-append.ts':
    '26020de0536db103ba86860bd29fa741a01fa42c9e74bafc56c8ad5e51b47796',
  'packages/agent-loop/src/database-protocol.ts':
    '41b67fe421ea78d9a87d35a812bc84c415c35ed0541ae653d597b34e9ce8b900',
  'packages/agent-loop/src/database-statements.ts':
    '0cdd1a4d5d41737f6578776f7a16339e81b2d6f01d304b993e717236c60bb0c3',
  'packages/agent-loop/src/thread-database.ts':
    '5916e2b64a54a0ef62493d5c95d71f45d68674aa3938ff8e756e1ce63e368502',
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
    '939b44fae5e1f83bb272a6d38d0c1d988683222c08fe44099fb08120dc422063',
  'packages/agent-loop/src/request-waits.ts':
    '0c837bbd9380ff5db90aab3a6ea66aa5363554326c8b30b08aaf7536350dbe34',
  'packages/agent-loop/src/resident-history.ts':
    '2e3d75c7b05b48a2ea60cb029d2c5c9f3da3eaf27ff1f35430ad3f61912053cf',
  'packages/agent-loop/src/run-end.ts':
    '1610d389fdcbf56f4853fec6057fa58ebd7ac410409fb3b51043ca444d292f2b',
  'packages/thread-runtime/src/run-observation.ts':
    '5b87b651cd4d443f8da02f006eff9db947aafa1ec7d84f6b0fe0ba6b7db9f4ba',
  'packages/agent-loop/src/thread-store.ts':
    '9b29635c7747efb866ba907dcc474346b7c2c2297e3335d85226370cce1ec89f',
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

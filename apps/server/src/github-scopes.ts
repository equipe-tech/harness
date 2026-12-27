export const workflowScope = 'workflow'

const required: ReadonlyArray<{
  readonly scope: string
  readonly grantedBy: ReadonlyArray<string>
}> = [
  { scope: 'repo', grantedBy: ['repo'] },
  { scope: 'read:org', grantedBy: ['read:org', 'write:org', 'admin:org'] },
  { scope: workflowScope, grantedBy: [workflowScope] },
]

export const missingScopes = (listed: string) => {
  const granted = listed
    .split(',')
    .map((scope) => scope.trim())
    .filter(Boolean)

  return granted.length === 0
    ? []
    : required.flatMap(({ scope, grantedBy }) =>
        grantedBy.some((other) => granted.includes(other)) ? [] : [scope],
      )
}

const tokenVariable = /^(?:GH|GITHUB)_TOKEN$/u

export const gitHubTokenVariable = (source: string) =>
  tokenVariable.test(source) ? source : undefined

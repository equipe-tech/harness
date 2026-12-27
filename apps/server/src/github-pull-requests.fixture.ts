import {
  Array as List,
  decodeUnknownSync,
  fromJsonString,
  Record,
  String as Text,
  Struct,
  Unknown,
} from 'effect/Schema'

import type { Call, Pull, Repository, World } from './fake-github-world.test-utils.ts'

const Query = Struct({ query: Text, variables: Record(Text, Unknown) })

const decodeQuery = decodeUnknownSync(fromJsonString(Query))

const kindOf = (args: ReadonlyArray<string>, input: string) => {
  if (args[0] === 'auth') {
    return { kind: 'auth', path: args[1] ?? '' }
  }

  if (args[1] === 'user') {
    return { kind: 'user', path: 'user' }
  }

  const methodAt = args.indexOf('--method')

  if (methodAt !== -1) {
    return { kind: args[methodAt + 1] ?? '', path: args[methodAt + 2] ?? '' }
  }

  const { query } = decodeQuery(input)

  return {
    kind: query.startsWith('mutation') ? (/result: (\w+)/u.exec(query)?.[1] ?? '') : 'query',
    path: 'graphql',
  }
}

const answer = (code: number, stdout: string, stderr: string) => ({ code, stdout, stderr })

const rejected = (
  data: unknown,
  errors: ReadonlyArray<{
    readonly message: string
    readonly extensions?: { readonly fieldName: string }
  }>,
) => answer(1, JSON.stringify({ data, errors }), `gh: ${errors[0]?.message ?? ''}`)

const nodeOf = (found: Repository, node: Pull) => {
  const stack = found.stacks.find(({ pulls }) => pulls.some((number) => number === node['number']))

  return {
    ...node,
    stack:
      stack === undefined
        ? null
        : {
            number: stack.number,
            size: stack.pulls.length,
            baseRefName: stack.base,
            entries: {
              nodes: stack.pulls.map((number, index) => ({
                position: index + 1,
                pullRequest: { number },
              })),
            },
          },
  }
}

const resolve = (found: Repository, { query, variables }: typeof Query.Type) => {
  const errors: Array<{ readonly type: string; readonly message: string }> = []

  const selections = query.matchAll(
    /(a\d+): pullRequests?\((headRefName|baseRefName|number): \$a\d+(, states: OPEN)?/gu,
  )

  const aliases = Array.from(selections, ([, alias = '', field = '', open]) => {
    const matches = found.pulls
      .filter(
        (node) =>
          node[field] === variables[alias] && (open === undefined || node['state'] === 'OPEN'),
      )
      .map((node) => nodeOf(found, node))

    if (field !== 'number') {
      return { alias, value: { nodes: matches.slice(0, 5) } }
    }

    if (matches.length === 0) {
      errors.push({ type: 'NOT_FOUND', message: 'Could not resolve to a PullRequest' })
    }

    return { alias, value: matches[0] ?? null }
  })

  return { errors, aliases }
}

const repositoryOf = (key: string, found: Repository) => {
  const [owner = '', name = ''] = key.split('/')
  const [parentOwner = '', parentName = ''] = found.parent?.split('/') ?? []

  return {
    owner: { login: owner },
    name,
    isFork: found.parent !== null,
    parent: found.parent === null ? null : { owner: { login: parentOwner }, name: parentName },
    defaultBranchRef: { name: found.defaultBranch },
    mergeCommitAllowed: true,
    squashMergeAllowed: true,
    rebaseMergeAllowed: false,
    viewerPermission: found.permission,
    viewerDefaultMergeMethod: found.preferred,
  }
}

const missingStackField = () => {
  const message = "Field 'stack' doesn't exist on type 'PullRequest'"

  return answer(
    1,
    JSON.stringify({ errors: [{ message, extensions: { fieldName: 'stack' } }] }),
    `gh: ${message}`,
  )
}

const drifted = ({ drift }: World, found: Repository, previous: number): Repository => {
  return drift === undefined || previous < drift.from
    ? found
    : {
        ...found,
        pulls: found.pulls.map((node) =>
          node['number'] === drift.pull ? { ...node, ...drift.fields } : node,
        ),
      }
}

const LaterPages = Struct({ laterPages: List(List(Unknown)) })

const pageOf = (found: Repository, { variables }: typeof Query.Type) => {
  const node = found.pulls.find((pull) => pull['headRefOid'] === variables['head'])
  const { laterPages } = decodeUnknownSync(LaterPages)(node)
  const index = Number(variables['after'])

  const pageInfo = {
    hasNextPage: index + 1 < laterPages.length,
    endCursor: String(index + 1),
  }

  const contexts = { pageInfo, nodes: laterPages[index] ?? [] }

  return { repository: { object: { statusCheckRollup: { contexts } } } }
}

const openHeads = (found: Repository, { query, variables }: typeof Query.Type) => {
  const size = Number(/first: (\d+), after: \$after/u.exec(query)?.[1])
  const start = Number(variables['after'] ?? 0)

  const matches = found.pulls.filter(
    (node) => node['headRefName'] === variables['branch'] && node['state'] === 'OPEN',
  )

  const pageInfo = { hasNextPage: start + size < matches.length, endCursor: String(start + size) }
  const pullRequests = { pageInfo, nodes: matches.slice(start, start + size) }

  return { repository: { pullRequests } }
}

const evaluate = (state: World, input: string, previous: number) => {
  const request = decodeQuery(input)
  const key = `${String(request.variables['owner'])}/${String(request.variables['name'])}`
  const found = state.repositories[key]

  if (found === undefined) {
    return rejected({ repository: null }, [{ message: 'Could not resolve to a Repository' }])
  }

  if (state.stackless && request.query.includes('stack {')) {
    return missingStackField()
  }

  if (request.query.includes('object(oid:')) {
    return answer(0, JSON.stringify({ data: pageOf(found, request) }), '')
  }

  if (request.query.includes('after: $after')) {
    return answer(0, JSON.stringify({ data: openHeads(found, request) }), '')
  }

  const { errors, aliases } = resolve(drifted(state, found, previous), request)

  const data = {
    viewer: { login: 'ana' },
    rateLimit: { resetAt: '2999-01-01T00:00:00Z' },
    repository: aliases.reduce(
      (fields, { alias, value }) => Object.assign(fields, { [alias]: value }),
      repositoryOf(key, found),
    ),
  }

  return errors.length === 0 ? answer(0, JSON.stringify({ data }), '') : rejected(data, errors)
}

const merged = (state: World, number: number): World => ({
  ...state,
  repositories: Object.fromEntries(
    Object.entries(state.repositories).map(([key, value]) => [
      key,
      {
        ...value,
        pulls: value.pulls.map((node) =>
          node['number'] === number ? { ...node, state: 'MERGED' } : node,
        ),
      },
    ]),
  ),
})

export const fakeGitHubCli = (initial: World) => {
  const calls: Array<Call> = []
  let state = initial

  const respond = (args: ReadonlyArray<string>, input: string, token: string | undefined) => {
    const { kind, path } = kindOf(args, input)
    const previous = calls.filter((call) => call.kind === kind).length

    calls.push({ kind, path, input, token })

    const scripted = state.script[kind]
    const next = scripted?.[Math.min(previous, scripted.length - 1)]

    if (next) {
      if (next.merges !== undefined) {
        state = merged(state, next.merges)
      }

      return answer(next.code, next.stdout, next.stderr)
    }

    if (kind === 'auth') {
      return answer(0, `fixture-token-${previous + 1}\n`, '')
    }

    return kind === 'query' ? evaluate(state, input, previous) : answer(1, '', 'unexpected write')
  }

  return { calls, respond }
}

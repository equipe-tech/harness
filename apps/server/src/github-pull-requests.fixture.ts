import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  Array as List,
  decodeUnknownSync,
  fromJsonString,
  Record,
  String as Text,
  Struct,
  Unknown,
} from 'effect/Schema'

import { Call, World } from './fake-github-world.test-utils.ts'
import type { Pull, Repository } from './fake-github-world.test-utils.ts'

const [directory = '', ...args] = process.argv.slice(2)

const input = await Bun.stdin.text()

const worldFile = join(directory, 'world.json')
const callFile = join(directory, 'calls.jsonl')

const state = decodeUnknownSync(fromJsonString(World))(readFileSync(worldFile, 'utf8'))

const Query = Struct({ query: Text, variables: Record(Text, Unknown) })

const decodeQuery = decodeUnknownSync(fromJsonString(Query))

const decodeCall = decodeUnknownSync(fromJsonString(Call))

const methodAt = args.indexOf('--method')

const kindOf = () => {
  if (methodAt !== -1) {
    return args[methodAt + 1] ?? ''
  }

  const { query } = decodeQuery(input)

  return query.startsWith('mutation') ? (/result: (\w+)/u.exec(query)?.[1] ?? '') : 'query'
}

const kind = kindOf()
const path = methodAt === -1 ? 'graphql' : (args[methodAt + 2] ?? '')

const previous = readFileSync(callFile, 'utf8')
  .split('\n')
  .filter((line) => line !== '' && decodeCall(line).kind === kind).length

appendFileSync(callFile, `${JSON.stringify({ kind, path, input })}\n`)

const answer = (code: number, stdout: string, stderr: string) => {
  process.stdout.write(stdout)

  process.stderr.write(stderr)

  process.exitCode = code
}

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

  answer(
    1,
    JSON.stringify({ errors: [{ message, extensions: { fieldName: 'stack' } }] }),
    `gh: ${message}`,
  )
}

const drifted = (found: Repository): Repository => {
  const { drift } = state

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

const evaluate = () => {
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

  const { errors, aliases } = resolve(drifted(found), request)

  const data = {
    rateLimit: { resetAt: '2999-01-01T00:00:00Z' },
    repository: aliases.reduce(
      (fields, { alias, value }) => Object.assign(fields, { [alias]: value }),
      repositoryOf(key, found),
    ),
  }

  return errors.length === 0 ? answer(0, JSON.stringify({ data }), '') : rejected(data, errors)
}

const scripted = state.script[kind]
const next = scripted?.[Math.min(previous, scripted.length - 1)]

if (next) {
  if (next.merges !== undefined) {
    const repositories = Object.fromEntries(
      Object.entries(state.repositories).map(([key, value]) => [
        key,
        {
          ...value,
          pulls: value.pulls.map((node) =>
            node['number'] === next.merges ? { ...node, state: 'MERGED' } : node,
          ),
        },
      ]),
    )

    writeFileSync(worldFile, JSON.stringify({ ...state, repositories }))
  }

  answer(next.code, next.stdout, next.stderr)
} else if (kind === 'query') {
  evaluate()
} else {
  answer(1, '', 'unexpected write')
}

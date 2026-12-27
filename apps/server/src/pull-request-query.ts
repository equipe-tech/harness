import { Schema } from 'effect'

export type PullRequestWants = {
  readonly branches?: ReadonlyArray<string>
  readonly numbers?: ReadonlyArray<number>
  readonly heads?: ReadonlyArray<string>
  readonly bases?: ReadonlyArray<string>
}

export type PullRequestAlias =
  | { readonly kind: 'branches' | 'heads' | 'bases'; readonly value: string }
  | { readonly kind: 'numbers'; readonly value: number }

const aliasesPerRequest = 20

export const newestCount = 5

export const pullRequestChunks = (wants: PullRequestWants) => {
  const aliases: ReadonlyArray<PullRequestAlias> = [
    ...(wants.branches ?? []).map((value) => ({ kind: 'branches' as const, value })),
    ...(wants.numbers ?? []).map((value) => ({ kind: 'numbers' as const, value })),
    ...(wants.heads ?? []).map((value) => ({ kind: 'heads' as const, value })),
    ...(wants.bases ?? []).map((value) => ({ kind: 'bases' as const, value })),
  ]

  return Array.from(
    { length: Math.max(1, Math.ceil(aliases.length / aliasesPerRequest)) },
    (_, index) => aliases.slice(index * aliasesPerRequest, (index + 1) * aliasesPerRequest),
  )
}

const contextSelection = `{
    pageInfo { hasNextPage endCursor }
    nodes {
      __typename
      ... on CheckRun {
        id name title status conclusion detailsUrl startedAt completedAt
        checkSuite { app { slug } workflowRun { event workflow { id name } } }
      }
      ... on StatusContext { id context state targetUrl createdAt }
    }
  }`

const fields = `
fragment pull on PullRequest {
  id number title url state isDraft mergeable mergeStateStatus reviewDecision
  headRefOid headRefName baseRefName isCrossRepository headRepositoryOwner { login }
  headRepository { name owner { login } }
  additions deletions changedFiles updatedAt mergedAt
  isInMergeQueue isMergeQueueEnabled mergeQueueEntry { position }
  timelineItems(last: 1, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
    nodes { ... on RemovedFromMergeQueueEvent { createdAt } }
  }
  reviewThreads(first: 100) { nodes { isResolved } }
  commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100) ${contextSelection} } } } }
}`

export const checkPageQuery = `query($owner: String!, $name: String!, $head: GitObjectID!, $after: String!) {
  viewer { login } rateLimit { limit remaining resetAt }
  repository(owner: $owner, name: $name) {
    object(oid: $head) { ... on Commit { statusCheckRollup {
      contexts(first: 100, after: $after) ${contextSelection}
    } } }
  }
}`

export const openHeadsQuery = `query($owner: String!, $name: String!, $branch: String!, $after: String) {
  viewer { login } rateLimit { limit remaining resetAt }
  repository(owner: $owner, name: $name) {
    pullRequests(headRefName: $branch, states: OPEN, first: 100, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes { number headRepositoryOwner { login } }
    }
  }
}`

const stackFields =
  'stack { number size baseRefName entries(first: 50) { nodes { position pullRequest { number } } } }'

const newest = `first: ${newestCount}, orderBy: { field: UPDATED_AT, direction: DESC }`

const selection = (kind: PullRequestAlias['kind'], alias: string, selected: string) => {
  switch (kind) {
    case 'numbers':
      return `${alias}: pullRequest(number: $${alias}) { ${selected} }`
    case 'branches':
      return `${alias}: pullRequests(headRefName: $${alias}, ${newest}) { nodes { ${selected} } }`
    case 'heads':
      return `${alias}: pullRequests(headRefName: $${alias}, states: OPEN, ${newest}) { nodes { ...pull } }`
    default:
      return `${alias}: pullRequests(baseRefName: $${alias}, states: OPEN, ${newest}) { nodes { ...pull } }`
  }
}

export const pullRequestQuery = (aliases: ReadonlyArray<PullRequestAlias>, withStack: boolean) => {
  const selected = `...pull ${withStack ? stackFields : ''}`

  const selections = aliases.map(({ kind }, index) => selection(kind, `a${index}`, selected))

  const parameters = [
    '$owner: String!',
    '$name: String!',
    ...aliases.map(({ kind }, index) => `$a${index}: ${kind === 'numbers' ? 'Int' : 'String'}!`),
  ]

  return {
    document: `query(${parameters.join(', ')}) {
  viewer { login } rateLimit { limit remaining resetAt }
  repository(owner: $owner, name: $name) {
    owner { login } name defaultBranchRef { name } parent { owner { login } name } isFork
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed viewerPermission viewerDefaultMergeMethod
    ${selections.join('\n    ')}
  }
}${aliases.length === 0 ? '' : fields}`,
    variables: Object.fromEntries(aliases.map(({ value }, index) => [`a${index}`, value])),
  }
}

const Login = Schema.Struct({ login: Schema.String })

const Named = Schema.Struct({ name: Schema.String })

export const RepositoryNode = Schema.Struct({
  owner: Login,
  name: Schema.String,
  isFork: Schema.Boolean,
  parent: Schema.NullOr(Schema.Struct({ owner: Login, name: Schema.String })),
  defaultBranchRef: Schema.NullOr(Named),
  mergeCommitAllowed: Schema.Boolean,
  squashMergeAllowed: Schema.Boolean,
  rebaseMergeAllowed: Schema.Boolean,
  viewerPermission: Schema.NullOr(Schema.String),
  viewerDefaultMergeMethod: Schema.String,
})

export const CheckContextNode = Schema.Union([
  Schema.Struct({
    __typename: Schema.Literal('CheckRun'),
    id: Schema.optionalKey(Schema.String),
    name: Schema.NonEmptyString,
    title: Schema.optionalKey(Schema.NullOr(Schema.String)),
    status: Schema.String,
    conclusion: Schema.NullOr(Schema.String),
    detailsUrl: Schema.NullOr(Schema.String),
    startedAt: Schema.NullOr(Schema.String),
    completedAt: Schema.NullOr(Schema.String),
    checkSuite: Schema.NullOr(
      Schema.Struct({
        app: Schema.optionalKey(Schema.NullOr(Schema.Struct({ slug: Schema.String }))),
        workflowRun: Schema.NullOr(
          Schema.Struct({
            event: Schema.optionalKey(Schema.String),
            workflow: Schema.Struct({ id: Schema.optionalKey(Schema.String), name: Schema.String }),
          }),
        ),
      }),
    ),
  }),
  Schema.Struct({
    __typename: Schema.Literal('StatusContext'),
    id: Schema.optionalKey(Schema.String),
    context: Schema.NonEmptyString,
    state: Schema.String,
    targetUrl: Schema.NullOr(Schema.String),
    createdAt: Schema.String,
  }),
])

export const PageInfo = Schema.Struct({
  hasNextPage: Schema.Boolean,
  endCursor: Schema.NullOr(Schema.String),
})

const Rollup = Schema.Struct({
  contexts: Schema.Struct({
    pageInfo: PageInfo,
    nodes: Schema.Array(Schema.Unknown),
  }),
})

export const CheckPage = Schema.Struct({
  repository: Schema.Struct({
    object: Schema.NullOr(Schema.Struct({ statusCheckRollup: Schema.NullOr(Rollup) })),
  }),
})

export const OpenHeadsPage = Schema.Struct({
  repository: Schema.Struct({
    pullRequests: Schema.Struct({
      pageInfo: PageInfo,
      nodes: Schema.Array(
        Schema.Struct({
          number: Schema.Int.check(Schema.isGreaterThan(0)),
          headRepositoryOwner: Schema.NullOr(Login),
        }),
      ),
    }),
  }),
})

export const PullRequestNode = Schema.Struct({
  id: Schema.String,
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  title: Schema.String,
  url: Schema.String,
  state: Schema.Literals(['OPEN', 'CLOSED', 'MERGED']),
  isDraft: Schema.Boolean,
  mergeable: Schema.String,
  mergeStateStatus: Schema.String,
  reviewDecision: Schema.NullOr(Schema.String),
  headRefOid: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40,64}$/u)),
  headRefName: Schema.NonEmptyString,
  baseRefName: Schema.NonEmptyString,
  isCrossRepository: Schema.Boolean,
  headRepositoryOwner: Schema.NullOr(Login),
  headRepository: Schema.NullOr(Schema.Struct({ name: Schema.String, owner: Login })),
  additions: Schema.Natural,
  deletions: Schema.Natural,
  changedFiles: Schema.Natural,
  updatedAt: Schema.String,
  mergedAt: Schema.optionalKey(Schema.NullOr(Schema.DateTimeUtcFromString)),
  isInMergeQueue: Schema.Boolean,
  isMergeQueueEnabled: Schema.Boolean,
  mergeQueueEntry: Schema.NullOr(Schema.Struct({ position: Schema.NullOr(Schema.Natural) })),
  timelineItems: Schema.optionalKey(
    Schema.Struct({
      nodes: Schema.Array(Schema.Struct({ createdAt: Schema.DateTimeUtcFromString })),
    }),
  ),
  reviewThreads: Schema.Struct({
    nodes: Schema.Array(Schema.Struct({ isResolved: Schema.Boolean })),
  }),
  commits: Schema.Struct({
    nodes: Schema.Array(
      Schema.Struct({
        commit: Schema.Struct({
          oid: Schema.optionalKey(Schema.String),
          statusCheckRollup: Schema.NullOr(Rollup),
        }),
      }),
    ),
  }),
  stack: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        number: Schema.Int.check(Schema.isGreaterThan(0)),
        size: Schema.Int,
        baseRefName: Schema.NonEmptyString,
        entries: Schema.Struct({
          nodes: Schema.Array(
            Schema.NullOr(
              Schema.Struct({
                position: Schema.Int,
                pullRequest: Schema.NullOr(Schema.Struct({ number: Schema.Int })),
              }),
            ),
          ),
        }),
      }),
    ),
  ),
})

import { GitHubItemTarget } from '@harness/contracts/github-links'
import type { GitHubRemote, GitHubSubject, GitHubTarget } from '@harness/contracts/github-links'
import { GitHubSegment } from '@harness/contracts/github-repositories'
import { Schema } from 'effect'

export const GitHubReference = Schema.TaggedUnion({
  Item: { repository: Schema.optionalKey(Schema.String), number: Schema.Number },
  Commit: { repository: Schema.optionalKey(Schema.String), sha: Schema.String },
  User: { login: Schema.String },
})

export type GitHubReference = typeof GitHubReference.Type

const isSegment = Schema.is(GitHubSegment)

const gitHubHosts = new Set(['github.com', 'www.github.com'])

const commitSha = /^[0-9a-f]{7,40}$/u

const itemNumber = /^[1-9]\d{0,9}$/u

const commentAnchor =
  /^#(?:issuecomment-(\d{1,15})|(?:discussion_)?r(\d{1,15})|pullrequestreview-(\d{1,15}))$/u

const referencePattern =
  /(?<![\w./\\#@&-])(?:(?:(?<itemRepository>[\w.-]+\/[\w.-]+))?#(?<number>[1-9]\d{0,9})(?![\w-]|\.\w)|(?:(?<commitRepository>[\w.-]+\/[\w.-]+)@)?(?<sha>[0-9a-f]{7,40})(?![\w-]|\.\w)|@(?<login>[A-Za-z\d](?:[A-Za-z\d-]{0,37}[A-Za-z\d])?)(?![\w/-]|\.\w))/gu

export const isGitHubUrl = (url: string) => {
  const parsed = URL.parse(url)

  return (
    parsed !== null &&
    (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
    gitHubHosts.has(parsed.hostname.toLowerCase())
  )
}

const anchorSubject = (hash: string): GitHubSubject | undefined => {
  const match = commentAnchor.exec(hash)

  if (match?.[1] !== undefined) {
    return { _tag: 'IssueComment', id: Number(match[1]) }
  }

  if (match?.[2] !== undefined) {
    return { _tag: 'ReviewComment', id: Number(match[2]) }
  }

  return match?.[3] === undefined ? undefined : { _tag: 'Review', id: Number(match[3]) }
}

const repositoryPath = (url: string) => {
  const parsed = URL.parse(url)

  if (parsed === null || !isGitHubUrl(url)) {
    return undefined
  }

  const [owner, name, ...rest] = parsed.pathname.split('/').filter(Boolean)

  return owner !== undefined && name !== undefined && isSegment(owner) && isSegment(name)
    ? { repository: { owner, name }, rest, hash: parsed.hash }
    : undefined
}

const itemSubject = (
  kind: string,
  [section, sha]: ReadonlyArray<string>,
  hash: string,
): GitHubSubject | undefined =>
  kind === 'pull' && section === 'commits' && sha !== undefined && commitSha.test(sha)
    ? { _tag: 'Commit', sha }
    : anchorSubject(hash)

const commitTarget = (repository: GitHubRemote, sha: string): GitHubTarget | undefined =>
  commitSha.test(sha) ? { _tag: 'Commit', ...repository, sha } : undefined

const itemTarget = (
  repository: GitHubRemote,
  [kind, id, ...rest]: ReadonlyArray<string>,
  hash: string,
): GitHubTarget | undefined => {
  if ((kind !== 'pull' && kind !== 'issues') || id === undefined || !itemNumber.test(id)) {
    return undefined
  }

  const item = { _tag: 'Item' as const, ...repository, number: Number(id) }
  const subject = itemSubject(kind, rest, hash)

  return subject === undefined ? item : { ...item, subject }
}

export const gitHubUrlTarget = (url: string): GitHubTarget | undefined => {
  const path = repositoryPath(url)

  if (path === undefined) {
    return undefined
  }

  const [kind, id] = path.rest

  return kind === 'commit' && id !== undefined
    ? commitTarget(path.repository, id)
    : itemTarget(path.repository, path.rest, path.hash)
}

const isItemTarget = Schema.is(GitHubItemTarget)

export const statusTargets = (
  target: GitHubTarget | undefined,
): ReadonlyArray<GitHubItemTarget> => {
  if (target?._tag !== 'Item') {
    return []
  }

  const { owner, name, number } = target

  return [{ owner, name, number }].filter(isItemTarget)
}

const isCommitLike = (sha: string) => /\d/u.test(sha) && /[a-f]/u.test(sha)

const itemReference = (number: string, repository: string | undefined) =>
  repository === undefined
    ? GitHubReference.cases.Item.make({ number: Number(number) })
    : GitHubReference.cases.Item.make({ number: Number(number), repository })

const commitReference = (sha: string, repository: string | undefined) =>
  repository === undefined
    ? GitHubReference.cases.Commit.make({ sha })
    : GitHubReference.cases.Commit.make({ sha, repository })

const matchedReference = (groups: Record<string, string | undefined>) => {
  const { itemRepository, number, commitRepository, sha, login } = groups

  if (number !== undefined) {
    return itemReference(number, itemRepository)
  }

  if (sha !== undefined) {
    return commitRepository !== undefined || isCommitLike(sha)
      ? commitReference(sha, commitRepository)
      : undefined
  }

  return login === undefined ? undefined : GitHubReference.cases.User.make({ login })
}

type ReferencePart = string | { readonly label: string; readonly reference: GitHubReference }

export const referenceParts = (text: string): ReadonlyArray<ReferencePart> => {
  const parts: Array<ReferencePart> = []
  let offset = 0

  for (const match of text.matchAll(referencePattern)) {
    const reference = matchedReference(match.groups ?? {})

    if (reference !== undefined) {
      parts.push(text.slice(offset, match.index), { label: match[0], reference })

      offset = match.index + match[0].length
    }
  }

  return offset === 0 ? [text] : [...parts, text.slice(offset)].filter((part) => part !== '')
}

export const needsRemote = (reference: GitHubReference) =>
  reference._tag !== 'User' && reference.repository === undefined

const repositoryOf = (
  repository: string | undefined,
  remote: GitHubRemote | null,
): GitHubRemote | undefined => {
  if (repository === undefined) {
    return remote ?? undefined
  }

  const [owner, name] = repository.split('/')

  return owner !== undefined && name !== undefined && isSegment(owner) && isSegment(name)
    ? { owner, name }
    : undefined
}

export const referenceLink = (
  reference: GitHubReference,
  remote: GitHubRemote | null,
): { readonly url: string; readonly target?: GitHubTarget } | undefined => {
  if (reference._tag === 'User') {
    return { url: `https://github.com/${reference.login}` }
  }

  const repository = repositoryOf(reference.repository, remote)

  if (repository === undefined) {
    return undefined
  }

  const base = `https://github.com/${repository.owner}/${repository.name}`

  return reference._tag === 'Item'
    ? {
        url: `${base}/issues/${reference.number}`,
        target: { _tag: 'Item', ...repository, number: reference.number },
      }
    : {
        url: `${base}/commit/${reference.sha}`,
        target: { _tag: 'Commit', ...repository, sha: reference.sha },
      }
}

const subjectLabels = {
  IssueComment: ' (comment)',
  ReviewComment: ' (comment)',
  Review: ' (review)',
  Commit: ' (commit)',
}

const targetLabel = (target: GitHubTarget) => {
  if (target._tag === 'Commit') {
    return `${target.name}@${target.sha.slice(0, 7)}`
  }

  const { name, number, subject } = target

  return `${name}#${number}${subject === undefined ? '' : subjectLabels[subject._tag]}`
}

const isReference = (text: string) => {
  const [part, ...rest] = referenceParts(text)

  return rest.length === 0 && typeof part === 'object' && part.reference._tag !== 'User'
}

export const chipLabel = (url: string, text: string) => {
  const target = gitHubUrlTarget(url)

  if (target === undefined) {
    return undefined
  }

  if (text === url || `https://${text}` === url) {
    return targetLabel(target)
  }

  return isReference(text) ? text : undefined
}

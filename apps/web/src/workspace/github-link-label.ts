import type { GitHubRemote, GitHubTarget } from '@harness/contracts/github-links'

import { gitHubUrlTarget, needsRemote, referenceParts } from './github-links.ts'
import type { GitHubReference } from './github-links.ts'

type LinkFace = {
  readonly label: string | undefined
  readonly chip: boolean
  readonly verified: boolean
}

const subjectLabels = {
  IssueComment: ' (comment)',
  ReviewComment: ' (comment)',
  Review: ' (review)',
  Commit: ' (commit)',
}

const targetSuffix = (target: GitHubTarget) => {
  if (target._tag === 'Commit') {
    return `@${target.sha.slice(0, 7)}`
  }

  const { number, subject } = target

  return `#${number}${subject === undefined ? '' : subjectLabels[subject._tag]}`
}

const sameName = (left: string, right: string) => left.toLowerCase() === right.toLowerCase()

const names = (reference: GitHubReference, target: GitHubTarget) => {
  if (reference._tag === 'User') {
    return false
  }

  const { repository } = reference

  if (repository !== undefined && !sameName(repository, `${target.owner}/${target.name}`)) {
    return false
  }

  return reference._tag === 'Item'
    ? target._tag === 'Item' && reference.number === target.number
    : target._tag === 'Commit' &&
        (target.sha.startsWith(reference.sha) || reference.sha.startsWith(target.sha))
}

const writtenReference = (text: string) => {
  const [part, ...rest] = referenceParts(text.trim())

  return rest.length === 0 && typeof part === 'object' ? part.reference : undefined
}

const isBare = (url: string, text: string) => text === url || `https://${text}` === url

const plainFace: LinkFace = { label: undefined, chip: false, verified: true }

const localFace = (
  target: GitHubTarget,
  written: string,
  remote: GitHubRemote | null | undefined,
): LinkFace => {
  if (remote === undefined) {
    return { label: written, chip: true, verified: false }
  }

  const { owner, name } = target
  const local = remote !== null && sameName(remote.owner, owner) && sameName(remote.name, name)

  return {
    label: local ? written : `${owner}/${name}${targetSuffix(target)}`,
    chip: true,
    verified: true,
  }
}

export const namesLocalRepository = (url: string, text: string) => {
  const reference = writtenReference(text)

  return (
    gitHubUrlTarget(url) !== undefined &&
    (isBare(url, text) || (reference !== undefined && needsRemote(reference)))
  )
}

export const searchedLinkLabel = (url: string, text: string) =>
  namesLocalRepository(url, text) ? linkFace(url, text, null).label : undefined

export const linkFace = (
  url: string,
  text: string,
  remote: GitHubRemote | null | undefined,
): LinkFace => {
  const target = gitHubUrlTarget(url)

  if (isBare(url, text)) {
    return target === undefined
      ? { ...plainFace, label: text }
      : localFace(target, `${target.name}${targetSuffix(target)}`, remote)
  }

  const reference = writtenReference(text)

  if (target === undefined || reference === undefined) {
    return plainFace
  }

  if (!names(reference, target)) {
    return { ...plainFace, verified: false }
  }

  return needsRemote(reference)
    ? localFace(target, text, remote)
    : { label: text, chip: true, verified: true }
}

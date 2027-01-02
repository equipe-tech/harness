import { Effect } from 'effect'

import { readGitRemotes, repositoryKey } from './checkout-refs.ts'
import type { GitRemotes } from './checkout-refs.ts'
import { readGit } from './git-read.ts'

const markPattern = /^remote\.(.+)\.gh-resolved\s+(\S+)$/u

const markedRepository = (remotes: GitRemotes, resolved: string) => {
  const [mark, ...others] = resolved.split('\n').flatMap((line) => {
    const [, remote, value] = markPattern.exec(line.trim()) ?? []

    return remote !== undefined && value !== undefined && remotes.has(remote)
      ? [{ remote, value: value.toLowerCase() }]
      : []
  })

  if (mark === undefined || others.length > 0) {
    return undefined
  }

  return mark.value === 'base'
    ? remotes.get(mark.remote)
    : [...remotes.values()].find(
        (repository) => repository !== null && repositoryKey(repository) === mark.value,
      )
}

const preferredRepository = (remotes: GitRemotes) => {
  const names = [...remotes.keys()].toSorted((left, right) => left.localeCompare(right))
  const name = ['upstream', 'origin', ...names].find((candidate) => remotes.has(candidate))

  return name === undefined ? undefined : remotes.get(name)
}

export const primaryRepository = (folder: string) =>
  Effect.all([
    readGitRemotes(folder),
    readGit(folder, ['config', '--get-regexp', String.raw`^remote\..*\.gh-resolved$`]),
  ]).pipe(
    Effect.map(
      ([remotes, { stdout }]) =>
        markedRepository(remotes, stdout) ?? preferredRepository(remotes) ?? null,
    ),
    Effect.orElseSucceed(() => null),
  )

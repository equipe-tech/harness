import { isAbsolute } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { Checkout, CreateThread } from '@harness/contracts/workspace-rpc'
import { Effect, FileSystem, Redacted, Result } from 'effect'
import { Url } from 'effect/http'

import { git } from './git-checkout.ts'
import type { NewWorktree } from './remote-base.ts'

const denied = () => new WorkspaceError({ reason: 'Unauthorized' })

export const isRemoteWorktree = (
  checkout: Checkout | undefined,
): checkout is NewWorktree & { readonly fromRemote: true } =>
  checkout?._tag === 'NewWorktree' && checkout.fromRemote === true

const web = /^https?:\/\/(?:[^@/\s\\]+@)?[\w.-]+(?::\d+)?(\/[\w./~-]+)$/iu

const ssh =
  /^(?:(?:ssh:\/\/(?:git@)?|git:\/\/)[\w.-]+(?::\d+)?\/|(?:git@)?[\w.-]+:)[\w.~-][\w./~-]*$/u

const networkIdentity = (address: string) => {
  if (ssh.test(address)) {
    return address
  }

  const path = web.exec(address)?.[1]
  const parsed = Url.fromString(address)

  if (!path || Result.isFailure(parsed) || parsed.success.pathname !== path) {
    return undefined
  }

  const url = parsed.success

  url.username = ''
  url.password = ''

  return url.href
}

const resolveAddress = Effect.fnUntraced(function* (project: string, address: string) {
  if (!address || /[\p{Cc}\p{Cf}\uFFFD?#]/u.test(address)) {
    return yield* denied()
  }

  const file = address.startsWith('file:///')

  if (!file && /^[^/]*:/u.test(address)) {
    const repository = networkIdentity(address)

    if (!repository) {
      return yield* denied()
    }

    return { repository, url: Redacted.make(address) }
  }

  const local = yield* Effect.try({
    try: () => (file ? Bun.fileURLToPath(address) : address),
    catch: denied,
  })

  const path = yield* FileSystem.FileSystem.use((fs) =>
    fs.realPath(isAbsolute(local) ? local : project + '/' + local),
  ).pipe(Effect.provide(BunFileSystem.layer), Effect.mapError(denied))

  return { repository: Bun.pathToFileURL(path).href, url: Redacted.make(path) }
})

export const peerRepository = Effect.fnUntraced(function* (
  project: string,
  checkout: Checkout,
  expected?: string,
) {
  if (!isRemoteWorktree(checkout) || !checkout.source) {
    return yield* denied()
  }

  const { remote, branch } = checkout.source

  if (checkout.base !== remote + '/' + branch) {
    return yield* denied()
  }

  const address = yield* git(project, ['remote', 'get-url', '--', remote]).pipe(
    Effect.mapError(denied),
  )

  const source = yield* resolveAddress(project, address)

  if (expected !== undefined && expected !== source.repository) {
    return yield* denied()
  }

  return { ...source, remote, branch }
})

export const verifyPeerRepository = (
  create: CreateThread | undefined,
  grant: void | boolean | { readonly repository: string },
) =>
  typeof grant === 'object' && create
    ? peerRepository(create.project, create.checkout, grant.repository)
    : Effect.void

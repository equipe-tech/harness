import { join } from 'node:path'

import { Effect, FileSystem } from 'effect'

import { escapeXml } from './prompt-listing.ts'

type Checkout = { readonly root: string; readonly prefix: string; readonly path: string }

const promptAliases = Effect.fnUntraced(function* (
  { root, prefix, path }: Checkout,
  cwd: string,
  home: string,
) {
  if (`${home}/`.startsWith(`${root}/`)) {
    return []
  }

  const fs = yield* FileSystem.FileSystem
  const suffix = prefix === '' ? '' : `/${prefix}`
  const logical = cwd.endsWith(suffix) ? cwd.slice(0, cwd.length - suffix.length) : ''

  const isRoot =
    logical !== '' && (yield* fs.realPath(logical).pipe(Effect.orElseSucceed(() => ''))) === root

  const aliases: ReadonlyArray<readonly [string, string]> = [
    [root, path],
    isRoot ? [logical, path] : [cwd, join(path, prefix)],
  ]

  return aliases
})

export const isolatedPrompt = Effect.fnUntraced(function* (
  { systemPrompt, cwd }: { readonly systemPrompt: string; readonly cwd: string },
  checkout: Checkout,
  home: string,
) {
  const { root, path } = checkout

  const rewritten = (yield* promptAliases(checkout, cwd, home)).reduce(
    (text, [from, to]) =>
      text.replaceAll(`${from}/`, `${to}/`).replaceAll(`${escapeXml(from)}/`, `${escapeXml(to)}/`),
    systemPrompt,
  )

  return `${rewritten}\n\n# Isolated worktree\n\nYou work in your own Git worktree at ${path}. It started as a branchless snapshot of ${root}, with its uncommitted and untracked files. Do not edit files in ${root}. Ignored files, such as installed dependencies and .env, are absent. You do not need to commit. Harness saves your result.`
})

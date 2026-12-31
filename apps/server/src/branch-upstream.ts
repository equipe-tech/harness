import { Effect } from 'effect'

import { git } from './git-checkout.ts'

export type UpstreamSetting = {
  readonly key: string
  readonly written: string
  readonly previous: ReadonlyArray<string>
}

const configValues = (project: string, key: string) =>
  git(project, ['config', '--local', '-z', '--get-all', key]).pipe(
    Effect.map((output) => output.split('\0').slice(0, -1)),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  )

export const upstreamSettings = (project: string, branch: string, remote: string) =>
  Effect.forEach(
    [
      [`branch.${branch}.remote`, remote],
      [`branch.${branch}.merge`, `refs/heads/${branch}`],
    ] as const,
    ([key, written]) =>
      Effect.map(configValues(project, key), (previous): UpstreamSetting => ({
        key,
        written,
        previous,
      })),
  )

export const writeUpstream = (project: string, settings: ReadonlyArray<UpstreamSetting>) =>
  Effect.forEach(
    settings,
    ({ key, written }) => git(project, ['config', '--replace-all', key, written]),
    { discard: true },
  )

const restoreSetting = (project: string, { key, written, previous }: UpstreamSetting) =>
  Effect.gen(function* () {
    const current = yield* configValues(project, key)

    if (current.length !== 1 || current[0] !== written) {
      return
    }

    yield* git(project, ['config', '--fixed-value', '--unset-all', key, written])

    yield* Effect.forEach(previous, (value) => git(project, ['config', '--add', key, value]), {
      discard: true,
    })
  }).pipe(Effect.ignore)

export const restoreUpstream = (project: string, settings: ReadonlyArray<UpstreamSetting>) =>
  Effect.forEach(settings, (setting) => restoreSetting(project, setting), { discard: true })

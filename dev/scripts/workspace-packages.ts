import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { Glob } from 'bun'
import { Effect, Schema } from 'effect'

const Entries = Schema.Record(Schema.String, Schema.String)

const PlainPaths = Entries.pipe(Schema.catchDecoding(() => Effect.succeedSome({})))

const PackageManifest = Schema.Struct({
  name: Schema.String,
  exports: Schema.optionalKey(PlainPaths),
  imports: Schema.optionalKey(PlainPaths),
  dependencies: Schema.optionalKey(Entries),
  devDependencies: Schema.optionalKey(Entries),
})

const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(PackageManifest))

export type WorkspacePackage = {
  readonly directory: string
  readonly manifest: typeof PackageManifest.Type
}

export const readWorkspacePackages = (root: string): ReadonlyArray<WorkspacePackage> =>
  [...new Glob('{apps,packages}/*/package.json').scanSync({ cwd: root })].sort().map((path) => ({
    directory: dirname(path),
    manifest: decodeManifest(readFileSync(join(root, path), 'utf8')),
  }))

const pattern = (entries: Record<string, string> | undefined, key: string) => {
  for (const [from, to] of Object.entries(entries ?? {})) {
    const [prefix, suffix] = from.split('*')

    if (
      suffix === undefined ? from === key : key.startsWith(prefix ?? '') && key.endsWith(suffix)
    ) {
      return to.replace('*', key.slice((prefix ?? '').length, key.length - (suffix ?? '').length))
    }
  }

  return undefined
}

export const workspaceResolver =
  (packages: ReadonlyArray<WorkspacePackage>) => (path: string, specifier: string) => {
    if (specifier.startsWith('.')) {
      return join(dirname(path), specifier)
    }

    if (specifier.startsWith('#')) {
      const home = packages.find(({ directory }) => path.startsWith(`${directory}/`))
      const target = pattern(home?.manifest.imports, specifier)

      return home === undefined || target === undefined ? undefined : join(home.directory, target)
    }

    const home = packages.find(
      ({ manifest }) => specifier === manifest.name || specifier.startsWith(`${manifest.name}/`),
    )

    const target = pattern(
      home?.manifest.exports,
      `.${specifier.slice(home?.manifest.name.length)}`,
    )

    return home === undefined || target === undefined ? undefined : join(home.directory, target)
  }

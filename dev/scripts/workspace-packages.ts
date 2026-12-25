import { dirname, join } from 'node:path'

import { Schema } from 'effect'

import { readSourceFiles } from './source-files.ts'

const Versions = Schema.optionalKey(Schema.Record(Schema.String, Schema.String))

const PackageManifest = Schema.Struct({
  name: Schema.String,
  exports: Versions,
  imports: Versions,
  dependencies: Versions,
  devDependencies: Versions,
})

const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(PackageManifest))

export type WorkspacePackage = {
  readonly directory: string
  readonly manifest: typeof PackageManifest.Type
}

export const readWorkspacePackages = async (
  root: string,
): Promise<ReadonlyArray<WorkspacePackage>> =>
  (await readSourceFiles(root, ['{apps,packages}/*/package.json'])).map(({ path, text }) => ({
    directory: dirname(path),
    manifest: decodeManifest(text),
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

    const home = packages.find(({ manifest }) => specifier.startsWith(`${manifest.name}/`))

    const target = pattern(
      home?.manifest.exports,
      `.${specifier.slice(home?.manifest.name.length)}`,
    )

    return home === undefined || target === undefined ? undefined : join(home.directory, target)
  }

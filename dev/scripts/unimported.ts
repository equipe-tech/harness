import { dirname, join, resolve } from 'node:path'

import { Schema } from 'effect'

import { isTestFile, readSourceFiles } from './source-files.ts'
import type { SourceFile } from './source-files.ts'

const Versions = Schema.optionalKey(Schema.Record(Schema.String, Schema.String))

const PackageManifest = Schema.Struct({
  name: Schema.String,
  exports: Versions,
  imports: Versions,
  dependencies: Versions,
  devDependencies: Versions,
})

const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(PackageManifest))

type WorkspacePackage = {
  readonly directory: string
  readonly manifest: typeof PackageManifest.Type
}

export type Workspace = {
  readonly files: ReadonlyArray<SourceFile>
  readonly packages: ReadonlyArray<WorkspacePackage>
}

type Unimported = {
  readonly rule: 'Export' | 'TestOnlyExport' | 'Entrypoint' | 'Dependency'
  readonly path: string
  readonly name: string
}

const remedies: Record<Unimported['rule'], string> = {
  Export: 'no other file imports this export. Remove the export keyword or the declaration.',
  TestOnlyExport:
    'only tests use this export. Delete it and test through the entry that production calls.',
  Entrypoint: 'no other package imports this entrypoint. Remove it from exports.',
  Dependency:
    'no production source imports this dependency. Move it to devDependencies or remove it.',
}

const word = (name: string) =>
  new RegExp(String.raw`(?<![\w$])${name.replaceAll('$', String.raw`\$`)}(?![\w$])`, 'gu')

type Import = {
  readonly specifier: string
  readonly names: ReadonlyArray<string>
  readonly all: boolean
}

type Importer = Import & { readonly file: SourceFile }

type Parsed = { readonly file: SourceFile; readonly imports: ReadonlyArray<Import> }

const listed = (clause: string) =>
  clause
    .slice(clause.indexOf('{') + 1, clause.lastIndexOf('}'))
    .split(',')
    .map((entry) =>
      entry
        .trim()
        .replace(/^type\s+/u, '')
        .split(/\s+as\s+/u),
    )
    .flatMap(([local = '', exported = local]) => (local === '' ? [] : [{ local, exported }]))

const imports = (text: string): ReadonlyArray<Import> => [
  ...[
    ...text.matchAll(
      /^(?:import|export)\s+(?:type\s+)?((?:[\w$]+|\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})(?:\s*,\s*(?:\*\s+as\s+[\w$]+|\{[^}]*\}))?)\s+from\s+'([^']+)'/gmu,
    ),
  ].map(([, clause = '', specifier = '']) => ({
    specifier,
    names: clause.includes('{') ? listed(clause).map(({ local }) => local) : [],
    all: clause.includes('*'),
  })),
  ...[...text.matchAll(/^import\s+'([^']+)'/gmu)].map(([, specifier = '']) => ({
    specifier,
    names: [],
    all: false,
  })),
  ...[...text.matchAll(/\bimport(?:\.meta\.resolve)?\(\s*'([^']+)'/gu)].map(
    ([, specifier = '']) => ({ specifier, names: [], all: true }),
  ),
]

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

const resolver =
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

const declaration = String.raw`^(?:export )?(?:declare )?(?:async )?(?:const|let|function\*?|class|type|interface|enum) `

const exportClause = /^export (?:type )?\{([^}]*)\}( from '[^']+')?/gmu

const exportedNames = (text: string) =>
  new Map<string, string | undefined>([
    ...[...text.matchAll(new RegExp(`${declaration}([A-Za-z_$][\\w$]*)`, 'gmu'))].flatMap(
      ([statement, name = '']) => (statement.startsWith('export ') ? [[name, name] as const] : []),
    ),
    ...[...text.matchAll(exportClause)].flatMap(([clause, , forwarded]) =>
      listed(clause).map(
        ({ local, exported }) => [exported, forwarded === undefined ? local : undefined] as const,
      ),
    ),
  ])

const internalUses = (text: string, name: string) => {
  const body = text.replaceAll(exportClause, '')
  const escaped = name.replaceAll('$', String.raw`\$`)

  return (
    (body.match(word(name)) ?? []).length -
    (body.match(new RegExp(`${declaration}${escaped}(?![\\w$])`, 'gmu')) ?? []).length
  )
}

const importers = (parsed: ReadonlyArray<Parsed>, packages: ReadonlyArray<WorkspacePackage>) => {
  const resolve = resolver(packages)
  const byTarget = new Map<string, Array<Importer>>()

  for (const { file, imports: found } of parsed) {
    for (const entry of found) {
      const target = resolve(file.path, entry.specifier)

      if (target !== undefined && target !== file.path) {
        byTarget.set(target, [...(byTarget.get(target) ?? []), { ...entry, file }])
      }
    }
  }

  return byTarget
}

const exportFindings = (
  file: SourceFile,
  users: ReadonlyArray<Importer>,
): ReadonlyArray<Unimported> =>
  [...exportedNames(file.text)].flatMap(([name, local]): ReadonlyArray<Unimported> => {
    const used = users.filter((user) => user.all || user.names.includes(name))
    const finding = (rule: Unimported['rule']) => [{ rule, path: file.path, name }]

    if (used.length === 0) {
      return finding('Export')
    }

    return !isTestFile(file.path) &&
      (local === undefined || internalUses(file.text, local) <= 0) &&
      used.every((user) => isTestFile(user.file.path))
      ? finding('TestOnlyExport')
      : []
  })

const entrypointFindings = (
  { directory, manifest }: WorkspacePackage,
  byTarget: ReturnType<typeof importers>,
): ReadonlyArray<Unimported> =>
  Object.entries(manifest.exports ?? {}).flatMap(([name, target]) =>
    (byTarget.get(join(directory, target)) ?? []).some(
      ({ file, specifier }) =>
        !file.path.startsWith(`${directory}/`) && specifier === `${manifest.name}${name.slice(1)}`,
    )
      ? []
      : [{ rule: 'Entrypoint', path: `${directory}/package.json`, name }],
  )

const unreferenced = (parsed: ReadonlyArray<Parsed>, dependencies: Record<string, string> = {}) =>
  Object.keys(dependencies).filter(
    (name) =>
      !parsed.some(({ imports: found }) =>
        found.some(({ specifier }) => specifier === name || specifier.startsWith(`${name}/`)),
      ),
  )

const dependencyFindings = (
  { directory, manifest }: WorkspacePackage,
  parsed: ReadonlyArray<Parsed>,
): ReadonlyArray<Unimported> => {
  const own = parsed.filter(({ file }) => file.path.startsWith(`${directory}/`))

  const production = own.filter(
    ({ file }) => !isTestFile(file.path) && !file.path.startsWith(`${directory}/scripts/`),
  )

  return [
    ...unreferenced(production, manifest.dependencies),
    ...unreferenced(own, manifest.devDependencies),
  ].map((name) => ({ rule: 'Dependency', path: `${directory}/package.json`, name }))
}

export const unimported = (workspace: Workspace): ReadonlyArray<Unimported> => {
  const parsed = workspace.files.map((file) => ({ file, imports: imports(file.text) }))
  const byTarget = importers(parsed, workspace.packages)

  return [
    ...workspace.files.flatMap((file) => exportFindings(file, byTarget.get(file.path) ?? [])),
    ...workspace.packages.flatMap((entry) => [
      ...entrypointFindings(entry, byTarget),
      ...dependencyFindings(entry, parsed),
    ]),
  ]
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '../..')

  const files = await readSourceFiles(root, [
    '{apps,packages}/*/{src,test,scripts}/**/*.ts',
    '{dev,scripts}/**/*.ts',
  ])

  const manifests = await readSourceFiles(root, ['{apps,packages}/*/package.json'])

  const packages = manifests.map(({ path, text }) => ({
    directory: dirname(path),
    manifest: decodeManifest(text),
  }))

  const findings = unimported({ files, packages })

  for (const { rule, path, name } of findings) {
    console.log(`${path}: ${name}: ${remedies[rule]}`)
  }

  process.exit(findings.length === 0 ? 0 : 1)
}

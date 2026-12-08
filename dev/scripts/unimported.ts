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

const specifiers = (text: string) =>
  [...text.matchAll(/(?:\bfrom |\bimport\(|^import )'([^']+)'/gmu)].flatMap(([, specifier]) =>
    specifier === undefined ? [] : [specifier],
  )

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

const exportedNames = (text: string) => {
  const declared = [
    ...text.matchAll(
      /^export (?:declare )?(?:async )?(?:const|let|function\*?|class|type|interface|enum) ([A-Za-z_$][\w$]*)/gmu,
    ),
  ].flatMap(([, name]) => (name === undefined ? [] : [name]))

  const listed = [...text.matchAll(/^export (?:type )?\{([^}]*)\}(?! from)/gmu)].flatMap(
    ([, names]) =>
      (names ?? '')
        .split(',')
        .map(
          (name) =>
            name
              .trim()
              .replace(/^type /u, '')
              .split(' as ')
              .at(-1) ?? '',
        )
        .filter((name) => name !== ''),
  )

  return new Map(
    [...new Set([...declared, ...listed])].map((name) => [
      name,
      declared.filter((other) => other === name).length,
    ]),
  )
}

const importsAll = (text: string, specifier: string) =>
  text.includes(`* as `) && new RegExp(`\\* as [\\w$]+ from '${specifier}'`, 'u').test(text)

const importers = ({ files, packages }: Workspace) => {
  const resolve = resolver(packages)
  const byTarget = new Map<string, Array<{ readonly file: SourceFile; readonly all: boolean }>>()

  for (const file of files) {
    for (const specifier of new Set(specifiers(file.text))) {
      const target = resolve(file.path, specifier)

      if (target !== undefined && target !== file.path) {
        byTarget.set(target, [
          ...(byTarget.get(target) ?? []),
          { file, all: importsAll(file.text, specifier) },
        ])
      }
    }
  }

  return byTarget
}

const exportFindings = (
  file: SourceFile,
  users: ReadonlyArray<{ readonly file: SourceFile; readonly all: boolean }>,
): ReadonlyArray<Unimported> =>
  [...exportedNames(file.text)].flatMap(([name, declarations]): ReadonlyArray<Unimported> => {
    const used = users.filter((user) => user.all || word(name).test(user.file.text))
    const finding = (rule: Unimported['rule']) => [{ rule, path: file.path, name }]

    if (used.length === 0) {
      return finding('Export')
    }

    const ownUses = (file.text.match(word(name)) ?? []).length - declarations

    return !isTestFile(file.path) &&
      ownUses <= 0 &&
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
      ({ file }) => !file.path.startsWith(`${directory}/`),
    )
      ? []
      : [{ rule: 'Entrypoint', path: `${directory}/package.json`, name }],
  )

const unreferenced = (
  files: ReadonlyArray<SourceFile>,
  dependencies: Record<string, string> = {},
) =>
  Object.keys(dependencies).filter(
    (name) => !files.some(({ text }) => new RegExp(`'${name}['/]`, 'u').test(text)),
  )

const dependencyFindings = (
  { directory, manifest }: WorkspacePackage,
  files: ReadonlyArray<SourceFile>,
): ReadonlyArray<Unimported> => {
  const own = files.filter(({ path }) => path.startsWith(`${directory}/`))

  const production = own.filter(
    ({ path }) => !isTestFile(path) && !path.startsWith(`${directory}/scripts/`),
  )

  return [
    ...unreferenced(production, manifest.dependencies),
    ...unreferenced(own, manifest.devDependencies),
  ].map((name) => ({ rule: 'Dependency', path: `${directory}/package.json`, name }))
}

export const unimported = (workspace: Workspace): ReadonlyArray<Unimported> => {
  const byTarget = importers(workspace)

  return [
    ...workspace.files.flatMap((file) => exportFindings(file, byTarget.get(file.path) ?? [])),
    ...workspace.packages.flatMap((entry) => [
      ...entrypointFindings(entry, byTarget),
      ...dependencyFindings(entry, workspace.files),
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

import { Glob } from 'bun'

export type SourceFile = { readonly path: string; readonly text: string }

export const isTestFile = (path: string) =>
  /\.(?:test|fixture|test-utils)\.tsx?$|\/(?:test|fixtures)\//u.test(path)

export const readSourceFiles = async (root: string, patterns: ReadonlyArray<string>) => {
  const paths = new Set<string>()

  for (const pattern of patterns) {
    for await (const path of new Glob(pattern).scan({ cwd: root })) {
      if (!/(?:^|\/)(?:node_modules|dist)\//u.test(path)) {
        paths.add(path)
      }
    }
  }

  return Promise.all(
    [...paths]
      .sort()
      .map(async (path) => ({ path, text: await Bun.file(`${root}/${path}`).text() })),
  )
}

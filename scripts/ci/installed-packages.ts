import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'

import { Glob } from 'bun'

const links = ['node_modules', 'apps/*/node_modules', 'packages/*/node_modules'].flatMap(
  (directory) => [new Glob(`${directory}/*`), new Glob(`${directory}/@*/*`)],
)

const targetOf = (root: string, path: string) =>
  existsSync(join(root, path)) ? relative(realpathSync(root), realpathSync(join(root, path))) : ''

export const installedPackages = (root: string): ReadonlyArray<string> => {
  const store = join(root, 'node_modules/.bun')

  const resolved = links
    .flatMap((glob) => [...glob.scanSync({ cwd: root, onlyFiles: false })])
    .toSorted()
    .map((path) => `${path} ${targetOf(root, path)}`)

  return [...(existsSync(store) ? readdirSync(store).toSorted() : []), ...resolved]
}

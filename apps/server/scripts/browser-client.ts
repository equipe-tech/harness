import { join } from 'node:path'

import { webAsset } from '../src/web-asset.ts'
import { buildBrowserClient, compressedSuffix, web } from '../src/web-assets.ts'

const smallestStaged = 64 * 1024

export const writeBrowserClient = async (client: string) => {
  await buildBrowserClient({ outdir: client })

  for (const path of [
    'index.html',
    'locked.html',
    'pair.html',
    'src/styles.css',
    'src/sidebar-drag.css',
    'src/sidebar-selection.css',
    'src/bulk-threads.css',
    'src/inbox.css',
    'src/lifecycle-views.css',
    'src/lifecycle-actions.css',
    'src/completion-policy.css',
    'src/math.css',
    'src/pull-request.css',
    'src/mermaid.css',
    'src/message-file.css',
    'src/tokens.css',
    'assets/geist.woff2',
    'assets/geist-mono.woff2',
    'assets/OFL-Geist.txt',
    'assets/grain.svg',
    'assets/favicon.svg',
  ]) {
    await Bun.write(join(client, path), Bun.file(new URL(path, web)))
  }

  for (const path of new Bun.Glob('**/*').scanSync({ cwd: client })) {
    const file = Bun.file(join(client, path))

    const asset = webAsset(await file.bytes(), file.type)

    if (asset.compressible && file.size >= smallestStaged) {
      await Bun.write(join(client, `${path}${compressedSuffix}`), asset.gzip())
    }
  }
}

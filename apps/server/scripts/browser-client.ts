import { join } from 'node:path'

import { buildBrowserClient, web } from '../src/web-assets.ts'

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
}

import { join } from 'node:path'

import { compressible } from '../src/web-asset.ts'
import { buildBrowserClient, compressedSuffix, staticAssets, web } from '../src/web-assets.ts'

const smallestStaged = 64 * 1024

export const stageCompressedCopies = async (client: string) => {
  for (const path of new Bun.Glob('**/*').scanSync({ cwd: client })) {
    const file = Bun.file(join(client, path))

    if (file.size >= smallestStaged && compressible(file.type, file.size)) {
      await Bun.write(join(client, `${path}${compressedSuffix}`), Bun.gzipSync(await file.bytes()))
    }
  }
}

export const writeBrowserClient = async (client: string) => {
  await buildBrowserClient({ outdir: client })

  for (const path of [
    'index.html',
    'locked.html',
    'pair.html',
    'visual-page.html',
    'assets/OFL-Geist.txt',
    'assets/MIT-Symbols-Nerd-Font.txt',
    'assets/ISC-Lucide.txt',
    ...staticAssets,
  ]) {
    await Bun.write(join(client, path), Bun.file(new URL(path, web)))
  }

  await stageCompressedCopies(client)
}

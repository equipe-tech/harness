import { databaseTaps } from './database-taps.ts'
import { loopTaps } from './loop-taps.ts'

export const targets = { ...databaseTaps, ...loopTaps }

export const fingerprint = (source: string | Uint8Array) =>
  new Bun.CryptoHasher('sha256').update(source).digest('hex')

export const instrument = (path: keyof typeof targets, source: string) => {
  const { hash } = targets[path]

  if (fingerprint(source) !== hash || /auto.generated/iu.test(source.slice(0, 300))) {
    throw new Error(`Unreviewed source: ${path}`)
  }

  return applyTaps(path, source)
}

export const applyTaps = (path: keyof typeof targets, source: string) => {
  const { edits } = targets[path]
  let body = source

  for (const [anchor, replacement] of edits) {
    if (body.split(anchor).length !== 2) {
      throw new Error(`Expected one anchor in ${path}: ${anchor}`)
    }

    body = body.replace(anchor, () => replacement)
  }

  const prefix = path.startsWith('apps/') ? '../../../packages/agent-loop/src/' : './'
  const worker = path.includes('/database-worker')
  const probe = worker ? 'worker-probe' : 'host-probe'

  return `import { ${worker ? 'wp' : 'hp'} } from '${prefix}write-runtime/${probe}.ts'\n${body}`
}

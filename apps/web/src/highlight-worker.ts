import type { HighlightInput } from './workspace/code-colors.ts'
import { codeRuns } from './workspace/code-tokenizer.ts'

globalThis.addEventListener('message', ({ data, ports: [reply] }: MessageEvent<HighlightInput>) => {
  try {
    reply?.postMessage(data.sources.map((source) => codeRuns(data.language, source)))
  } catch {
    reply?.postMessage(null)
  }
})

globalThis.postMessage('loaded')

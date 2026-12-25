import type { HighlightInput } from './code-colors.ts'
import { codeRuns } from './code-tokenizer.ts'

type Job = { readonly input: HighlightInput; readonly reply: () => void }

export const tokenizingWorker = (accept: (job: Job) => void = ({ reply }) => reply()) =>
  Object.assign(new EventTarget(), {
    postMessage: (input: HighlightInput, [port]: [MessagePort]) =>
      accept({
        input,
        reply: () =>
          port.postMessage(input.sources.map((source) => codeRuns(input.language, source))),
      }),
    terminate: () => undefined,
  })

export const silentWorker = (posted: () => void = () => undefined) =>
  Object.assign(new EventTarget(), { postMessage: posted, terminate: () => undefined })

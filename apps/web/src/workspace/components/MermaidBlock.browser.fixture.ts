import { Effect, Layer } from 'effect'
import { BrowserHost } from 'effect/ui/html'

import { MermaidBlock } from './MermaidBlock.ts'

const props = { block: 'message:0', code: document.body.textContent }

document.addEventListener('securitypolicyviolation', (event) => {
  document.body.dataset['violation'] = event.violatedDirective
})

document.body.replaceChildren()

BrowserHost.mount(MermaidBlock, props, document.body).pipe(Layer.launch, Effect.runFork)

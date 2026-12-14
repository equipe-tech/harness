import { Effect, Layer } from 'effect'
import { BrowserHost } from 'effect/ui/html'

import { CodeBlock } from './CodeBlock.ts'

const props = { language: 'js', code: `"${'x'.repeat(100)}"` }

BrowserHost.mount(CodeBlock, props, document.body).pipe(Layer.launch, Effect.runFork)

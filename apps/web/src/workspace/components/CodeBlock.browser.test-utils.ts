import { beforeAll } from 'bun:test'

let fixture: string
let css: string

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [Bun.fileURLToPath(import.meta.resolve('./CodeBlock.browser.fixture.ts'))],
    target: 'browser',
    format: 'iife',
  })

  const [bundle] = build.outputs

  if (!bundle) {
    throw new Error('Missing code block fixture bundle')
  }

  const tokens = await Bun.file(new URL('../../tokens.css', import.meta.url)).text()

  const styles = await Bun.file(new URL('../../styles.css', import.meta.url)).text()

  css = encodeURIComponent(tokens + styles)

  fixture = await bundle.text()
})

export const mountCodeBlock = async (page: Bun.WebView, width: number) => {
  await page.navigate(
    `data:text/html,<!doctype html><style>${css}</style><body class="markdown" style="width:${width}px">`,
  )

  await page.evaluate(`(() => { ${fixture} })()`)
}

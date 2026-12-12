export const conversationFixture = async (): Promise<string> => {
  const build = await Bun.build({
    entrypoints: [Bun.fileURLToPath(import.meta.resolve('./Conversation.window.fixture.ts'))],
    target: 'browser',
    format: 'iife',
  })

  const [bundle] = build.outputs

  if (!bundle) {
    throw new Error('Missing conversation fixture bundle')
  }

  const css = await Promise.all(
    ['tokens', 'styles'].map((name) =>
      Bun.file(new URL(`../../${name}.css`, import.meta.url)).text(),
    ),
  )

  return `(() => {
    const style = document.createElement('style')
    style.textContent = ${JSON.stringify(css.join('\n'))} + 'main.sheet { height: 100dvh; }'
    document.head.append(style);
    ${await bundle.text()}
  })()`
}

export const waitFor = (page: Bun.WebView, condition: string) =>
  page.evaluate(`new Promise((resolve) => {
    const deadline = performance.now() + 3000
    const check = () => {
      if (${condition}) resolve(true)
      else if (performance.now() >= deadline) resolve(false)
      else requestAnimationFrame(check)
    }
    check()
  })`)

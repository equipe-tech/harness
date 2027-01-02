import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const source = resolve(import.meta.dirname, '../../apps/web/src')

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'executable-path': { type: 'string' },
    timeout: { type: 'string', default: '40000' },
    workers: { type: 'string', default: '1' },
  },
})

const content = (type: string, body: string) =>
  new Response(body, {
    headers: { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-cache' },
  })

const inSource = (path: string) => {
  const file = resolve(source, path)

  if (!file.startsWith(`${source}/`)) {
    throw new Error(`${path} is outside ${source}`)
  }

  return file
}

const bundle = async (entry: string, format: 'esm' | 'iife') => {
  const build = await Bun.build({ entrypoints: [inSource(entry)], target: 'browser', format })

  const output = build.outputs.find(({ kind }) => kind === 'entry-point')

  if (output === undefined) {
    throw new Error(`Missing bundle for ${entry}`)
  }

  return await output.text()
}

const bundles = new Map<string, Promise<string>>()

const bundled = (entry: string, format: 'esm' | 'iife') => {
  const key = `${format} ${entry}`
  const code = bundles.get(key) ?? bundle(entry, format)

  bundles.set(key, code)

  return code
}

const fixtures = new Set(new Bun.Glob('**/*.fixture.ts').scanSync(source))

const bundledFixture = async (entry: string) =>
  fixtures.has(entry)
    ? content('text/javascript', await bundled(entry, 'iife'))
    : new Response('Unknown fixture', { status: 404 })

const stylesheets = async (names: string) => {
  const files = names.split(',').filter((name) => name !== '')

  return (await Promise.all(files.map((name) => Bun.file(inSource(`${name}.css`)).text()))).join(
    '\n',
  )
}

const fixture = (parameters: URLSearchParams) => {
  const read = (name: string) => parameters.get(name) ?? ''
  const query = new URLSearchParams({ names: read('stylesheets'), extra: read('extraCss') })

  const styles =
    read('stylesheets') === '' && read('extraCss') === ''
      ? ''
      : `<link rel="stylesheet" href="/styles?${query.toString().replaceAll('&', '&amp;')}">`

  return `<!doctype html><head><meta charset="utf-8">${read('head')}${styles}</head>${
    parameters.get('body') ?? '<body>'
  }<script defer src="/bundle/${read('entry')}"></script></body>`
}

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  idleTimeout: 60,
  routes: {
    '/': content('text/html', '<div id="app"></div>'),
    '/blank': (request) => {
      const parameters = new URL(request.url).searchParams

      return content(
        'text/html',
        `<!doctype html>${parameters.get('head') ?? ''}${parameters.get('body') ?? '<body>'}`,
      )
    },
    '/appearance': content(
      'text/html',
      '<link rel="stylesheet" href="/styles?names=tokens"><link rel="stylesheet" href="/styles?names=styles"><div id="app"></div>',
    ),
    '/locked': content('text/html', 'Locked'),
    '/main.js': async () => content('text/javascript', await bundled('main.ts', 'esm')),
    '/access.js': async () =>
      content('text/javascript', await bundled('new-chat-storage.fixture.ts', 'esm')),
    '/fixture': (request) => content('text/html', fixture(new URL(request.url).searchParams)),
    '/styles': async (request) => {
      const parameters = new URL(request.url).searchParams

      return content(
        'text/css',
        `${await stylesheets(parameters.get('names') ?? '')}\n${parameters.get('extra') ?? ''}`,
      )
    },
    '/bundle/*': (request) =>
      bundledFixture(new URL(request.url).pathname.slice('/bundle/'.length)),
  },
})

const files =
  positionals.length > 0
    ? positionals.map((path) => resolve(path))
    : [...new Bun.Glob('**/*.bloodwright.ts').scanSync(source)]
        .toSorted()
        .map((path) => join(source, path))

const executable = values['executable-path']

const startRunner = () =>
  Bun.spawn(
    [
      'node',
      '--no-deprecation',
      Bun.fileURLToPath(new URL('../../apps/web/scripts/bloodwright-run.ts', import.meta.url)),
      ...files,
    ],
    {
      env: {
        ...process.env,
        BLOODWRIGHT_ORIGIN: server.url.origin,
        BLOODWRIGHT_TIMEOUT: values.timeout,
        BLOODWRIGHT_WORKERS: values.workers,
        ...(executable !== undefined && { BLOODWRIGHT_EXECUTABLE: executable }),
      },
      stdio: ['ignore', 'inherit', 'inherit'],
    },
  )

try {
  const child = startRunner()
  const interrupt = () => child.kill('SIGINT')
  const terminate = () => child.kill('SIGTERM')

  process.on('SIGINT', interrupt)

  process.on('SIGTERM', terminate)

  try {
    process.exitCode = await child.exited
  } finally {
    process.off('SIGINT', interrupt)

    process.off('SIGTERM', terminate)
  }
} finally {
  await server.stop(true)
}

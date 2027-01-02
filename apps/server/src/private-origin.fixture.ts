import { connect, createServer } from 'node:net'
import type { Socket } from 'node:net'
import { delimiter, join } from 'node:path'

import { Effect, FileSystem } from 'effect'

import { git } from './git-checkout.ts'
import { commit } from './worktree-placement.fixture.ts'

const loopback = '127.0.0.1'
const basic = (token: string) => `Basic ${btoa(`x-access-token:${token}`)}`

const gh = `#!/bin/sh
dir=$(dirname "$0")
token=\${GH_TOKEN:-$(cat "$dir/login" 2>/dev/null)}
[ -n "$token" ] || exit 1
case "$1 $2" in
  'auth token') echo "$token" ;;
  'auth git-credential')
    [ "$3" = get ] || exit 0
    echo asked >> "$dir/asked"
    printf 'username=x-access-token\\npassword=%s\\n' "$token" ;;
  'api --method') echo '{"login":"node"}' ;;
  'repo clone')
    . "$dir/network"
    exec git clone --quiet -c http.proxy="$proxy" -c http.sslCAInfo="$dir/certificate" "$3" "$4" ;;
  *) exit 1 ;;
esac
`

const inherited = /^(?:GIT|SSH|GH|GITHUB|GCM|XDG|CURL|SSL)_|_proxy$/iu

const isolated = (directory: string) => ({
  ...Object.fromEntries(
    Object.keys(process.env)
      .filter((name) => inherited.test(name))
      .map((name) => [name, undefined]),
  ),
  HOME: directory,
  PATH: [join(directory, 'bin'), '/usr/bin', '/bin'].join(delimiter),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
})

const assign = (values: Readonly<Record<string, string | undefined>>) => {
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) {
      Reflect.deleteProperty(process.env, name)
    } else {
      process.env[name] = value
    }
  }
}

export const environment = (values: Readonly<Record<string, string | undefined>>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const saved = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]))

      assign(values)

      return saved
    }),
    (saved) => Effect.sync(() => assign(saved)),
  )

const selfSigned = (key: string, certificate: string) =>
  Effect.promise(() =>
    Bun.$`/usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=github.com -addext subjectAltName=DNS:github.com,DNS:www.github.com -keyout ${key} -out ${certificate}`.quiet(),
  )

const tunnelTo = (port: number, hosts: Array<string>) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly port: number; readonly close: () => void }>((resume) => {
      const open = new Set<Socket>()

      const keep = (socket: Socket) => {
        open.add(socket)

        socket.on('close', () => open.delete(socket))

        socket.on('error', () => socket.destroy())
      }

      const proxy = createServer((client) => {
        keep(client)

        client.once('data', (request) => {
          hosts.push(/^CONNECT (\S+)/u.exec(request.toString())?.[1] ?? 'plain')

          const tunnel = connect(port, loopback, () => {
            client.write('HTTP/1.1 200 Connection established\r\n\r\n')

            client.pipe(tunnel)

            tunnel.pipe(client)
          })

          keep(tunnel)
        })
      })

      proxy.listen(0, loopback, () => {
        const address = proxy.address()

        resume(
          Effect.succeed({
            port: typeof address === 'object' && address ? address.port : 0,
            close: () => {
              proxy.close()

              for (const socket of open) {
                socket.destroy()
              }
            },
          }),
        )
      })
    }),
    ({ close }) => Effect.sync(close),
  )

type Origin = { token: string | undefined; answer?: (path: string) => Response }

export const privateOrigin = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
  const bin = join(home, 'bin')
  const upstream = join(home, 'upstream')
  const certificate = join(bin, 'certificate')
  const key = join(home, 'key')
  const login = join(bin, 'login')
  const asked = join(bin, 'asked')
  const url = 'https://github.com/team/atlas.git'
  const requests = new Array<string>()
  const hosts = new Array<string>()
  const origin: Origin = { token: 'node-token' }

  yield* fs.makeDirectory(bin)

  yield* environment(isolated(home))

  yield* selfSigned(key, certificate)

  const server = yield* Effect.acquireRelease(
    Effect.promise(async () =>
      Bun.serve({
        hostname: loopback,
        port: 0,
        tls: { key: await Bun.file(key).text(), cert: await Bun.file(certificate).text() },
        fetch: async (request) => {
          const path = new URL(request.url).pathname.replace('/team/atlas.git/', '')
          const { token, answer } = origin

          const allowed =
            token === undefined || request.headers.get('authorization') === basic(token)

          if (path === 'info/refs') {
            requests.push(allowed ? 'authorized' : 'refused')
          }

          if (!allowed) {
            return new Response('', {
              status: 401,
              headers: { 'www-authenticate': 'Basic realm="GitHub"' },
            })
          }

          const file = Bun.file(join(upstream, '.git', path))

          return (
            answer?.(path) ??
            ((await file.exists()) ? new Response(file) : new Response('', { status: 404 }))
          )
        },
      }),
    ),
    (running) => Effect.promise(() => running.stop(true)),
  )

  const proxy = yield* tunnelTo(server.port ?? 0, hosts)

  yield* fs.writeFileString(join(bin, 'network'), `proxy=http://${loopback}:${proxy.port}\n`)

  yield* fs.writeFileString(join(bin, 'gh'), gh, { mode: 0o700 })

  yield* git(home, ['init', '--quiet', '--initial-branch=next', upstream])

  const advance = Effect.gen(function* () {
    yield* git(upstream, [...commit, '--quiet', '--allow-empty', '-m', 'Advance'])

    yield* git(upstream, ['update-server-info'])

    return yield* git(upstream, ['rev-parse', 'HEAD'])
  })

  const first = yield* advance

  const attach = Effect.fnUntraced(function* (project: string) {
    yield* git(project, ['config', 'http.proxy', `http://${loopback}:${proxy.port}`])

    yield* git(project, ['config', 'http.sslCAInfo', certificate])

    yield* git(project, ['config', 'remote.origin.url', url])
  })

  return {
    home,
    command: join(bin, 'gh'),
    url,
    first,
    advance,
    attach,
    upstream,
    origin,
    requests,
    hosts,
    close: Effect.sync(proxy.close),
    signIn: (token: string) => fs.writeFileString(login, token, { mode: 0o600 }),
    helperCalls: fs.readFileString(asked).pipe(
      Effect.map((calls) => calls.trim().split('\n').length),
      Effect.orElseSucceed(() => 0),
    ),
  }
})

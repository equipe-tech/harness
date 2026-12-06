import { ThreadId } from '@harness/contracts/ids'
import { Effect, Layer, Option, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { BrowserHost } from 'effect/ui/html'

import { accessToken, bindAccess, lockAccess } from './Access.ts'
import { App, RememberThread } from './App.ts'
import { ThreadWatch, WorkspaceWatch } from './workspace/services/WorkspaceClient.ts'

const rememberThread = RememberThread.toLayer(({ id }) =>
  Effect.sync(() => {
    const url = new URL(location.href)

    url.searchParams.set('thread', id)

    history.replaceState(null, '', url)
  }),
)

const container = document.getElementById('app')
const access = document.querySelector<HTMLFormElement>('form#access-form')

if (access) {
  bindAccess(access)
}

if (container) {
  const token = accessToken()

  const http = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(HttpClient.HttpClient, (client) =>
      (token === undefined
        ? client
        : HttpClient.mapRequest(client, HttpClientRequest.bearerToken(token))
      ).pipe(
        HttpClient.tap((response) =>
          response.status === 401 ? Effect.sync(lockAccess) : Effect.void,
        ),
      ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer))

  const query = new URLSearchParams(location.search)
  const selected = Option.getOrNull(Schema.decodeUnknownOption(ThreadId)(query.get('thread')))

  BrowserHost.mount(App, { selected }, container).pipe(
    Layer.provide([http, rememberThread, ThreadWatch.layer, WorkspaceWatch.layer]),
    Layer.launch,
    Effect.runFork,
  )
}

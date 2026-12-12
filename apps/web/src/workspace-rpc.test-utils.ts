import { WorkspaceAccess } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import type { HttpClientError } from 'effect/http'
import { HttpClient, HttpClientResponse, HttpServerRequest, HttpServerResponse } from 'effect/http'
import type { Rpc, RpcGroup } from 'effect/rpc'
import { RpcSerialization, RpcServer } from 'effect/rpc'

export const workspaceHttp = <R extends Rpc.Any>(group: RpcGroup.RpcGroup<R>) =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.map(RpcServer.toHttpEffect(group), (serve) =>
      HttpClient.makeWith<
        HttpClientError.HttpClientError,
        never,
        HttpClientError.HttpClientError,
        never
      >(
        Effect.flatMap((request) =>
          serve.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromClientRequest(request),
            ),
            Effect.map((response) =>
              HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response)),
            ),
            Effect.scoped,
          ),
        ),
        Effect.succeed,
      ),
    ),
  ).pipe(
    Layer.provide([Layer.succeed(WorkspaceAccess, (next) => next), RpcSerialization.layerJson]),
  )

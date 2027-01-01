import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import type { ThreadId } from '@harness/contracts/ids'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, FileSystem, Layer, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  stubModel,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { startPublishedNode } from './environment-node.fixture.ts'
import { GitHubConnection } from './github-connection.ts'
import { GitHubRepositories } from './github-repositories.ts'
import { localProjectFolders } from './project-folders.ts'
import { remoteOrigin } from './remote-project.fixture.ts'
import { ThreadCreation } from './thread-creation.ts'
import { ThreadExecution } from './thread-execution.ts'
import { requestServer } from './thread-requests.fixture.ts'
import { localWorkspace } from './workspace.ts'

const gh = `#!/bin/sh
set -eu
dir=$(dirname "$0")
case "$1" in
  auth) echo node-token ;;
  api)
    [ "$GH_TOKEN" = node-token ]
    case "$4" in
      user) echo '{"login":"node"}' ;;
      repos/team/atlas) echo '{"name":"atlas","owner":{"login":"team"},"private":true,"language":null,"pushed_at":null}' ;;
      *) exit 1 ;;
    esac ;;
  repo)
    [ "$GH_TOKEN" = node-token ] && [ "$3" = https://github.com/team/atlas.git ] || exit 1
    GIT_ALLOW_PROTOCOL=file git clone -q --no-local "$dir/upstream" "$4"
    git -C "$4" config core.sshCommand "$dir/upload"
    git -C "$4" remote set-url origin git@github.com:team/atlas.git
    if [ -e "$dir/mirror" ]; then
      git -C "$4" config url.https://mirror.invalid/.insteadOf git@github.com:
    fi ;;
  *) exit 1 ;;
esac
`

export const publishProject = Effect.fnUntraced(function* (loseReply: boolean) {
  const fs = yield* FileSystem.FileSystem

  const home = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ directory: '/tmp', prefix: 'projects-' }),
  )

  const database = join(home, 'threads.sqlite')
  const command = join(home, 'gh')
  const origin = yield* remoteOrigin(home)
  const dispatched = yield* Deferred.make<ThreadId>()
  const finish = yield* Deferred.make<void>()

  const provider = scriptedProvider([
    () =>
      Stream.concat(
        Stream.drain(Stream.fromEffect(Deferred.await(finish))),
        Stream.make(assistantText('Node reply'), responseEnded()),
      ),
  ])

  yield* fs.writeFileString(command, gh, { mode: 0o700 })

  const server = yield* requestServer(database, home, provider, () => join(home, 'worktrees'))
  const catalog = Layer.succeed(ThreadCatalog, server.catalog)

  const folders = localProjectFolders([stubModel], undefined, home).pipe(
    Layer.provide([catalog, BunServices.layer]),
  )

  const services = {
    workspace: localWorkspace(database, server.authority, catalog),
    folders,
    execution: Layer.succeed(ThreadExecution, server.execution),
    creation: Layer.succeed(ThreadCreation, {
      ...server.creation,
      create: (request) =>
        server.creation
          .create(request)
          .pipe(
            Effect.tap((id) =>
              loseReply && !Deferred.isDoneUnsafe(dispatched)
                ? Deferred.succeed(dispatched, id).pipe(Effect.andThen(Effect.never))
                : Effect.void,
            ),
          ),
    }),
    github: GitHubConnection.readOnly({ _tag: 'SignedIn', login: 'node', ready: true }),
    repositories: GitHubRepositories.make(command, home).pipe(
      Layer.provide([catalog, folders, BunServices.layer]),
    ),
  }

  const { id } = yield* startPublishedNode(
    database,
    crypto.getRandomValues(new Uint8Array(32)),
    services,
  )

  return { ...origin, server, database, home, id, dispatched, finish, provider }
})

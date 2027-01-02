import { Effect } from 'effect'
import { HttpClient } from 'effect/http'
import { BrowserHost, Html } from 'effect/ui/html'

import { AppMessage, AppModel } from '../../app-state.ts'
import { AppNoDeps } from '../../App.ts'
import { apiMember, releaseRoom, roomStory, roomWorkspace } from '../../room-posts.fixture.ts'
import { roomMembers } from '../room-members.ts'
import { roomKey } from '../room-panel.ts'
import { roomComposer } from './RoomComposer.ts'

const story = roomStory()
const key = roomKey(releaseRoom)

const Fixture = Html.component({
  name: 'RoomComposerFixture',
  model: AppModel,
  message: AppMessage,
}).make({
  init: () => story.model,
  update: ($, message) =>
    AppNoDeps.update($.model, message, { selected: apiMember.id }, story.results).model,
  view: (h, state) =>
    h.main.children(
      roomComposer(h, {
        state,
        key,
        target: releaseRoom,
        workspace: roomWorkspace,
        members: roomMembers(roomWorkspace.threads, releaseRoom, state.archives),
        queries: story.queries,
        reconnecting: false,
      }),
      h.output.children(state.rooms.drafts[key]?.outgoing?.request.text),
    ),
})

BrowserHost.mountEffect(Fixture, {}, document.body).pipe(
  Effect.andThen(Effect.never),
  Effect.scoped,
  Effect.provideService(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die('Unexpected request')),
  ),
  Effect.runFork,
)

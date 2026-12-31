import { ThreadId } from '@harness/contracts/ids'
import { RoomId, RoomPost } from '@harness/contracts/room'
import { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Function, Schema, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import type { RoomPart, RoomView } from '../../app-room-view.ts'
import type { H } from '../../app-sheet.ts'
import { roomPause } from '../room-budget.ts'
import { openRoomQuestion, RoomQuestion } from '../room-panel.ts'
import { roomReconnecting } from './RoomMembers.ts'
import { roomThreadTitle } from './RoomPostRow.ts'
import { roomQuestionOwner } from './RoomQuestions.ts'

const Members = Schema.Array(
  Schema.Struct({
    id: ThreadId,
    title: Schema.String,
    sequence: Schema.NullOr(Schema.Natural),
  }),
)

const Props = Schema.Struct({
  room: Schema.NullOr(RoomId),
  members: Members,
  threads: Schema.declare(Schema.is(Schema.Array(ThreadSummary)), {
    toEquivalence: () => Object.is,
  }),
  form: Schema.NullOr(RoomQuestion),
  local: Schema.NullOr(Schema.Boolean),
  off: Schema.Boolean,
  paused: Schema.NullOr(Schema.Boolean),
  total: Schema.NullOr(Schema.Natural),
  posts: Schema.declare(Schema.is(Schema.Array(RoomPost)), { toEquivalence: () => Object.is }),
})

type Props = typeof Props.Type

const Batch = Schema.Struct({ count: Schema.Natural, title: Schema.String })

const Model = Schema.Struct({
  revision: Schema.Natural,
  speech: Schema.String,
  batch: Batch,
  turningOff: Schema.NullOr(RoomId),
})

const Message = UiSchema.TaggedEnum({
  ChangedRoom: {
    speech: Schema.String,
    added: Schema.NullOr(Batch),
    closed: Schema.NullOr(RoomId),
  },
  CollectedPosts: {},
})

const silent = { count: 0, title: '' }

const questions = ({ members }: Props, previous: Props) => {
  const before = new Map(previous.members.map(({ id, sequence }) => [id, sequence]))

  const started = members.flatMap(({ id, title, sequence }) =>
    sequence !== null && sequence !== before.get(id) ? [title + ' has a question.'] : [],
  )

  const { form } = previous
  const member = form && members.find(({ id }) => id === form.thread)

  if (member && member.sequence !== form.sequence) {
    started.push('The question from ' + member.title + ' is closed.')
  }

  return started.join(' ')
}

const newPosts = ({ room, total, posts, threads }: Props, previous: Props) => {
  if (room !== previous.room) {
    return null
  }

  if (previous.total === null || total === null || total <= previous.total) {
    return silent
  }

  const authors = posts
    .slice(previous.total - total)
    .flatMap(({ author }) => (author._tag === 'Thread' ? [author.thread] : []))

  return {
    count: authors.length,
    title: authors[0] ? roomThreadTitle(threads, authors[0]) : '',
  }
}

const roomSpeech = (props: Props, previous: Props) => {
  if (props.off || previous.off) {
    return ''
  }

  const speech = questions(props, previous)
  const { room, paused } = props

  if (
    room !== previous.room ||
    paused === null ||
    previous.paused === null ||
    paused === previous.paused
  ) {
    return speech
  }

  return [speech, paused ? 'The room is paused.' : 'The room continues.'].filter(Boolean).join(' ')
}

const announce = (speech: string) => ({ speech, revision: (revision: number) => revision + 1 })

const closingRoom = ({ local, room }: Props, held: RoomId | null) => {
  if (local === null) {
    return held
  }

  return local ? room : null
}

const RoomAnnouncements = Html.component({
  name: 'RoomAnnouncements',
  props: Props,
  model: Model,
  message: Message,
}).make({
  init: ({ props }) => ({
    revision: 0,
    speech: '',
    batch: silent,
    turningOff: closingRoom(props, null),
  }),
  onPropsChange: (props, previous) =>
    Message.ChangedRoom({
      speech: roomSpeech(props, previous),
      added: newPosts(props, previous),
      closed: props.off ? previous.room : null,
    }),
  update: {
    ChangedRoom: ($, { added, closed, speech }) => {
      const { batch, turningOff } = $.model
      const closing = closingRoom($.props, turningOff)

      if ($.props.off) {
        return $.evolve({
          batch: silent,
          turningOff: null,
          ...(closed && closed !== closing && announce('The room was turned off.')),
        })
      }

      if (added === null) {
        return $.evolve({ turningOff: closing, batch: silent, ...announce(speech) })
      }

      return $.evolve({
        turningOff: closing,
        ...(speech && announce(speech)),
        ...(added.count && { batch: { count: batch.count + added.count, title: added.title } }),
      })
    },
    CollectedPosts: ($) => {
      const { count, title } = $.model.batch
      const speech = count === 1 ? 'New post from ' + title : count + ' new posts'

      return count === 0 ? $.model : $.evolve({ batch: silent, ...announce(speech) })
    },
  },
  subscriptions: ({ model }) => [
    model.batch.count > 0 &&
      Subscription.make(
        'room-speech',
        Stream.fromEffect(Effect.as(Effect.sleep('3 seconds'), Message.CollectedPosts())),
      ),
  ],
  view: (h, { revision, speech }) =>
    h.span
      .class('visually-hidden')
      .attr('role', 'status')
      .children(speech && h.span.key(String(revision)).children(speech)),
})

const memberStates = Function.memoize((members: RoomView['members']) =>
  members.map(({ id, title, status, alert }) => ({
    id,
    title,
    sequence: status === 'Waiting' && alert?.kind === 'Waiting' ? alert.sequence : null,
  })),
)

const openForm = ({ members, state, queries }: RoomView) => {
  const { question, answering } = state.rooms

  if (typeof question === 'string' || answering || !AsyncResult.isSuccess(queries.memberQuestion)) {
    return null
  }

  const member = members.find(({ id }) => id === question.thread)

  return member &&
    openRoomQuestion(state, member) &&
    roomQuestionOwner(state, member, question, queries.thread) === 'Panel'
    ? question
    : null
}

const localTurnOff = ({ key, state }: RoomView, room: RoomId | null) => {
  const change = state.rooms.changes[key]

  return change?.action._tag === 'TurnOff' && change.action.room === room
    ? change.error === null
    : null
}

const empty = { room: null, total: null, posts: [] }

const announcedPause = ({ state, queries, workspace }: RoomView) => {
  const { sidebarNow } = state

  if (
    sidebarNow === null ||
    workspace.preview ||
    roomReconnecting(queries) ||
    !AsyncResult.isSuccess(queries.room)
  ) {
    return null
  }

  const pause = roomPause(queries.room.value, sidebarNow)

  return pause ? pause.paused !== null : null
}

export const roomAnnouncements = (h: H, view: RoomView): RoomPart => {
  const { key, queries, members } = view
  const room = AsyncResult.isSuccess(queries.room) ? queries.room.value : undefined
  const page = room?._tag === 'Opened' ? room : empty

  return RoomAnnouncements(h, {
    key,
    props: {
      members: memberStates(members),
      threads: view.workspace.threads,
      form: openForm(view),
      local: localTurnOff(view, page.room),
      off: room?._tag === 'Off',
      paused: announcedPause(view),
      room: page.room,
      total: page.total,
      posts: page.posts,
    },
  })
}

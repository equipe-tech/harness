import type { RoomPost } from '@harness/contracts/room'
import { Function, HashMap, Option } from 'effect'

type Index = {
  readonly keys: ReadonlyArray<string>
  readonly positions: HashMap.HashMap<string, number>
}

const empty: Index = { keys: [], positions: HashMap.empty() }

const retained = Function.memoize((_first: RoomPost) => ({ current: empty }))

const reusable = (previous: Index, posts: ReadonlyArray<RoomPost>) => {
  const end = previous.keys.length - 1

  return end >= 0 && posts[end]?.id === previous.keys[end] ? previous : empty
}

export const roomPostIndex = Function.memoize((posts: ReadonlyArray<RoomPost>) => {
  const first = posts[0]
  const prefix = first && retained(first)
  const previous = prefix?.current ?? empty
  const base = reusable(previous, posts)
  const keys = base.keys.slice()

  const positions = HashMap.mutate(base.positions, (map) => {
    for (const post of posts.slice(keys.length)) {
      if (!first || post.sequence !== first.sequence + keys.length) {
        break
      }

      HashMap.set(map, post.id, keys.length)

      keys.push(post.id)
    }
  })

  const count = keys.length

  if (prefix && count > previous.keys.length) {
    prefix.current = { keys, positions }
  }

  const tail: ReadonlyArray<string> = posts.slice(count).map(({ id }) => id)

  const get = (key: string) => {
    const index = tail.indexOf(key)

    return index < 0 ? Option.getOrUndefined(HashMap.get(positions, key)) : count + index
  }

  return { keys: tail.length ? [...keys, ...tail] : keys, get, prefix: count }
})

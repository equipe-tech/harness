import { diffTimeline } from '@harness/contracts/timeline-patch'
import type {
  ThreadDetail,
  ThreadFrame,
  TimelineEntry,
  WorkStep,
} from '@harness/contracts/workspace-rpc'
import { Equal } from 'effect'

const maxBytes = 32 * 1024 * 1024
const itemOverheadBytes = 256

type Timeline = ThreadDetail['timeline']

type Profiles = NonNullable<ThreadDetail['workerProfiles']>

type Watch = { sequence: number }

type Header = Extract<ThreadFrame, { _tag: 'Patch' }>['thread']

type Base = {
  readonly thread: Header
  readonly timeline: Timeline
  readonly profiles: Profiles
  readonly bytes: number
}

export const itemWeight = (item: TimelineEntry | WorkStep) =>
  itemOverheadBytes +
  2 * (('text' in item ? item.text.length : 0) + ('target' in item ? item.target.length : 0))

export const timelineWeight = (timeline: Timeline) => {
  let bytes = 0

  for (const entry of timeline) {
    bytes += itemWeight(entry)

    if (entry._tag === 'Work') {
      for (const step of entry.steps) {
        bytes += itemWeight(step)
      }
    }
  }

  return bytes
}

export const makeTimelineBases = (limit = maxBytes) => {
  const bases = new Map<Watch, Base>()
  let retained = 0

  const release = (watch: Watch) => {
    retained -= bases.get(watch)?.bytes ?? 0

    bases.delete(watch)
  }

  const retain = (watch: Watch, thread: Header, timeline: Timeline, profiles: Profiles) => {
    release(watch)

    const bytes = timelineWeight(timeline) + profiles.length * itemOverheadBytes

    if (bytes > limit) {
      return
    }

    bases.set(watch, { thread, timeline, profiles, bytes })

    retained += bytes

    for (const oldest of bases.keys()) {
      if (retained <= limit) {
        break
      }

      release(oldest)
    }
  }

  const open = () => {
    const watch: Watch = { sequence: 0 }

    const frame = (detail: ThreadDetail): ThreadFrame => {
      if (detail.sequence < watch.sequence) {
        release(watch)

        return { _tag: 'Detail', thread: detail }
      }

      const { timeline, workerProfiles = [], ...thread } = detail
      const base = bases.get(watch)
      const from = watch.sequence

      watch.sequence = detail.sequence

      retain(watch, thread, timeline, workerProfiles)

      return base
        ? {
            _tag: 'Patch',
            from,
            thread,
            timeline: diffTimeline(base.timeline, timeline),
            ...(!Equal.equals(base.profiles, workerProfiles) && { workerProfiles }),
          }
        : { _tag: 'Detail', thread: detail }
    }

    const lifecycleFrame = ({
      lifecycle,
      status,
      streaming,
      unseenFailure,
    }: Pick<ThreadDetail, 'lifecycle' | 'status' | 'streaming'> & {
      readonly unseenFailure: boolean | undefined
    }): ThreadFrame | undefined => {
      const base = bases.get(watch)

      if (!base) {
        return undefined
      }

      const { streaming: _streaming, ...thread } = base.thread

      return {
        _tag: 'Patch',
        from: watch.sequence,
        thread: {
          ...thread,
          status,
          ...(lifecycle && { lifecycle }),
          ...(streaming && { streaming }),
          ...(unseenFailure !== undefined && { unseenFailure }),
        },
        timeline: [],
      }
    }

    return { frame, lifecycleFrame, close: () => release(watch) }
  }

  return { open }
}

export type TimelineBases = ReturnType<typeof makeTimelineBases>

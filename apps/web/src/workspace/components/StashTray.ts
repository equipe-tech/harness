import { Effect, Queue, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'
import { HtmlKeyboard } from 'effect/ui/html'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { counted } from '../count-label.ts'
import { attachStashKeys, focusNeighbor } from '../stash-keys.ts'
import { stashSnippet } from '../stashed-draft.ts'
import type { StashedDraft } from '../stashed-draft.ts'
import { activityAge } from '../thread-summary.ts'
import { trayHeading } from './ActivityRow.ts'
import { dateTime } from './MessageTime.ts'
import { PreviewImage } from './PreviewImage.ts'

type StashActions<M> = {
  readonly toggled: M
  readonly closed: M
  readonly picked: (id: string) => M
  readonly deleted: (id: string) => M
}

const shownImages = 3

const StashFocus = Mount.makeStream('StashFocus', {}, (tray: HTMLElement) =>
  Stream.callback<'Left'>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => attachStashKeys(tray, () => Queue.offerUnsafe(queue, 'Left'))),
      (detach) => Effect.sync(detach),
    ),
  ),
)

const KeepRowFocus = Mount.make('KeepRowFocus', {}, (row: HTMLElement) =>
  Effect.addFinalizer(() => Effect.sync(() => focusNeighbor(row))).pipe(Effect.as(Component.noop)),
)

export const stashBadge = <M>(
  h: Html.H<M>,
  { count, stashed }: { readonly count: number; readonly stashed: number },
  actions: StashActions<M>,
) =>
  h.button
    .class('worker-badge stash-badge')
    .attrs({
      type: 'button',
      'aria-label': `Stash: ${counted(count, 'draft')}`,
      'aria-expanded': 'false',
      'aria-keyshortcuts': 'Meta+S Control+S',
    })
    .on('click', actions.toggled)
    .children(
      h.span.class('worker-count').children(
        icon(h, 'bookmark'),
        'Stash',
        h.span
          .key(`count-${stashed}`)
          .class('stash-count')
          .attr('data-stashed', stashed > 0 ? '' : undefined)
          .children(String(count)),
      ),
      icon(h, 'chevronUp'),
    )

const stashRow = <M>(
  h: Html.H<M>,
  draft: StashedDraft,
  now: number | null,
  actions: StashActions<M>,
) => {
  const { id, savedAt, images } = draft
  const snippet = stashSnippet(draft)

  return h.li
    .key(id)
    .onMount(KeepRowFocus({}))
    .on(
      'keydown',
      HtmlKeyboard.shortcuts([
        { key: 'Backspace', mod: true, shift: false, message: actions.deleted(id) },
        { key: 'Escape', message: actions.closed },
      ]),
      { preventDefault: true },
    )
    .children(
      h.div.class('command-row').children(
        h.button
          .class('worker-row stash-row')
          .attrs({ type: 'button', 'aria-label': `Restore stashed draft: ${snippet}` })
          .on('click', actions.picked(id))
          .children(
            h.span.class('thread-title').attr('dir', 'auto').children(snippet),
            images.length > 0 &&
              h.span
                .class('stash-images')
                .attr('aria-hidden', 'true')
                .children(
                  images
                    .slice(0, shownImages)
                    .map(({ key, file }) =>
                      h.img.key(key).attr('alt', '').onMount(PreviewImage({ file })),
                    ),
                ),
            h.time
              .class('worker-age')
              .attrs({
                datetime: new Date(savedAt).toISOString(),
                title: dateTime.format(savedAt),
              })
              .children(now === null ? '' : activityAge(savedAt, now)),
          ),
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
          .attrs({ type: 'button', 'aria-label': `Delete stashed draft: ${snippet}` })
          .on('click', actions.deleted(id))
          .children(icon(h, 'trash')),
      ),
    )
}

export const stashTray = <M>(
  h: Html.H<M>,
  entries: ReadonlyArray<StashedDraft>,
  now: number | null,
  actions: StashActions<M>,
) =>
  h.section
    .key('stash-tray')
    .class('worker-tray stash-tray')
    .attrs({ 'aria-label': 'Stash', tabindex: '-1' })
    .onMount(StashFocus({}).pipe(Mount.map(() => actions.closed)))
    .children(
      trayHeading(h, 'Stash', { label: 'Close stash', action: actions.closed }),
      entries.length === 0
        ? h.p.class('composer-drawer-empty').attr('role', 'status').children('No stashed drafts')
        : h.ul
            .class('stash-list')
            .attr('aria-label', 'Stashed drafts')
            .children(entries.map((draft) => stashRow(h, draft, now, actions))),
    )

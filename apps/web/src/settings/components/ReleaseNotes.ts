import type { DesktopUpdateState } from '@harness/contracts/desktop-update'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { styleVariables } from '#components/StyleVariables'

import { releaseNoteBlocks } from '../../desktop-update-status.ts'
import { outbound } from '../../workspace/components/ExternalLink.ts'

export const UpdateProgress = styleVariables('UpdateProgress')

export const updateProgressVariables = (percent: number) => ({
  variables: { '--update-progress': `${percent}%` },
})

const releaseLink = <M>(h: Html.H<M>, url: string | null) =>
  url !== null &&
  URL.parse(url)?.protocol === 'https:' &&
  h.a
    .class(buttonClass({ variant: 'ghost', size: 'xs' }), 'release-link')
    .attrs({ ...outbound, href: url })
    .children(icon(h, 'globe'), 'View release on GitHub')

export const releaseNotes = <M>(
  h: Html.H<M>,
  { releaseNotes: notes, releaseUrl }: DesktopUpdateState,
) =>
  h.div
    .class('release-notes')
    .children(
      notes === null || notes.trim() === ''
        ? h.p.class('settings-row-detail').children('No release notes for this version.')
        : releaseNoteBlocks(notes).map((block, index) =>
            block.kind === 'List'
              ? h.ul.key(`${index}`).children(block.items.map((item) => h.li(item)))
              : h.p.key(`${index}`).children(block.text),
          ),
      releaseLink(h, releaseUrl),
    )

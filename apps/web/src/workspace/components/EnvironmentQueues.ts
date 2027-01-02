import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import type { AppModel } from '../../app-state.ts'
import { environmentPreview, needsUser } from '../environments.ts'
import type { EnvironmentEntry } from '../environments.ts'
import { headingContent, unsentMessages } from './EnvironmentSections.ts'
import { attentionSections } from './InboxOverview.ts'

const environmentQueue = (h: H, entry: EnvironmentEntry, now: number | null) => {
  const { id, name } = entry
  const { attention } = environmentPreview(entry)

  return h.section
    .key(`environment:${id}`)
    .class('inbox-environment')
    .attrs({ 'aria-label': name, 'data-outdated': entry.stale ? '' : undefined })
    .children(
      h.h2.class('inbox-environment-name').children(headingContent(h, entry)),
      unsentMessages(h, entry),
      attention.length > 0 &&
        attentionSections(
          h,
          `inbox:${id}`,
          { queue: attention, previews: [], now, badges: {} },
          (thread) => AppMessage.ChoseEnvironment({ id, thread }),
        ),
    )
}

export const environmentQueues = (
  h: H,
  { environments, sidebarNow }: Pick<AppModel, 'environments' | 'sidebarNow'>,
) =>
  (environments?.entries ?? [])
    .filter((entry) => entry.id !== environments?.active && needsUser(entry))
    .map((entry) => h.lazy(environmentQueue, entry, sidebarNow))

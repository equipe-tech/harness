import type { ProjectFolder } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

export const folderMeta = <M>(h: Html.H<M>, folder: ProjectFolder) => {
  if (folder.added) {
    return h.span.class('menu-meta').children('added')
  }

  if (!folder.git) {
    return h.span.class('menu-meta').children('no git')
  }

  return h.span.class('menu-meta').children(icon(h, 'branch'), folder.branch ?? 'detached')
}

import { Schema } from 'effect'
import type { Html } from 'effect/ui/html'
import { Menu } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import { ProjectSourcePreparation } from './components/ProjectSourcePreparation.ts'

export const ProjectSource = Schema.Literals([
  'NewProject',
  'CloneRepository',
  'OpenFolder',
  'ImportSession',
])

export type ProjectSource = typeof ProjectSource.Type

const isSource = Schema.is(ProjectSource)

type SourceEntry = {
  readonly value: ProjectSource
  readonly label: string
  readonly icon: IconName
}

const sources: ReadonlyArray<SourceEntry> = [
  { value: 'NewProject', label: 'New project', icon: 'plus' },
  { value: 'CloneRepository', label: 'Clone from GitHub', icon: 'repository' },
  { value: 'OpenFolder', label: 'Open folder', icon: 'folder' },
]

const sidebarSources: ReadonlyArray<SourceEntry> = [
  ...sources,
  { value: 'ImportSession', label: 'Import session', icon: 'importFile' },
]

type SourcesMenu<M> = {
  readonly key: string
  readonly open: boolean
  readonly changedOpen: (open: boolean) => M
  readonly picked: (source: ProjectSource) => M
  readonly anchor?: string
}

export const sourcesMenu = <M>(h: Html.H<M>, options: SourcesMenu<M>) => {
  const offered = options.anchor === undefined ? sidebarSources : sources

  return Menu(h, {
    key: options.key,
    props: {
      open: options.open,
      items: offered.map(({ value, label }) => ({ value, label })),
      side: options.anchor === undefined ? 'bottom' : 'top',
      align: options.anchor === undefined ? 'end' : 'start',
      sideOffset: options.anchor === undefined ? 6 : 8,
      ...(options.anchor !== undefined && { anchor: options.anchor }),
    },
    onEmit: {
      RequestedOpen: () => options.changedOpen(true),
      RequestedClose: () => options.changedOpen(false),
      Picked: ({ value }) => (isSource(value) ? options.picked(value) : undefined),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
    },
    view: (menu) =>
      h.div.class('project-sources').children(
        menu.mounted && ProjectSourcePreparation(h, { key: 'prepare' }),
        options.anchor === undefined &&
          menu
            .trigger({
              element: h.button
                .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
                .attrs({ 'aria-label': 'Add project' }),
            })
            .children(icon(h, 'folderPlus')),
        menu.positioner(h.div.class('menu-positioner')).children(
          menu.popup(h.div.class('menu project-sources-menu')).children(
            offered.map((source) =>
              menu
                .item({
                  element: h.div.key(source.value).class('menu-item'),
                  value: source.value,
                })
                .children(icon(h, source.icon), h.span.class('truncate').children(source.label)),
            ),
          ),
        ),
      ),
  })
}

export const sourceButtons = <M>(h: Html.H<M>, picked: (source: ProjectSource) => M) =>
  sidebarSources.map((source) =>
    h.button
      .key(source.value)
      .class('shortcut')
      .attr('type', 'button')
      .on('click', picked(source.value))
      .children(icon(h, source.icon), h.span.class('shortcut-label').children(source.label)),
  )

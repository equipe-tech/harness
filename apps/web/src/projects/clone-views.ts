import type { GitHubRepository } from '@harness/contracts/github-repositories'
import { Effect, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'
import { makeSelect } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { gitHubMark, icon } from '#components/Icon'
import { styleVariables } from '#components/StyleVariables'

import type { CloneFailure } from './clone-state.ts'
import { progressDetail, pushedLabel, repositoryKey, sentence } from './repository-list.ts'

const OwnerSelect = makeSelect({ value: Schema.String })

const ProgressFill = styleVariables('CloneProgressFill')

const RevealOption = Mount.make(
  'RevealRepositoryOption',
  { args: { option: Schema.String } },
  (list: HTMLElement, _args, changes) =>
    Stream.runForEach(changes, ({ option }) =>
      Effect.sync(() => {
        list.querySelector(`#${option}`)?.scrollIntoView({ block: 'nearest' })
      }),
    ).pipe(Effect.as(Component.noop)),
)

export const allOwners = ''

type Notice<M> = {
  readonly title: string
  readonly text: string
  readonly actions: View.Children<M, never>
}

export const cloneNotice = <M>(h: Html.H<M>, notice: Notice<M>) =>
  h.div
    .class('clone-notice')
    .attr('role', 'status')
    .children(
      icon(h, 'alert'),
      h.div
        .class('clone-notice-content')
        .children(
          h.p.class('clone-notice-title').children(notice.title),
          h.p.class('clone-notice-text').children(notice.text),
          h.div.class('clone-notice-actions').children(...notice.actions),
        ),
    )

export const listMessage = <M>(
  h: Html.H<M>,
  text: string,
  options: { readonly alert?: boolean; readonly delayed?: boolean } = {},
) =>
  h.div
    .class(
      'repository-list repository-message',
      options.delayed === true && 'repository-message-delayed',
      options.alert === true && 'repository-message-alert',
    )
    .attr('role', options.alert === true ? 'alert' : 'status')
    .children(options.alert === true && icon(h, 'alert'), h.span.children(text))

export const connectPanel = <M>(h: Html.H<M>, host: string, connect: M) =>
  h.div.class('clone-connect').children(
    gitHubMark(h),
    h.p.class('clone-notice-title').children('Connect GitHub to see your repositories'),
    h.p.class('clone-notice-text').children(`Harness signs in with the GitHub CLI on ${host}.`),
    h.button
      .class(buttonClass({ variant: 'primary', size: 'xs' }))
      .attr('type', 'button')
      .on('click', connect)
      .children('Connect GitHub'),
  )

type OwnerOptions<M> = {
  readonly open: boolean
  readonly owner: string | null
  readonly owners: ReadonlyArray<string>
  readonly picked: (owner: string) => M
  readonly changedOpen: (open: boolean) => M
}

export const ownerSelect = <M>(h: Html.H<M>, options: OwnerOptions<M>) => {
  const items = [
    { value: allOwners, label: 'All accounts' },
    ...options.owners.map((owner) => ({ value: owner, label: owner })),
  ]

  return OwnerSelect(h, {
    key: 'clone-owner',
    props: {
      open: options.open,
      value: options.owner ?? allOwners,
      items,
      id: 'clone-owner-select',
      side: 'bottom',
      align: 'start',
      sideOffset: 6,
      alignItemWithTrigger: false,
    },
    onEmit: {
      Picked: (event) =>
        typeof event.value === 'string' ? options.picked(event.value) : undefined,
      RequestedOpen: () => options.changedOpen(true),
      RequestedClose: () => options.changedOpen(false),
      Settled: () => undefined,
    },
    view: (parts) =>
      h.div.class('clone-owner').children(
        parts
          .trigger(
            h.button
              .class('clone-field clone-owner-trigger')
              .attrs({ type: 'button', 'aria-label': 'Account' }),
          )
          .children(
            gitHubMark(h),
            parts.value(h.span.class('truncate')),
            h.span.class('selector-chevron').children(icon(h, 'chevronDown')),
          ),
        parts.positioner(h.div.class('menu-positioner')).children(
          parts.popup(h.div.class('menu clone-owner-menu')).children(
            items.map((item) =>
              parts
                .item({
                  element: h.div.key(item.value).class('menu-item'),
                  value: item.value,
                })
                .children(
                  parts.itemText(h.div.class('truncate')).children(item.label),
                  parts
                    .itemIndicator({ element: h.span.class('menu-check'), value: item.value })
                    ?.children(icon(h, 'check')),
                ),
            ),
          ),
        ),
      ),
  })
}

export const repositoryOptionId = (index: number) => `clone-repository-${index}`

const repositoryName = <M>(h: Html.H<M>, repository: Pick<GitHubRepository, 'owner' | 'name'>) =>
  h.span
    .class('repository-name')
    .children(
      h.span.class('repository-owner').children(`${repository.owner}/`),
      h.span.class('repository-repo truncate').children(repository.name),
    )

type RowEvents<M> = {
  readonly selected: (key: string) => M
  readonly opened: M
}

const repositoryRow = <M>(
  h: Html.H<M>,
  repository: GitHubRepository,
  index: number,
  selected: boolean,
  listedAt: number,
  events: RowEvents<M>,
) =>
  h.div
    .key(repositoryKey(repository))
    .class('repository-row')
    .attrs({ role: 'option', 'aria-selected': `${selected}`, id: repositoryOptionId(index) })
    .on('click', events.selected(repositoryKey(repository)))
    .on('dblclick', events.opened)
    .children(
      icon(h, repository.private ? 'lock' : 'repository'),
      repositoryName(h, repository),
      repository.language !== null && h.span.class('repository-meta').children(repository.language),
      h.span
        .class('repository-meta repository-updated')
        .children(pushedLabel(repository.pushedAt, listedAt)),
      h.span
        .class('repository-trailing')
        .children(
          repository.project !== null
            ? h.span.class('repository-meta').children('Added')
            : selected && icon(h, 'check'),
        ),
    )

export const repositoryRows = <M>(
  h: Html.H<M>,
  repositories: ReadonlyArray<GitHubRepository>,
  selected: GitHubRepository | undefined,
  listedAt: number,
  events: RowEvents<M>,
) =>
  h.div
    .class('repository-list')
    .attrs({ role: 'listbox', 'aria-label': 'Repositories', id: 'clone-repository-list' })
    .onMount(
      RevealOption({
        option: repositoryOptionId(selected === undefined ? 0 : repositories.indexOf(selected)),
      }),
    )
    .children(
      repositories.map((repository, index) =>
        repositoryRow(h, repository, index, repository === selected, listedAt, events),
      ),
    )

type CloneJob = {
  readonly owner: string
  readonly name: string
  readonly shown: string
}

type CloneStep = Parameters<typeof progressDetail>[0]

export const cloneSteps = <M>(h: Html.H<M>, job: CloneJob, step: CloneStep | null) =>
  h.div.class('clone-progress').children(
    h.div.class('clone-progress-header').children(icon(h, 'repository'), repositoryName(h, job)),
    h.ol.class('clone-steps').children(
      h.li
        .class('clone-step')
        .attr('data-state', 'active')
        .children(
          h.span.class('clone-step-dot'),
          h.span.class('clone-step-text').children(
            h.span.class('clone-step-title').children('Cloning repository'),
            h.span
              .class('clone-step-detail')
              .attr('role', 'status')
              .children(step === null ? 'Connecting to GitHub…' : progressDetail(step)),
          ),
        ),
      h.li
        .class('clone-step')
        .attr('data-state', 'pending')
        .children(
          h.span.class('clone-step-dot'),
          h.span.class('clone-step-title').children('Add project'),
        ),
    ),
    h.div
      .class('clone-progress-track')
      .attrs({
        role: 'progressbar',
        'aria-label': 'Clone progress',
        'aria-valuemin': '0',
        'aria-valuemax': '100',
        'aria-valuenow': `${step?.percent ?? 0}`,
      })
      .children(
        h.div
          .class('clone-progress-fill')
          .onMount(ProgressFill({ variables: { '--clone-progress': `${step?.percent ?? 0}%` } })),
      ),
  )

const leftovers = (failure: CloneFailure, shown: string) => {
  switch (failure.left) {
    case true:
      return ` Some files may remain in ${shown}.`
    case false:
      return ` Nothing was left in ${shown}.`
    default:
      return ''
  }
}

export const failedStep = <M>(h: Html.H<M>, job: CloneJob, failure: CloneFailure | null) =>
  h.div
    .class('clone-failed')
    .attr('role', 'alert')
    .children(
      icon(h, 'alert'),
      h.div
        .class('clone-step-text')
        .children(
          h.span.class('clone-step-title').children(`Couldn’t clone ${job.owner}/${job.name}`),
          h.span
            .class('clone-step-detail')
            .children(
              failure === null
                ? ''
                : `${sentence(failure.message)}${leftovers(failure, job.shown)}`,
            ),
        ),
    )

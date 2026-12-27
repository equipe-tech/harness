import type { GitHubStatus } from '@harness/contracts/github-connection'
import type { GitHubRepository } from '@harness/contracts/github-repositories'
import { AsyncResult } from 'effect/reactivity'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import {
  CloneMessage,
  cloneJob,
  cloneTarget,
  destinationOf,
  repositorySelection,
  retryJob,
  tooLongPath,
} from '../clone-state.ts'
import type { CloneModel, CloneQueries } from '../clone-state.ts'
import {
  allOwners,
  cloneNotice,
  cloneSteps,
  connectPanel,
  failedStep,
  listMessage,
  ownerSelect,
  repositoryOptionId,
  repositoryRows,
} from '../clone-views.ts'
import { dialogButton, projectDialog } from '../project-dialog.ts'
import { signedInLogin } from '../project-github.ts'
import { searchText } from '../repository-search.ts'

type H = Html.H<CloneMessage>

const title = 'Clone from GitHub'

const description = 'Harness clones the repository on this machine and adds it as a project.'

const searchKey = ({ key, composing }: { readonly key: string; readonly composing: boolean }) => {
  if (composing) {
    return undefined
  }

  switch (key) {
    case 'ArrowDown':
      return CloneMessage.MovedSelection({ step: 1 })
    case 'ArrowUp':
      return CloneMessage.MovedSelection({ step: -1 })
    case 'Enter':
      return CloneMessage.RequestedClone({})
    default:
      return undefined
  }
}

const rowEvents = {
  more: () => CloneMessage.RequestedMore(),
  selected: (key: string) => CloneMessage.SelectedRepository({ key }),
  opened: (key: string) => CloneMessage.RequestedClone({ key }),
}

type Selection = ReturnType<typeof repositorySelection>

const retryMessage = (page: Selection['failedPage']) =>
  page === undefined ? CloneMessage.RequestedRefresh() : CloneMessage.RetriedPage()

const repositoryList = (
  h: H,
  model: CloneModel,
  { shown, active, listedAt, pending, failure, failedPage, searching }: Selection,
) => {
  if (shown.length === 0 && failure) {
    return cloneNotice(h, {
      title: searching ? 'Couldn’t search GitHub' : 'Couldn’t load repositories',
      text: 'GitHub didn’t return your repositories.',
      actions: [dialogButton(h, 'secondary', 'Try again', retryMessage(failedPage))],
    })
  }

  if (shown.length === 0 && pending) {
    return listMessage(h, searching ? 'Searching GitHub…' : 'Loading repositories…')
  }

  if (shown.length === 0) {
    return listMessage(
      h,
      model.search.trim() === ''
        ? 'No repositories on this account.'
        : `No repositories match “${model.search.trim()}”.`,
    )
  }

  return repositoryRows(
    h,
    shown,
    active,
    listedAt,
    rowEvents,
    `${model.owner ?? ''}/${searchText(model.search)}`,
  )
}

const destinationProblem = ({
  tooLong,
  taken,
  unreadable,
}: {
  readonly tooLong: boolean
  readonly taken: boolean
  readonly unreadable: boolean
}) => {
  if (tooLong) {
    return 'This path is longer than 1,024 characters. Choose a shorter folder.'
  }

  if (taken) {
    return 'This folder already exists. Choose another folder or name.'
  }

  return unreadable ? 'Harness can’t use this folder. Choose another folder.' : undefined
}

const destination = (
  h: H,
  model: CloneModel,
  queries: CloneQueries,
  repository: GitHubRepository,
  host: string,
) => {
  if (repository.project !== null) {
    return [h.p.class('clone-path').children(`${repository.project.shown} on ${host}`)]
  }

  const path = destinationOf(model, queries.defaults, repository)
  const tooLong = tooLongPath(path)
  const target = cloneTarget(queries)
  const taken = !target.waiting && AsyncResult.isSuccess(target) && target.value.exists
  const unreadable = !target.waiting && AsyncResult.isFailure(target)
  const problem = destinationProblem({ tooLong, taken, unreadable })

  return [
    h.div.class('clone-destination').children(
      h.span.class('clone-destination-label').attr('id', 'clone-to').children('Clone to'),
      h.label
        .class('path-field clone-path-field')
        .attr('aria-invalid', problem === undefined ? undefined : 'true')
        .children(
          icon(h, 'folder'),
          h.input
            .class('path-input')
            .attrs({
              'aria-labelledby': 'clone-to',
              size: '1',
              spellcheck: 'false',
              autocomplete: 'off',
            })
            .value(path ?? '')
            .on('input', ({ value }) => CloneMessage.EditedPath({ path: value })),
        ),
      h.span
        .class('clone-machine')
        .children(icon(h, 'screen'), h.span.class('truncate').children(host)),
    ),
    problem !== undefined && h.p.class('clone-error').attr('role', 'alert').children(problem),
  ]
}

const readyBody = (
  h: H,
  model: CloneModel,
  queries: CloneQueries,
  selection: Selection,
  host: string,
) => {
  const { active, selected, owners } = selection

  return [
    h.div.class('clone-toolbar').children(
      ownerSelect(h, {
        key: 'clone-owner',
        label: 'Account',
        loading: selection.loadingOwners,
        mark: true,
        open: model.ownerMenu,
        value: model.owner ?? allOwners,
        items: [
          { value: allOwners, label: 'All accounts' },
          ...owners.map((owner) => ({ value: owner, label: owner })),
        ],
        picked: (owner) => CloneMessage.PickedOwner({ owner }),
        changedOpen: (open) => CloneMessage.ChangedOwnerMenu({ open }),
      }),
      h.label.class('clone-field clone-search').children(
        icon(h, 'search'),
        h.input
          .class('clone-search-input')
          .attrs({
            'aria-label': 'Search repositories',
            size: '1',
            placeholder: 'Search GitHub or paste a repository URL',
            spellcheck: 'false',
            autocomplete: 'off',
            'aria-controls': 'clone-repository-list',
            'aria-activedescendant':
              selected === undefined ? undefined : repositoryOptionId(active),
          })
          .value(model.search)
          .on('input', ({ value }) => CloneMessage.EditedSearch({ search: value }))
          .on('keydown', searchKey, { preventDefault: true }),
      ),
    ),
    repositoryList(h, model, selection),
    ...(selected === undefined ? [] : destination(h, model, queries, selected, host)),
  ]
}

const statusBody = (h: H, status: CloneQueries['github'], host: string) => {
  if (!AsyncResult.isSuccess(status) || status.waiting) {
    return AsyncResult.isFailure(status) && !status.waiting
      ? listMessage(h, 'Could not read the GitHub sign-in', { alert: true })
      : listMessage(h, 'Checking sign-in…')
  }

  return gitHubState(h, status.value, host)
}

const gitHubState = (h: H, status: GitHubStatus, host: string) => {
  switch (status._tag) {
    case 'Missing':
      return cloneNotice(h, {
        title: 'Install the GitHub CLI to connect',
        text: `Harness lists and clones repositories with gh on ${host}.`,
        actions: [
          h.a
            .class(buttonClass({ variant: 'secondary', size: 'xs' }))
            .attrs({ href: 'https://cli.github.com', target: '_blank', rel: 'noopener noreferrer' })
            .children('Install guide'),
          dialogButton(h, 'ghost', 'Check again', CloneMessage.RequestedRefresh()),
        ],
      })
    case 'Outdated':
      return cloneNotice(h, {
        title: 'Update the GitHub CLI to connect',
        text: `${host} has gh ${status.version}. Harness needs ${status.minimum} or later. Update it in Settings > Git & GitHub.`,
        actions: [dialogButton(h, 'secondary', 'Check again', CloneMessage.RequestedRefresh())],
      })
    case 'SignedOut':
      return connectPanel(h, host, CloneMessage.ClickedConnect())
    case 'SignedIn':
      return cloneNotice(h, {
        title: 'Reconnect GitHub',
        text: `The gh sign-in for ${status.login} on ${host} stopped working. Reconnect to load your repositories.`,
        actions: [dialogButton(h, 'secondary', 'Reconnect', CloneMessage.ClickedConnect())],
      })
  }
}

const primaryAction = (
  h: H,
  model: CloneModel,
  queries: CloneQueries,
  repository: GitHubRepository | undefined,
) => {
  if (repository?.project !== null && repository !== undefined) {
    return dialogButton(
      h,
      'primary',
      model.checkingOrigin ? 'Checking project…' : 'Open project',
      CloneMessage.RequestedClone({}),
      model.checkingOrigin,
    )
  }

  return dialogButton(
    h,
    'primary',
    'Clone and add project',
    CloneMessage.RequestedClone({}),
    cloneJob(model, queries, repository) === undefined,
  )
}

const recheckFolder = (h: H, queries: CloneQueries) => {
  const target = cloneTarget(queries)

  return (
    !target.waiting &&
    (AsyncResult.isFailure(target) || (AsyncResult.isSuccess(target) && target.value.exists)) &&
    dialogButton(h, 'secondary', 'Recheck folder', CloneMessage.RequestedTargetCheck())
  )
}

const jobDialog = (h: H, model: CloneModel, queries: CloneQueries, host: string) => {
  const job = model.job

  if (job === null) {
    return undefined
  }

  const cloning = model.stage === 'Cloning'

  return projectDialog(h, {
    key: 'clone-repository',
    viewportClass: 'clone-viewport',
    title,
    description,
    closed: cloning ? undefined : CloneMessage.RequestedClose(),
    body: [cloning ? cloneSteps(h, job, model.step) : failedStep(h, job, model.failure)],
    status: cloning ? { text: `${job.shown} on ${host}`, alert: false } : undefined,
    actions: cloning
      ? [dialogButton(h, 'ghost', 'Cancel clone', CloneMessage.CancelledClone())]
      : [
          dialogButton(h, 'ghost', 'Back', CloneMessage.ReturnedToList()),
          recheckFolder(h, queries),
          dialogButton(
            h,
            'primary',
            'Try again',
            CloneMessage.RetriedClone(),
            retryJob(model, queries) === undefined,
          ),
        ],
  })
}

const listingStatus = (login: string | undefined, selection: Selection) => {
  if (login === undefined || selection.shown.length === 0) {
    return undefined
  }

  if (selection.failure) {
    return { text: 'Could not load more results.', alert: true }
  }

  return selection.pending
    ? { text: 'Loading more results…', alert: false }
    : { text: `Signed in to GitHub as ${login}`, alert: false }
}

export const cloneDialog = (h: H, model: CloneModel, queries: CloneQueries) => {
  const host = AsyncResult.isSuccess(queries.defaults)
    ? queries.defaults.value.host
    : 'this machine'

  if (model.stage !== 'Choosing') {
    return jobDialog(h, model, queries, host)
  }

  const status = queries.github

  const login = signedInLogin(status)
  const selection = repositorySelection(model, queries)
  const { failure, hasMore, shown } = selection

  return projectDialog(h, {
    key: 'clone-repository',
    viewportClass: 'clone-viewport',
    title,
    description,
    closed: CloneMessage.RequestedClose(),
    body:
      login === undefined
        ? [statusBody(h, status, host)]
        : readyBody(h, model, queries, selection, host),
    status: listingStatus(login, selection),
    actions: [
      dialogButton(h, 'ghost', 'Cancel', CloneMessage.RequestedClose()),
      hasMore && dialogButton(h, 'ghost', 'Load more', CloneMessage.RequestedMore()),
      failure && shown.length > 0 && dialogButton(h, 'ghost', 'Retry', CloneMessage.RetriedPage()),
      recheckFolder(h, queries),
      primaryAction(h, model, queries, selection.selected),
    ],
  })
}

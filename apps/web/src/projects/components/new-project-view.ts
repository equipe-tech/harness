import { RepositoryVisibility } from '@harness/contracts/project-creation'
import { AsyncResult } from 'effect/reactivity'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'
import { makeToggleGroup, Switch } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { failurePanel, ownerSelect } from '../clone-views.ts'
import {
  NewProjectMessage,
  creationJob,
  locationOf,
  nameProblem,
  ownerOf,
  targetTooLong,
} from '../new-project-state.ts'
import type { NewProjectJob, NewProjectModel, NewProjectQueries } from '../new-project-state.ts'
import { dialogButton, inlineButton, projectDialog } from '../project-dialog.ts'
import { invalidAccount, signedInLogin } from '../project-github.ts'
import { sentence } from '../repository-list.ts'

type H = Html.H<NewProjectMessage>

const title = 'New project'

const VisibilityGroup = makeToggleGroup({ value: RepositoryVisibility })

const visibilities: ReadonlyArray<RepositoryVisibility> = ['Private', 'Public']

const enterKey = ({ key, composing }: { readonly key: string; readonly composing: boolean }) =>
  key === 'Enter' && !composing ? NewProjectMessage.RequestedCreate() : undefined

const formRow = (
  h: H,
  row: {
    readonly id: string
    readonly label: string
    readonly control: View.Children<NewProjectMessage, never>
    readonly error?: string | undefined
  },
) =>
  h.div
    .key(row.id)
    .class('project-form-row')
    .children(
      h.div
        .class('project-form-line')
        .children(
          h.span.class('project-form-label').attr('id', row.id).children(row.label),
          h.div.class('project-form-control').children(...row.control),
        ),
      row.error !== undefined &&
        h.p.class('project-form-error').attr('role', 'alert').children(row.error),
    )

const textField = (
  h: H,
  field: {
    readonly labelledBy: string
    readonly value: string
    readonly invalid: boolean
    readonly icon?: 'screen'
    readonly edited: (value: string) => NewProjectMessage
  },
) =>
  h.label
    .class('path-field project-form-field')
    .attr('aria-invalid', field.invalid ? 'true' : undefined)
    .children(
      field.icon !== undefined && icon(h, field.icon),
      h.input
        .class('path-input')
        .attrs({ 'aria-labelledby': field.labelledBy, spellcheck: 'false', autocomplete: 'off' })
        .value(field.value)
        .on('input', ({ value }) => field.edited(value))
        .on('keydown', enterKey, { preventDefault: true }),
    )

const gitHubSwitch = (h: H, checked: boolean) =>
  Switch(h, {
    props: { checked },
    onToggle: ({ checked: next }) => NewProjectMessage.ToggledGitHub({ checked: next }),
    view: (parts) =>
      parts
        .root(
          h.button
            .class('switch')
            .attrs({ type: 'button', 'aria-labelledby': 'new-project-github' }),
        )
        .children(parts.thumb(h.span.class('switch-thumb'))),
  })

const gitHubControl = (h: H, status: NewProjectQueries['github'], model: NewProjectModel) => {
  const toggle = gitHubSwitch(h, model.github !== false)

  if (status.waiting || AsyncResult.isInitial(status)) {
    return [toggle]
  }

  if (AsyncResult.isFailure(status)) {
    return [
      inlineButton(h, 'secondary', 'Check again', NewProjectMessage.RequestedRefresh()),
      toggle,
    ]
  }

  const explicit = model.github !== null && toggle

  switch (status.value._tag) {
    case 'Missing':
      return [
        h.a
          .class(buttonClass({ variant: 'secondary', size: 'xs' }))
          .attrs({ href: 'https://cli.github.com', target: '_blank', rel: 'noopener noreferrer' })
          .children('Install the GitHub CLI'),
        explicit,
      ]
    case 'Outdated':
      return [
        inlineButton(h, 'secondary', 'Check again', NewProjectMessage.RequestedRefresh()),
        explicit,
      ]
    case 'SignedOut':
      return [
        inlineButton(h, 'secondary', 'Connect GitHub', NewProjectMessage.ClickedConnect()),
        explicit,
      ]
    case 'SignedIn':
      return status.value.ready
        ? [toggle]
        : [inlineButton(h, 'secondary', 'Reconnect', NewProjectMessage.ClickedConnect()), explicit]
  }
}

const visibilityGroup = (h: H, visibility: RepositoryVisibility) =>
  VisibilityGroup(h, {
    props: { value: [visibility], items: visibilities.map((value) => ({ value })) },
    onEmit: ({ value }) => {
      const next = value.find((choice) => choice !== visibility)

      return next === undefined
        ? undefined
        : NewProjectMessage.PickedVisibility({ visibility: next })
    },
    view: (group) =>
      group
        .root(h.div.class('segmented').attr('aria-labelledby', 'new-project-visibility'))
        .children(
          visibilities.map((value) =>
            group
              .item({ element: h.button.key(value).class('segmented-item'), value })
              .children(value === 'Private' && icon(h, 'lock'), h.span.children(value)),
          ),
        ),
  })

const ownerOptions = (model: NewProjectModel, login: string, queries: NewProjectQueries) => {
  const account = queries.organizations[0]
  const organizations = account?.args.login === login ? account.result : AsyncResult.initial()

  const failed = AsyncResult.isFailure(organizations) && !organizations.waiting
  const loaded = AsyncResult.isSuccess(organizations) && !organizations.waiting
  const owner = ownerOf(model, login, queries.organizations)
  const owners = loaded ? [login, ...organizations.value.filter((item) => item !== login)] : [login]

  const error = failed
    ? invalidAccount(organizations)
      ? 'The GitHub account changed. Check the connection again.'
      : 'Could not load organizations. You can still use your personal account.'
    : loaded && owner === undefined
      ? 'Choose an owner for the current GitHub account.'
      : undefined

  return { failed, loaded, owners, owner, error }
}

const repositoryRows = (h: H, model: NewProjectModel, queries: NewProjectQueries) => {
  const login = signedInLogin(queries.github)

  if (login === undefined || model.github === false) {
    return []
  }

  const { failed, loaded, owners, owner, error } = ownerOptions(model, login, queries)

  return [
    formRow(h, {
      id: 'new-project-owner',
      label: 'Owner',
      error,
      control: [
        ownerSelect(h, {
          key: 'new-project-owner',
          loading: !loaded && !failed,
          label: 'Owner',
          mark: false,
          open: model.ownerMenu,
          value: owner ?? '',
          items: owners.map((owner) => ({
            value: owner,
            label: owner,
          })),
          picked: (owner) => NewProjectMessage.PickedOwner({ owner }),
          changedOpen: (open) => NewProjectMessage.ChangedOwnerMenu({ open }),
        }),
        failed && inlineButton(h, 'secondary', 'Retry', NewProjectMessage.RequestedRefresh()),
      ],
    }),
    formRow(h, {
      id: 'new-project-visibility',
      label: 'Visibility',
      control: [visibilityGroup(h, model.visibility)],
    }),
  ]
}

const nameError = (model: NewProjectModel, queries: NewProjectQueries, host: string) => {
  const problem = nameProblem(model.name)

  if (problem !== undefined) {
    return problem
  }

  const { target } = queries

  return !targetTooLong(model, queries.defaults) &&
    AsyncResult.isSuccess(target) &&
    !target.waiting &&
    target.value.exists
    ? `${target.value.shown} already exists on ${host}.`
    : undefined
}

const locationError = (model: NewProjectModel, queries: NewProjectQueries) => {
  if (targetTooLong(model, queries.defaults)) {
    return 'The location and name are longer than 1,024 characters. Choose a shorter location.'
  }

  return AsyncResult.isFailure(queries.target) && !queries.target.waiting
    ? 'Harness can’t use this location. Choose another folder.'
    : undefined
}

const editingStatus = (model: NewProjectModel, github: NewProjectQueries['github']) => {
  if (model.failure !== null) {
    return { text: model.failure, alert: true }
  }

  if (model.github === false) {
    return undefined
  }

  if (github.waiting || AsyncResult.isInitial(github)) {
    return { text: 'Checking GitHub…', alert: false }
  }

  if (AsyncResult.isSuccess(github) && github.value._tag === 'Outdated') {
    return {
      text: `Update gh ${github.value.version} to ${github.value.minimum} or later in Settings > Git & GitHub.`,
      alert: model.github === true,
    }
  }

  return AsyncResult.isFailure(github) ||
    (model.github === true && signedInLogin(github) === undefined)
    ? { text: 'Connect GitHub or turn off Create on GitHub.', alert: true }
    : undefined
}

const editingDialog = (h: H, model: NewProjectModel, queries: NewProjectQueries, host: string) => {
  const error = nameError(model, queries, host)
  const misplaced = locationError(model, queries)

  return projectDialog(h, {
    key: 'new-project',
    title,
    closed: NewProjectMessage.RequestedClose(),
    body: [
      h.div.class('project-form').children(
        formRow(h, {
          id: 'new-project-name',
          label: 'Name',
          error,
          control: [
            textField(h, {
              labelledBy: 'new-project-name',
              value: model.name,
              invalid: error !== undefined,
              edited: (name) => NewProjectMessage.EditedName({ name }),
            }),
          ],
        }),
        formRow(h, {
          id: 'new-project-location',
          label: 'Location',
          error: misplaced,
          control: [
            textField(h, {
              labelledBy: 'new-project-location',
              value: locationOf(model, queries.defaults) ?? '',
              invalid: misplaced !== undefined,
              icon: 'screen',
              edited: (location) => NewProjectMessage.EditedLocation({ location }),
            }),
          ],
        }),
        formRow(h, {
          id: 'new-project-github',
          label: 'Create on GitHub',
          control: gitHubControl(h, queries.github, model),
        }),
        ...repositoryRows(h, model, queries),
      ),
    ],
    status: editingStatus(model, queries.github),
    actions: [
      dialogButton(h, 'ghost', 'Cancel', NewProjectMessage.RequestedClose()),
      dialogButton(
        h,
        'primary',
        'Create project',
        NewProjectMessage.RequestedCreate(),
        creationJob(model, queries) === undefined,
      ),
    ],
  })
}

const stepState = (
  step: NewProjectModel['step'],
  own: NewProjectModel['step'],
  order: ReadonlyArray<NewProjectModel['step']>,
) => {
  if (step === own) {
    return 'active'
  }

  return order.indexOf(own) < order.indexOf(step) ? 'done' : 'pending'
}

const creationSteps = (h: H, job: NewProjectJob, step: NewProjectModel['step']) => {
  const order: ReadonlyArray<NewProjectModel['step']> = ['Folder', 'GitHub', 'Project']

  const steps = [
    { own: 'Folder' as const, title: 'Create folder', detail: job.shown },
    ...(job.github === null
      ? []
      : [
          {
            own: 'GitHub' as const,
            title: 'Create on GitHub',
            detail: `${job.github.owner}/${job.name}`,
          },
        ]),
    { own: 'Project' as const, title: 'Add project', detail: '' },
  ]

  return h.ol.class('creation-steps').children(
    steps.map((item) =>
      h.li
        .key(item.own)
        .class('creation-step')
        .attr('data-state', stepState(step, item.own, order))
        .attr('aria-current', step === item.own ? 'step' : undefined)
        .children(
          h.span.class('clone-step-dot'),
          h.span.class('creation-step-title').children(item.title),
          item.detail !== '' && h.span.class('creation-step-detail').children(item.detail),
        ),
    ),
  )
}

const refusalText = (model: NewProjectModel, job: NewProjectJob, login: string | undefined) => {
  const owner = job.github?.owner ?? ''

  switch (model.refusal?.reason) {
    case 'Taken':
      return `${owner}/${job.name} already exists on GitHub.`
    case 'Forbidden':
      return `${login ?? 'This account'} can’t create repositories in ${owner}.`
    case 'Unanswered':
      return `GitHub didn’t answer in time, so ${owner}/${job.name} may exist. Check GitHub before you create it again.`
    default:
      return sentence(model.refusal?.message || 'GitHub refused the repository')
  }
}

const refusedHeading = (model: NewProjectModel, job: NewProjectJob) =>
  model.refusal?.reason === 'Unanswered'
    ? 'GitHub didn’t answer'
    : `GitHub didn’t create ${job.github?.owner ?? ''}/${job.name}`

const recoveryDialog = (
  h: H,
  model: NewProjectModel,
  body: { readonly heading: string; readonly detail: string; readonly action: string },
) =>
  projectDialog(h, {
    key: 'new-project',
    title,
    closed: model.adding ? undefined : NewProjectMessage.RequestedClose(),
    body: [failurePanel(h, body.heading, body.detail, 'creation-failed')],
    status: model.failure === null ? undefined : { text: model.failure, alert: true },
    actions: [
      model.stage === 'Refused' &&
        dialogButton(h, 'ghost', 'Back', NewProjectMessage.ReturnedToForm(), model.adding),
      dialogButton(
        h,
        'primary',
        model.adding ? 'Adding…' : body.action,
        NewProjectMessage.RequestedLocalProject(),
        model.adding,
      ),
    ],
  })

export const newProjectDialog = (h: H, model: NewProjectModel, queries: NewProjectQueries) => {
  const host = AsyncResult.isSuccess(queries.defaults)
    ? queries.defaults.value.host
    : 'this machine'

  const job = model.job

  if (model.stage === 'Editing' || job === null) {
    return editingDialog(h, model, queries, host)
  }

  if (model.stage === 'Creating') {
    return projectDialog(h, {
      key: 'new-project',
      title,
      closed: undefined,
      body: [creationSteps(h, job, model.step)],
      actions: [],
      footer: false,
    })
  }

  if (model.stage === 'Unadded') {
    return recoveryDialog(h, model, {
      heading: `Harness didn’t add ${job.name}`,
      detail: `${job.shown} is ready on ${host}. Add it as a project to finish.`,
      action: 'Add project',
    })
  }

  return recoveryDialog(h, model, {
    heading: refusedHeading(model, job),
    detail: `${refusalText(model, job, signedInLogin(queries.github))} ${job.shown} is ready on ${host}.`,
    action: model.refusal?.reason === 'Unanswered' ? 'Add project' : 'Create without GitHub',
  })
}

import type {
  LinkedPullRequest,
  PullRequestLayer,
  ThreadEnvironment,
} from '@harness/contracts/pull-request'
import type { Html } from 'effect/ui/html'

import { groupedPullRequests } from '../pull-request-list.ts'
import { listedStatus } from '../pull-request-stack-view.ts'
import { pullRequestKey } from '../pull-request-state.ts'
import type { PullRequestActions, PullRequestView } from '../pull-request-view.ts'
import { linkForm, linkOpener } from './PullRequestLinkForm.ts'
import { holdLine, loadFailure, offersLink } from './PullRequestSection.ts'
import { layerRow, stackList } from './PullRequestStackList.ts'

const listedLook =
  (pullRequests: ReadonlyArray<LinkedPullRequest>, opened: string | undefined) =>
  ({ pullRequest: holder }: LinkedPullRequest, layer: PullRequestLayer) => {
    const { owner, name } = holder
    const key = pullRequestKey({ owner, name, number: layer.number })
    const own = pullRequests.find(({ pullRequest }) => pullRequestKey(pullRequest) === key)

    return {
      current: own?.current === true,
      status: listedStatus(own, layer, holder),
      opened: key === opened,
    }
  }

export const pullRequestList = <M>(
  h: Html.H<M>,
  view: PullRequestView,
  environment: ThreadEnvironment,
  opened: string | undefined,
  actions: PullRequestActions<M>,
) => {
  const { stacks, single } = groupedPullRequests(environment.pullRequests)
  const look = listedLook(environment.pullRequests, opened)

  return h.section
    .key('pulls')
    .class('pull-list pull-request-section')
    .attr('aria-label', 'Pull requests')
    .children(
      h.div
        .class('environment-heading')
        .children(
          h.h2.children('Pull requests'),
          offersLink(view, environment) && linkOpener(h, view, actions),
        ),
      loadFailure(h, view, actions),
      holdLine(h, environment, actions),
      stacks.map(({ linked, ...stack }) =>
        h.div
          .key(pullRequestKey(linked.pullRequest))
          .class('pull-group')
          .children(
            h.h2.children(
              'Stack',
              h.span.class('stack-position').children(String(stack.layers.length)),
            ),
            stackList(h, linked, stack, actions, look),
          ),
      ),
      single.length > 0 &&
        h.div
          .key('single')
          .class('pull-group')
          .children(
            stacks.length > 0 && h.h2.children('Other pull requests'),
            h.ul
              .class('stack-list pull-singles')
              .attr('role', 'list')
              .children(
                single.map((linked) =>
                  layerRow(
                    h,
                    linked,
                    linked.pullRequest,
                    look(linked, linked.pullRequest),
                    actions,
                  ),
                ),
              ),
          ),
      offersLink(view, environment) && linkForm(h, view, true, actions),
      h.p
        .key('notice')
        .class('environment-note')
        .attr('role', 'status')
        .children(view.notice ?? ''),
    )
}

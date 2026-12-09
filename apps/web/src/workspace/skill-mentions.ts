import type { SkillSummary } from '@harness/contracts/mention-sources'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import type { ChipLabel } from './chip-text.ts'
import type { DrawerContent, DrawerRow } from './components/ComposerDrawer.ts'
import type { Trigger } from './composer-trigger.ts'
import { ChipTarget } from './message-draft.ts'

export type SkillList = AsyncResult.AsyncResult<ReadonlyArray<SkillSummary>, WorkspaceError>

const skillChip = ({
  name,
  source,
}: Pick<SkillSummary, 'name' | 'source'>): ChipLabel<ChipTarget> => ({
  label: `/${name}`,
  target: ChipTarget.Skill({ name, source }),
})

export const listsSkills = (
  draft: { readonly trigger: Trigger; readonly sending: boolean },
  skillsInSlashMenu: boolean,
) =>
  draft.trigger._tag === 'Open' &&
  !draft.sending &&
  (draft.trigger.character === '$' || (draft.trigger.character === '/' && skillsInSlashMenu))

const skillRows = <M>(
  skills: SkillList,
  query: string,
  picked: (chip: ChipLabel<ChipTarget>) => M,
): ReadonlyArray<DrawerRow<M>> =>
  (AsyncResult.isSuccess(skills) ? skills.value : []).flatMap((skill) =>
    skill.name.toLowerCase().includes(query.toLowerCase())
      ? [
          {
            key: `${skill.source}-${skill.name}`,
            icon: 'package' as const,
            label: `/${skill.name}`,
            description: skill.description,
            aside: skill.source,
            picked: picked(skillChip(skill)),
          },
        ]
      : [],
  )

const skillsLoading = (skills: SkillList) => skills.waiting || AsyncResult.isInitial(skills)

const skillsLine = (skills: SkillList, unmatched: string) => {
  if (skillsLoading(skills)) {
    return 'Loading skills…'
  }

  return AsyncResult.isFailure(skills) ? 'Could not load the skills' : unmatched
}

export const skillDrawer = <M>(
  skills: SkillList,
  query: string,
  picked: (chip: ChipLabel<ChipTarget>) => M,
): DrawerContent<M> => ({
  groups: [{ label: 'Skills', rows: skillRows(skills, query, picked) }],
  empty: skillsLine(skills, 'No matching skill'),
  searching: skillsLoading(skills),
})

export const slashDrawer = <M>(
  commands: ReadonlyArray<DrawerRow<M>>,
  skills: SkillList,
  skillsInSlashMenu: boolean,
  query: string,
  picked: (chip: ChipLabel<ChipTarget>) => M,
): DrawerContent<M> =>
  skillsInSlashMenu
    ? {
        groups: [
          { label: 'Commands', rows: commands },
          { label: 'Skills', rows: skillRows(skills, query, picked) },
        ],
        empty: skillsLine(skills, 'No matching command or skill'),
        searching: skillsLoading(skills),
      }
    : { groups: [{ label: 'Commands', rows: commands }], empty: 'No matching command' }

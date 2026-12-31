import { Array as Arr, Effect } from 'effect'

import { escapeXml, fittingEntries, shortDescription } from './prompt-listing.ts'
import { skillPath } from './skills.ts'
import type { SkillListing } from './skills.ts'

export const skillCatalog = (available: SkillListing, directory: string, home: string) =>
  Effect.map(available, (skills) => {
    const visible = Arr.dedupeWith(skills, (left, right) => left.name === right.name).filter(
      ({ modelInvocation }) => modelInvocation,
    )

    const entries = fittingEntries(
      visible.map((skill) =>
        [
          '  <skill>',
          `    <name>${escapeXml(skill.name)}</name>`,
          `    <description>${escapeXml(shortDescription(skill.description))}</description>`,
          `    <location>${escapeXml(skillPath(skill, directory, home))}</location>`,
          '  </skill>',
        ].join('\n'),
      ),
    )

    if (entries.length === 0) {
      return ''
    }

    const omitted = visible.length - entries.length

    return [
      'The following skills provide specialized instructions for specific tasks.',
      "Use the read tool to load a skill's file when the task matches its description.",
      "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
      '',
      '<available_skills>',
      ...entries,
      '</available_skills>',
      ...(omitted > 0 ? [`${omitted} more skills are not listed.`] : []),
    ].join('\n')
  }).pipe(Effect.orElseSucceed(() => ''))

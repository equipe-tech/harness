import type { FileSystem } from 'effect'
import { Effect } from 'effect'

import { listSkills, skillPath } from './skills.ts'

const descriptionLimit = 1024

const entriesLimit = 32 * 1024

const escapeXml = (text: string) =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')

const shortDescription = (text: string) =>
  text.length > descriptionLimit ? `${text.slice(0, descriptionLimit - 1)}…` : text

const fitting = (entries: ReadonlyArray<string>) => {
  const kept: Array<string> = []
  let size = 0

  for (const entry of entries) {
    size += entry.length + 1

    if (size > entriesLimit) {
      break
    }

    kept.push(entry)
  }

  return kept
}

export const skillCatalog = (fs: FileSystem.FileSystem, directory: string, home: string) =>
  Effect.map(listSkills(fs, directory, home), (skills) => {
    const visible = skills.filter(
      (skill, index) =>
        skill.modelInvocation && skills.findIndex(({ name }) => name === skill.name) === index,
    )

    const entries = fitting(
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

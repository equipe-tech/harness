import type { FileSystem } from 'effect'
import { Effect } from 'effect'

import { listSkills, skillPath } from './skills.ts'

const escapeXml = (text: string) =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')

export const skillCatalog = (fs: FileSystem.FileSystem, directory: string, home: string) =>
  Effect.map(listSkills(fs, directory, home), (skills) => {
    const visible = skills.filter(
      (skill, index) =>
        skill.modelInvocation && skills.findIndex(({ name }) => name === skill.name) === index,
    )

    if (visible.length === 0) {
      return ''
    }

    return [
      'The following skills provide specialized instructions for specific tasks.',
      "Use the read tool to load a skill's file when the task matches its description.",
      "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
      '',
      '<available_skills>',
      ...visible.flatMap((skill) => [
        '  <skill>',
        `    <name>${escapeXml(skill.name)}</name>`,
        `    <description>${escapeXml(skill.description)}</description>`,
        `    <location>${escapeXml(skillPath(skill, directory, home))}</location>`,
        '  </skill>',
      ]),
      '</available_skills>',
    ].join('\n')
  })

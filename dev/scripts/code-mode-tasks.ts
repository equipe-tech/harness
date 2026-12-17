import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { Schema, Struct } from 'effect'

export const trialTasks = {
  edit: {
    prompt: 'Find the workers setting, double it and verify the new value.',
    file: 'build.conf',
    initial: 'workers=2\n',
    edited: 'workers=4\n',
  },
  command: {
    prompt:
      'Use a non-login shell to sort and deduplicate colors.txt. Return the exit code and output.',
    file: 'colors.txt',
    initial: 'red\nblue\nred\n',
  },
  orders: {
    prompt:
      'In separate cells, report the order count, paid count and sum of paid IDs from orders.json.',
    file: 'orders.json',
    initial: JSON.stringify(
      Array.from({ length: 512 }, (_, i) => ({ id: i + 1, paid: i % 2 === 1 })),
    ),
  },
} as const

export const TrialTask = Schema.Literals(Struct.keys(trialTasks))

if (import.meta.main) {
  const [task, directory] = Schema.decodeUnknownSync(
    Schema.Tuple([TrialTask, Schema.NonEmptyString]),
  )(Bun.argv.slice(2))

  const project = resolve(directory)
  const { file, initial, prompt } = trialTasks[task]

  await mkdir(project, { mode: 0o700 })

  await Bun.write(join(project, file), initial)

  console.log(prompt)
}

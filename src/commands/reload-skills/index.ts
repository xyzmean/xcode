import type { Command } from '../../types/command.js'

export default {
  type: 'local',
  name: 'reload-skills',
  description: 'Pick up skills added or changed on disk during this session',
  supportsNonInteractive: true,
  load: () => import('./reload-skills.js'),
} satisfies Command

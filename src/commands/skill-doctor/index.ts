import type { Command } from '../../types/command.js'

export default {
  type: 'local',
  name: 'skill-doctor',
  description: 'Show which loaded skills are unused and costing context',
  supportsNonInteractive: true,
  load: () => import('./skill-doctor.js'),
} satisfies Command

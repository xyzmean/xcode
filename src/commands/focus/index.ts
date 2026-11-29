import type { Command } from '../../types/command.js'

export default {
  type: 'local',
  name: 'focus',
  description: 'Toggle focus view: just your prompt, summary, and response',
  argumentHint: '[on|off]',
  supportsNonInteractive: true,
  load: () => import('./focus.js'),
} satisfies Command

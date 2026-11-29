import type { Command } from '../../types/command.js'
import { env, JETBRAINS_IDES } from '../../utils/env.js'
import { isFullscreenActive } from '../../utils/fullscreen.js'

const scrollSpeed = {
  type: 'local-jsx',
  name: 'scroll-speed',
  description: 'Adjust mouse wheel scroll speed',
  isEnabled: () =>
    isFullscreenActive() && !JETBRAINS_IDES.includes(env.terminal ?? ''),
  load: () => import('./scroll-speed.js'),
} satisfies Command

export default scrollSpeed

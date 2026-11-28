import type { Command } from '../../types/command.js'
import {
  clearActiveGoal,
  getActiveGoalState,
  MAX_USER_GOAL_LENGTH,
  setActiveGoal,
} from '../../utils/sessionGoal.js'

const CLEAR_KEYWORDS = new Set([
  'clear',
  'stop',
  'off',
  'reset',
  'none',
  'cancel',
])

const goal = {
  type: 'local',
  name: 'goal',
  description: 'Set, check, or cancel a persistent session goal',
  argumentHint: '<goal description | status | clear>',
  supportsNonInteractive: true,
  userFacingName() {
    return 'goal'
  },
  isEnabled() {
    return true
  },
  isHidden: false,
  async load() {
    return {
      async call(args: string) {
        const trimmed = args.trim()
        const lower = trimmed.toLowerCase()

        if (!trimmed || lower === 'status') {
          const current = getActiveGoalState()
          if (!current) {
            return {
              type: 'text' as const,
              value: 'No goal set. Usage: `/goal <condition>`',
            }
          }
          const turns =
            current.iterations === 0
              ? 'not yet evaluated'
              : `${current.iterations} ${current.iterations === 1 ? 'turn' : 'turns'}`
          const lastCheck = current.lastReason
            ? `\nLast check: ${current.lastReason.trim()}`
            : ''
          return {
            type: 'text' as const,
            value: current.paused
              ? `Goal paused: ${current.condition} (${turns})${lastCheck}\nSend a message to continue, or run /goal clear.\nReason: ${current.paused.reason}`
              : `Goal active: ${current.condition} (${turns})${lastCheck}`,
          }
        }

        if (CLEAR_KEYWORDS.has(lower)) {
          const cleared = clearActiveGoal()
          return {
            type: 'text' as const,
            value: cleared === null ? 'No goal set' : `Goal cleared: ${cleared}`,
          }
        }

        if (trimmed.length > MAX_USER_GOAL_LENGTH) {
          return {
            type: 'text' as const,
            value: `Goal condition is limited to ${MAX_USER_GOAL_LENGTH} characters (got ${trimmed.length})`,
          }
        }

        setActiveGoal(trimmed, 'user')
        return {
          type: 'prompt' as const,
          displayText: `Goal set: ${trimmed}`,
          prompt: `Session goal: ${trimmed}\n\nStart working toward this goal now, within the current permissions. A separate check will decide whether the goal is met; report what you verified and the result. If progress requires input only the user can provide, call PauseGoal.`,
        }
      },
    }
  },
} satisfies Command

export default goal

import { getSessionId } from '../bootstrap/state.js'
import { recordActiveGoal } from './sessionStorage.js'

const MAX_GOAL_CONTINUATIONS = 12
const CONTINUATION_LIMIT_REASON = 'Automatic continuation limit reached. Send a message to continue.'
export const MAX_GOAL_LENGTH = 500
export const MAX_USER_GOAL_LENGTH = 4000

export type ActiveGoalState = {
  condition: string
  iterations: number
  setAt: number
  origin: 'user' | 'model'
  lastReason?: string
  paused?: {
    reason: string
  }
}

let activeGoalState: ActiveGoalState | undefined
let goalSessionId: ReturnType<typeof getSessionId> | undefined

export function getActiveGoalState(): ActiveGoalState | undefined {
  if (goalSessionId !== getSessionId()) activeGoalState = undefined
  return activeGoalState
}

export function getActiveGoal(): string | null {
  return getActiveGoalState()?.condition ?? null
}

export function setActiveGoal(
  condition: string,
  origin: 'user' | 'model' = 'user',
): void {
  const trimmed = condition.trim()
  if (!trimmed) {
    clearActiveGoal()
    return
  }
  updateGoalState({ condition: trimmed, iterations: 0, setAt: Date.now(), origin })
}

export function restoreActiveGoal(goal: ActiveGoalState | null): void {
  goalSessionId = getSessionId()
  activeGoalState = goal &&
    typeof goal.condition === 'string' && goal.condition.trim() &&
    goal.condition.length <= MAX_USER_GOAL_LENGTH &&
    Number.isSafeInteger(goal.iterations) && goal.iterations >= 0 &&
    Number.isFinite(goal.setAt) &&
    (goal.origin === 'user' || goal.origin === 'model') &&
    (goal.lastReason === undefined || typeof goal.lastReason === 'string') &&
    (goal.paused === undefined || typeof goal.paused?.reason === 'string')
    ? goal
    : undefined
}

function updateGoalState(goal: ActiveGoalState | null): void {
  goalSessionId = getSessionId()
  activeGoalState = goal ?? undefined
  recordActiveGoal(goal)
}

export function clearActiveGoal(): string | null {
  const prev = getActiveGoal()
  if (prev !== null) updateGoalState(null)
  return prev
}

export function pauseActiveGoal(reason: string): boolean {
  const goal = getActiveGoalState()
  if (!goal || goal.paused) return false
  updateGoalState({ ...goal, paused: { reason: reason.trim() } })
  return true
}

export function resumeActiveGoal(): boolean {
  const goal = getActiveGoalState()
  if (!goal?.paused) return false
  const { paused: _paused, ...rest } = goal
  updateGoalState({ ...rest, iterations: 0 })
  return true
}

export function setGoalLastReason(reason: string): void {
  const goal = getActiveGoalState()
  if (!goal) return
  updateGoalState({ ...goal, lastReason: reason.trim() })
}

export function incrementGoalContinuation(): boolean {
  const goal = getActiveGoalState()
  if (!goal || goal.paused) return false
  if (goal.iterations >= MAX_GOAL_CONTINUATIONS) {
    pauseActiveGoal(CONTINUATION_LIMIT_REASON)
    return false
  }
  updateGoalState({ ...goal, iterations: goal.iterations + 1 })
  return true
}

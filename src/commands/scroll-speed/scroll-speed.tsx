import React, { useEffect, useRef, useState } from 'react'
import {
  computeWheelStep,
  getWheelScrollProfile,
  readScrollSpeedBase,
  refreshWheelAccel,
  SCROLL_SPEED_ENV,
  type WheelAccelState,
} from '../../components/ScrollKeybindingHandler.js'
import { Pane } from '../../components/design-system/Pane.js'
import { Box, Text } from '../../ink.js'
import type { KeyboardEvent } from '../../ink/events/keyboard-event.js'
import type {
  LocalJSXCommandCall,
  LocalJSXCommandOnDone,
} from '../../types/command.js'
import { env } from '../../utils/env.js'
import {
  getSettingsFilePathForSource,
  updateSettingsForSource,
} from '../../utils/settings/settings.js'

const WHOLE_STOPS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
const ALL_STOPS = [0.25, 0.5, 0.75, ...WHOLE_STOPS]

function writePreview(value: string | undefined): void {
  if (value === undefined) delete process.env[SCROLL_SPEED_ENV]
  else process.env[SCROLL_SPEED_ENV] = value
}

function speedLabel(speed: number): string {
  return `${speed} ${speed === 1 ? 'line' : 'lines'} per notch`
}

function ScrollSpeedDialog({
  onDone,
  showDemo,
}: {
  onDone: LocalJSXCommandOnDone
  showDemo: boolean
}): React.ReactNode {
  const [original] = useState(() => process.env[SCROLL_SPEED_ENV])
  const [{ autoBase, useDecayCurve, wheelFlood }] = useState(getWheelScrollProfile)
  const stops = useDecayCurve ? WHOLE_STOPS : ALL_STOPS
  const [selection, setSelection] = useState(() => {
    const base = readScrollSpeedBase(autoBase)
    const rounded = base < 1 ? Math.round(base * 4) / 4 : Math.round(base)
    return { speed: Math.max(stops[0]!, Math.min(10, rounded)), isAuto: original === undefined }
  })
  // Several terminal keys may be delivered before React commits a render.
  const selectionRef = useRef(selection)
  const [demoRow, setDemoRow] = useState(0)
  const demoAccel = useRef<WheelAccelState | null>(null)
  const finished = useRef(false)

  useEffect(() => () => {
    if (!finished.current) writePreview(original)
  }, [original])

  function preview(speed: number, isAuto: boolean): void {
    const next = { speed, isAuto }
    selectionRef.current = next
    writePreview(isAuto ? undefined : String(speed))
    setSelection(next)
  }

  function handleKeyDown(event: KeyboardEvent): void {
    if (finished.current) return
    const { speed, isAuto } = selectionRef.current
    if (event.key === 'escape' || (event.ctrl && (event.key === 'c' || event.key === 'd'))) {
      event.preventDefault()
      finished.current = true
      writePreview(original)
      onDone('Scroll speed unchanged')
    } else if (event.key === 'return') {
      event.preventDefault()
      finished.current = true
      const value = isAuto ? undefined : String(speed)
      const { error } = updateSettingsForSource('userSettings', {
        // The settings writer accepts explicit undefined as a deletion. The
        // persisted env schema only describes values after that merge.
        env: { [SCROLL_SPEED_ENV]: value } as Record<string, string>,
      })
      if (error) {
        writePreview(original)
        onDone(`Couldn't save scroll speed: ${error.message}`)
        return
      }
      writePreview(value)
      const path = getSettingsFilePathForSource('userSettings') ?? 'settings.json'
      onDone(isAuto
        ? `Scroll speed reset to auto (${speedLabel(autoBase)}) · removed from \`${path}\``
        : `Scroll speed set to ${speedLabel(speed)} · saved to \`${path}\``)
    } else if (event.key === 'left' || event.key === 'right') {
      event.preventDefault()
      const index = stops.indexOf(speed) + (event.key === 'left' ? -1 : 1)
      const next = stops[index]
      if (next !== undefined) preview(next, false)
    } else if (event.key === 'r' && !event.ctrl && !event.meta && !event.superKey) {
      event.preventDefault()
      preview(autoBase, true)
    } else if (showDemo && (event.key === 'wheelup' || event.key === 'wheeldown')) {
      const dir = event.key === 'wheelup' ? -1 : 1
      const accel = refreshWheelAccel(demoAccel.current)
      demoAccel.current = accel
      const rows = computeWheelStep(accel, dir, performance.now())
      setDemoRow(row => row + dir * rows)
    }
  }

  return (
    <Pane color="permission">
      <Box flexDirection="column" gap={1} tabIndex={0} autoFocus onKeyDown={handleKeyDown}>
        <Text bold color="permission">Scroll speed</Text>
        <Text>Speed: {speedLabel(selection.speed)} <Text dimColor>({selection.isAuto ? 'auto' : `auto is ${autoBase}`})</Text></Text>
        <Text dimColor>Terminal: {env.terminal ?? 'terminal'} · {process.platform}{wheelFlood ? ' · high-rate wheel events' : useDecayCurve ? ' · decay scrolling' : ''}</Text>
        {showDemo && (
          <Box flexDirection="column">
            <Text dimColor>    {demoRow - 1} ───</Text>
            <Text>  › {demoRow} ━━━</Text>
            <Text dimColor>    {demoRow + 1} ───</Text>
          </Box>
        )}
        <Text dimColor>Scroll to feel it · ←/→ adjust · r reset to auto · Enter save · Esc cancel</Text>
      </Box>
    </Pane>
  )
}

export const call: LocalJSXCommandCall = async (onDone, context) =>
  <ScrollSpeedDialog onDone={onDone} showDemo={(context.messages?.length ?? 0) < 20} />

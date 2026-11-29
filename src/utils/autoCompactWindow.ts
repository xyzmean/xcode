/** Parse the CLI's token budget. Bare 100–1000 values stand for thousands. */
export function parseAutoCompactWindow(value: string): number | 'auto' | undefined {
  const normalized = value.trim().toLowerCase()
  if (normalized === 'auto') return 'auto'
  if (!normalized) return undefined

  const suffix = normalized.at(-1)
  const scale = suffix === 'k' ? 1_000 : suffix === 'm' ? 1_000_000 : undefined
  const raw = (scale === undefined ? normalized : normalized.slice(0, -1)).replace(/[,_]/g, '')
  if (!/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/.test(raw)) return undefined
  const count = Number(raw)
  const tokens = count * (scale ?? (count >= 100 && count <= 1000 ? 1_000 : 1))
  const rounded = Math.round(tokens)
  return tokens >= 100_000 && Number.isSafeInteger(rounded) ? rounded : undefined
}

import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test.each(['on', 'off'] as const)('CLI prompt-suggestions %s controls SDK events', async mode => {
  const dir = await mkdtemp(join(tmpdir(), 'xcode-sdk-suggestions-'))
  const requests: Record<string, unknown>[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== '/responses') return new Response(null, { status: 404 })
      const body = await req.json() as Record<string, unknown>
      const n = requests.push(body)
      const isSuggestion = JSON.stringify(body.input).includes('[SUGGESTION MODE:')
      const item = { id: `msg_${n}`, type: 'message' }
      const events = [
        { type: 'response.created', response: { id: `resp_${n}` } },
        { type: 'response.output_item.added', item },
        { type: 'response.output_text.delta', item_id: item.id, delta: isSuggestion ? 'Show a concise example' : `Fixture answer ${n}.` },
        { type: 'response.output_item.done', item },
        { type: 'response.completed' },
      ]
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''))
    },
  })
  try {
    const platform = process.platform === 'win32' ? 'windows' : process.platform
    const binary = process.env.XCODE_TEST_BINARY ?? join(import.meta.dirname, '..', 'dist', `${platform}-${process.arch}`, process.platform === 'win32' ? 'xcode.exe' : 'xcode')
    const proc = Bun.spawn([
      binary, '--print', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--verbose', '--no-session-persistence', '--tools', '', '--prompt-suggestions', mode,
    ], {
      cwd: dir,
      env: {
        PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: dir,
        OPENAI_API_KEY: 'local-test-only', OPENAI_BASE_URL: server.url.origin,
      },
      stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(12_000),
    })
    const reader = proc.stdout.getReader()
    const stderr = proc.stderr.text()
    const decoder = new TextDecoder()
    let buffer = ''
    const events: { type: string; result?: string; suggestion?: string }[] = []
    async function readUntil(type: string) {
      while (true) {
        const index = buffer.indexOf('\n')
        if (index >= 0) {
          const line = buffer.slice(0, index)
          buffer = buffer.slice(index + 1)
          if (!line.trim()) continue
          const event = JSON.parse(line)
          events.push(event)
          if (event.type === type) return event
          continue
        }
        const { value, done } = await reader.read()
        if (done) throw new Error(`Missing ${type}; events were ${events.map(event => event.type).join(', ')}: ${await stderr}`)
        buffer += decoder.decode(value, { stream: true })
      }
    }
    try {
      for (const prompt of ['Describe the fixture.', 'Give a little more detail.']) {
        proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } }) + '\n')
        await proc.stdin.flush()
        expect((await readUntil('result')).result).toContain('Fixture answer')
      }
      if (mode === 'on') {
        expect((await readUntil('prompt_suggestion')).suggestion).toBe('Show a concise example')
        expect(requests).toHaveLength(3)
        expect(JSON.stringify(requests[2]!.input)).toContain('[SUGGESTION MODE:')
        expect(requests[2]!.instructions).toEqual(requests[1]!.instructions)
        expect(requests[2]!.tools).toEqual(requests[1]!.tools)
      } else {
        expect(requests).toHaveLength(2)
        expect(events.some(event => event.type === 'prompt_suggestion')).toBe(false)
      }
      proc.stdin.end()
      expect(await proc.exited, await stderr).toBe(0)
    } finally {
      if (proc.exitCode === null) proc.kill()
      reader.releaseLock()
      await proc.exited
    }
  } finally {
    await server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
}, 15_000)

import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('headless skill reload updates the next command in the same session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xcode-skill-commands-'))
  const project = join(dir, 'project')
  const home = join(dir, 'home')
  const skillsDir = join(project, '.claude', 'skills')
  const requests: unknown[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== '/responses') return new Response(null, { status: 404 })
      requests.push(await request.json())
      const item = { type: 'message', id: 'msg_fixture' }
      const events = [
        { type: 'response.created', response: { id: 'resp_fixture' } },
        { type: 'response.output_item.added', item },
        { type: 'response.output_text.delta', item_id: item.id, delta: 'Skill fixture completed.' },
        { type: 'response.output_item.done', item },
        { type: 'response.completed' },
      ]
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''))
    },
  })
  const writeSkill = async (name: string) => {
    const path = join(skillsDir, name)
    await mkdir(path, { recursive: true })
    await writeFile(join(path, 'SKILL.md'), `---\nname: ${name}\ndescription: A local fixture.\n---\nFixture instructions.\n`)
  }
  try {
    await mkdir(home)
    await writeSkill('old-skill')
    await writeSkill('used-skill')
    await writeFile(join(home, '.xcode.json'), JSON.stringify({
      skillUsage: { 'used-skill': { usageCount: 1, lastUsedAt: Date.now() } },
    }))
    const platform = process.platform === 'win32' ? 'windows' : process.platform
    const binary = process.env.XCODE_TEST_BINARY ?? join(
      import.meta.dirname, '..', 'dist', `${platform}-${process.arch}`,
      process.platform === 'win32' ? 'xcode.exe' : 'xcode',
    )
    const child = Bun.spawn([
      binary, '--print', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--verbose', '--no-session-persistence',
    ], {
      cwd: project,
      env: {
        PATH: process.env.PATH, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home,
        OPENAI_API_KEY: 'local-test-only', OPENAI_BASE_URL: server.url.origin,
      },
      stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(12_000),
    })
    const reader = child.stdout.getReader()
    const stderr = child.stderr.text()
    const decoder = new TextDecoder()
    let buffer = ''
    const invoke = async (content: string): Promise<string> => {
      child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n')
      await child.stdin.flush()
      while (true) {
        const end = buffer.indexOf('\n')
        if (end !== -1) {
          const line = buffer.slice(0, end)
          buffer = buffer.slice(end + 1)
          if (!line.trim()) continue
          const event = JSON.parse(line)
          if (event.type === 'result') {
            expect(event.is_error, JSON.stringify(event)).toBe(false)
            return event.result ?? ''
          }
          continue
        }
        const { value, done } = await reader.read()
        if (done) throw new Error(`CLI exited before completing ${content}: ${await stderr}`)
        buffer += decoder.decode(value, { stream: true })
      }
    }
    try {
      const before = await invoke('/skill-doctor')
      expect(before).toContain('/old-skill:')
      expect(before).not.toContain('/used-skill:')
      await rm(join(skillsDir, 'old-skill'), { recursive: true })
      await writeSkill('new-skill')
      expect(await invoke('/reload-skills')).toContain('1 added, 1 removed')
      const after = await invoke('/skill-doctor')
      expect(after).toContain('/new-skill:')
      expect(after).not.toContain('/old-skill:')
      expect(requests).toHaveLength(0)
      expect(await invoke('/new-skill')).toContain('Skill fixture completed.')
      expect(requests).toHaveLength(1)
      expect(JSON.stringify(requests[0])).toContain('Fixture instructions.')
      child.stdin.end()
      expect(await child.exited, await stderr).toBe(0)
    } finally {
      if (child.exitCode === null) child.kill()
      reader.releaseLock()
      await child.exited
    }
  } finally {
    await server.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
}, 15_000)

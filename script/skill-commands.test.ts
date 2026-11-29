import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test.each(['slash', 'sdk'] as const)('%s skill reload updates the next command in the same session', async mode => {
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
  const writeSkill = async (name: string, extra = '') => {
    const path = join(skillsDir, name)
    await mkdir(path, { recursive: true })
    await writeFile(join(path, 'SKILL.md'), `---\nname: ${name}\ndescription: A local fixture.\n${extra}---\nFixture instructions.\n`)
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
    const exchange = async (request: object, accept: (event: Record<string, any>) => boolean) => {
      child.stdin.write(JSON.stringify(request) + '\n')
      await child.stdin.flush()
      while (true) {
        const end = buffer.indexOf('\n')
        if (end !== -1) {
          const line = buffer.slice(0, end)
          buffer = buffer.slice(end + 1)
          if (!line.trim()) continue
          const event = JSON.parse(line)
          if (accept(event)) return event
          continue
        }
        const { value, done } = await reader.read()
        if (done) throw new Error(`CLI exited before ${JSON.stringify(request)}: ${await stderr}`)
        buffer += decoder.decode(value, { stream: true })
      }
    }
    const invoke = async (content: string): Promise<string> => {
      const event = await exchange({ type: 'user', message: { role: 'user', content } }, event => event.type === 'result')
      expect(event.is_error, JSON.stringify(event)).toBe(false)
      return event.result ?? ''
    }
    const control = (subtype: string) => exchange({
      type: 'control_request', request_id: subtype, request: { subtype },
    }, event => event.type === 'control_response' && event.response.request_id === subtype)
    try {
      if (mode === 'sdk') expect((await control('initialize')).response.subtype).toBe('success')
      const before = await invoke('/skill-doctor')
      expect(before).toContain('/old-skill:')
      expect(before).not.toContain('/used-skill:')
      await rm(join(skillsDir, 'old-skill'), { recursive: true })
      await writeSkill('new-skill')
      if (mode === 'sdk') {
        await writeSkill('model-only', 'user-invocable: false\nargument-hint: "[value]"\n')
        await writeSkill('user-only', 'disable-model-invocation: true\n')
        const result = (await control('reload_skills')).response
        expect(result.subtype, JSON.stringify(result)).toBe('success')
        expect(result.response.skills).toEqual(expect.arrayContaining([
          { name: 'new-skill', description: 'A local fixture. (project)', argumentHint: '' },
          { name: 'model-only', description: 'A local fixture. (project)', argumentHint: '[value]' },
        ]))
        expect(result.response.skills.map((skill: { name: string }) => skill.name)).not.toContain('old-skill')
        expect(result.response.skills.map((skill: { name: string }) => skill.name)).not.toContain('user-only')
      } else {
        expect(await invoke('/reload-skills')).toContain('1 added, 1 removed')
      }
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

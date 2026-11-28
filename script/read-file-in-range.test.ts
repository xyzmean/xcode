import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  closeSync,
  constants,
  openSync,
  readdirSync,
  readlinkSync,
  writeSync,
} from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { readFileInRange } from '../src/utils/readFileInRange.js'

const linuxTest = process.platform === 'linux' ? test : test.skip

async function withFifo(run: (path: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'xcode-fifo-'))
  try {
    const path = join(dir, 'pipe')
    execFileSync('mkfifo', [path])
    await run(path)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function hasOpenFifo(path: string): boolean {
  return readdirSync('/proc/self/fd').some(fd => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`) === path
    } catch (error) {
      // The fd used to list the directory is already closed.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  })
}

async function waitForOpenFifo(path: string): Promise<void> {
  const deadline = performance.now() + 1_000
  while (!hasOpenFifo(path)) {
    if (performance.now() >= deadline) throw new Error('FIFO was not opened')
    await delay(5)
  }
}

linuxTest('a FIFO with no writer can be aborted after open and closes its fd', async () => {
  await withFifo(async path => {
    const controller = new AbortController()
    const reason = new Error('cancel FIFO read')
    const reading = readFileInRange(path, 0, undefined, undefined, controller.signal)
    void reading.catch(() => {})
    try {
      await waitForOpenFifo(path)
    } finally {
      controller.abort(reason)
    }
    await expect(reading).rejects.toBe(reason)
    expect(hasOpenFifo(path)).toBe(false)
  })
})

linuxTest('a FIFO accepts a writer that arrives after the reader opens', async () => {
  await withFifo(async path => {
    const controller = new AbortController()
    const reading = readFileInRange(path, 1, 1, undefined, controller.signal)
    void reading.catch(() => {})
    try {
      await waitForOpenFifo(path)
      const writer = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK)
      try {
        writeSync(writer, '﻿first\r\nβ\r\nlast')
      } finally {
        closeSync(writer)
      }
      expect(await reading).toMatchObject({
        content: 'β',
        lineCount: 1,
        totalLines: 3,
        totalBytes: Buffer.byteLength('first\r\nβ\r\nlast'),
        readBytes: 2,
      })
      expect(hasOpenFifo(path)).toBe(false)
    } finally {
      controller.abort()
    }
  })
})

linuxTest('a FIFO can be aborted while a connected writer is idle', async () => {
  await withFifo(async path => {
    const controller = new AbortController()
    const reason = new Error('cancel idle FIFO read')
    const reading = readFileInRange(path, 0, undefined, undefined, controller.signal)
    void reading.catch(() => {})
    try {
      await waitForOpenFifo(path)
      const writer = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK)
      try {
        // Give the reader a chance to read while the pipe is open but empty.
        await delay(75)
        controller.abort(reason)
        await expect(reading).rejects.toBe(reason)
      } finally {
        closeSync(writer)
      }
    } finally {
      controller.abort(reason)
    }
    expect(hasOpenFifo(path)).toBe(false)
  })
})

test('small and large regular files still return the requested range', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xcode-read-range-'))
  try {
    const path = join(dir, 'text')
    for (const extraBytes of [0, 10 * 1024 * 1024]) {
      const text = `first\r\nβ\r\nlast${'x'.repeat(extraBytes)}`
      await writeFile(path, `﻿${text}`)
      expect(await readFileInRange(path, 1, 1)).toMatchObject({
        content: 'β',
        lineCount: 1,
        totalLines: 3,
        totalBytes: Buffer.byteLength(text),
        readBytes: 2,
      })
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

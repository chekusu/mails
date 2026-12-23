import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import type { Env } from '../../worker/src/index'
import worker from '../../worker/src/index'
import { extractCode, htmlToText } from '../../worker/src/extract-code'
import { createRemoteProvider } from '../../src/providers/storage/remote'

const TOKEN = 'unit_test_auth_token'

function request(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${TOKEN}`)
  return new Request(`http://localhost${path}`, { ...init, headers })
}

function send(body: unknown): Request {
  return request('/api/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

function mockD1(run: () => Promise<unknown> = () => Promise.resolve({ success: true })) {
  const binds: unknown[][] = []
  const db = {
    prepare: () => ({
      bind: (...args: unknown[]) => {
        binds.push(args)
        return {
          run,
          first: () => Promise.resolve({ total: 0 }),
          all: () => Promise.resolve({ results: [] }),
        }
      },
    }),
  } as unknown as D1Database
  return { db, binds }
}

function envWith(db: D1Database, extra: Partial<Env> = {}): Env {
  return { DB: db, AUTH_TOKEN: TOKEN, MAILBOX: 'me@example.com', RESEND_API_KEY: 're_test_key', ...extra } as Env
}

describe('worker: POST /api/send input handling', () => {
  const originalFetch = globalThis.fetch
  let fetchMock: ReturnType<typeof mock>

  beforeEach(() => {
    fetchMock = mock(() => Promise.resolve(Response.json({ id: 'resend-id-123' })))
    globalThis.fetch = fetchMock as unknown as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  function sentBody(): Record<string, unknown> {
    return JSON.parse((fetchMock as any).mock.calls[0][1].body)
  }

  test('accepts a single recipient given as a string', async () => {
    const { db, binds } = mockD1()
    const res = await worker.fetch(
      send({ from: 'me@example.com', to: 'you@example.com', cc: 'cc@example.com', subject: 'Hi', text: 'x' }),
      envWith(db),
    )

    expect(res.status).toBe(200)
    expect(sentBody().to).toEqual(['you@example.com'])
    expect(sentBody().cc).toEqual(['cc@example.com'])
    expect(binds[0]![4]).toBe('you@example.com')
  })

  test('rejects recipients that are not addresses, before sending', async () => {
    const { db } = mockD1()
    for (const to of [{ a: 1 }, [1], [''], 5]) {
      const res = await worker.fetch(send({ from: 'me@example.com', to, subject: 'Hi', text: 'x' }), envWith(db))
      expect(res.status).toBe(400)
    }
    const res = await worker.fetch(
      send({ from: 'me@example.com', to: ['you@example.com'], bcc: [7], subject: 'Hi', text: 'x' }),
      envWith(db),
    )
    expect(res.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('answers 400 with CORS headers for a body that is not JSON', async () => {
    const { db } = mockD1()
    const res = await worker.fetch(send('{not json'), envWith(db))

    expect(res.status).toBe(400)
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeTruthy()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('a From whose display name holds another address cannot pass as the mailbox', async () => {
    const { db } = mockD1()
    for (const from of [
      '<me@example.com> <other@evil.test>',
      '"<me@example.com>" <other@evil.test>',
      'me@example.com <other@evil.test>',
      'me@example.com, other@evil.test',
      'Name <me@example.com>, <other@evil.test>',
    ]) {
      const res = await worker.fetch(send({ from, to: ['you@example.com'], subject: 'Hi', text: 'x' }), envWith(db))
      expect(res.status).toBe(403)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('still accepts the usual From forms', async () => {
    for (const from of ['me@example.com', 'ME@Example.com', 'Me <me@example.com>', '"Doe, Jane" <me@example.com>', '<me@example.com>']) {
      const { db, binds } = mockD1()
      const res = await worker.fetch(send({ from, to: ['you@example.com'], subject: 'Hi', text: 'x' }), envWith(db))
      expect(res.status).toBe(200)
      expect(binds[0]![2]).toBe('me@example.com')
    }
  })

  test('a sent email that cannot be recorded is reported as sent, with a warning', async () => {
    const { db } = mockD1(() => Promise.reject(new Error('D1 is down')))
    const res = await worker.fetch(
      send({ from: 'me@example.com', to: ['you@example.com'], subject: 'Hi', text: 'x' }),
      envWith(db),
    )
    const json = await res.json() as { id: string; warning?: string }

    expect(res.status).toBe(200)
    expect(json.id).toBe('resend-id-123')
    expect(json.warning).toContain('not recorded')
  })
})

describe('worker: query parameters and errors', () => {
  test('/api/sync falls back to defaults for limit and offset that are not numbers', async () => {
    const { db, binds } = mockD1()
    const res = await worker.fetch(request('/api/sync?to=me@example.com&limit=abc&offset=-3'), envWith(db))

    expect(res.status).toBe(200)
    const page = binds[1]!
    expect(page.slice(-2)).toEqual([100, 0])
  })

  test('/api/code waits the default time when timeout is not a number', async () => {
    const originalNow = Date.now
    let now = originalNow()
    const originalSetTimeout = globalThis.setTimeout
    let polls = 0
    // Each poll sleeps one second: step the clock instead of waiting.
    Date.now = () => now
    globalThis.setTimeout = ((fn: () => void) => {
      polls++
      now += 1000
      return originalSetTimeout(fn, 0)
    }) as unknown as typeof setTimeout
    try {
      const env = envWith({
        prepare: () => ({ bind: () => ({ all: () => Promise.resolve({ results: [] }) }) }),
      } as unknown as D1Database)
      const res = await worker.fetch(request('/api/code?to=me@example.com&timeout=abc'), env)
      expect(res.status).toBe(200)
      expect(polls).toBeGreaterThanOrEqual(29)
    } finally {
      Date.now = originalNow
      globalThis.setTimeout = originalSetTimeout
    }
  })

  test('an error inside a handler becomes a JSON 500 with CORS headers', async () => {
    const db = {
      prepare: () => {
        throw new Error('boom')
      },
    } as unknown as D1Database
    const res = await worker.fetch(request('/api/inbox?to=me@example.com'), envWith(db))

    expect(res.status).toBe(500)
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeTruthy()
    expect(await res.json()).toEqual({ error: 'Internal server error' })
  })
})

describe('extract-code: numeric entities', () => {
  test('an entity beyond the last code point is left as text instead of throwing', () => {
    expect(htmlToText('<p>code &#99999999; &#x110000; 123456</p>')).toContain('&#99999999;')
    expect(extractCode('Your verification code is 654321 &#99999999;')).toBe('654321')
    expect(htmlToText('<p>&#65;&#x42;</p>')).toContain('AB')
  })
})

describe('remote provider: attachment filename', () => {
  const originalFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  test('prefers the UTF-8 filename* form', async () => {
    globalThis.fetch = mock(async () => new Response(new Uint8Array([1]), {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="__.pdf"; filename*=UTF-8''%E5%90%88%E5%90%8C.pdf`,
      },
    })) as unknown as typeof fetch

    const provider = createRemoteProvider({ url: 'https://api.test', mailbox: 'a@b.c', apiKey: 'mk_test', token: 'mk_test' })
    const result = await provider.getAttachment!('att-1')
    expect(result!.filename).toBe('合同.pdf')
  })
})

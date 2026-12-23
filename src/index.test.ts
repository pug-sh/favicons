import { afterAll, beforeEach, describe, expect, test } from 'bun:test'

const ORIGIN = 'https://favicons.test'
const CACHE_CONTROL = 'public, max-age=2592000'

type Stored = { body: ArrayBuffer; contentType: string }

const edge = new Map<string, Stored>()
const r2 = new Map<string, Stored>()
let providerCalls: string[] = []
let provider: () => Response
let pending: Promise<unknown>[] = []

const respond = ({ body, contentType }: Stored) =>
  new Response(body, { headers: { 'content-type': contentType } })

// Like workerd, match() misses on and put() rejects anything but GET.
const fakeCache = {
  async match(request: Request) {
    const hit = request.method === 'GET' ? edge.get(request.url) : undefined
    return hit && respond(hit)
  },
  async put(request: Request, response: Response) {
    if (request.method !== 'GET') throw new TypeError('Cannot cache response to non-GET request.')
    edge.set(request.url, {
      body: await response.arrayBuffer(),
      contentType: response.headers.get('content-type')!,
    })
  },
}

const env = {
  CANONICAL_ORIGIN: ORIGIN,
  FAVICONS: {
    async get(key: string) {
      const hit = r2.get(key)
      return hit ? { body: respond(hit).body, httpMetadata: { contentType: hit.contentType } } : null
    },
    async put(key: string, body: ArrayBuffer, options: { httpMetadata: { contentType: string } }) {
      r2.set(key, { body, contentType: options.httpMetadata.contentType })
    },
  },
}

const executionCtx = {
  waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
  passThroughOnException() {},
  props: {},
}

const originalFetch = globalThis.fetch
globalThis.fetch = (async (url: string) => {
  providerCalls.push(url)
  return provider()
}) as unknown as typeof fetch
afterAll(() => {
  globalThis.fetch = originalFetch
})

// index.ts reads caches.default when it loads, so the fake has to be in place before the import.
Object.assign(globalThis, { caches: { default: fakeCache } })
const { default: app } = await import('./index')

const stored = (body: string, contentType: string): Stored => ({
  body: new TextEncoder().encode(body).buffer as ArrayBuffer,
  contentType,
})

async function request(path: string, init?: RequestInit) {
  const response = await app.request(`${ORIGIN}${path}`, init, env as never, executionCtx as never)
  const body = await response.text()
  const background = await Promise.allSettled(pending)
  return { response, body, background }
}

beforeEach(() => {
  edge.clear()
  r2.clear()
  pending = []
  providerCalls = []
  provider = () => respond(stored('icon', 'image/png'))
})

describe('GET /', () => {
  test('serves the landing page', async () => {
    const { response, body } = await request('/')
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe(CACHE_CONTROL)
    expect(body).toContain(`GET ${ORIGIN}/:domain`)
  })
})

describe('GET /:domain', () => {
  test('fetches an unknown domain, then stores it in R2 and the edge cache', async () => {
    const { response, body } = await request('/github.com')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(response.headers.get('cache-control')).toBe(CACHE_CONTROL)
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
    expect(body).toBe('icon')
    expect(providerCalls).toHaveLength(1)
    expect(r2.get('github.com')).toEqual(stored('icon', 'image/png'))
    expect(edge.get(`${ORIGIN}/github.com`)).toEqual(stored('icon', 'image/png'))
  })

  test('serves from the edge cache before R2', async () => {
    edge.set(`${ORIGIN}/github.com`, stored('edge', 'image/png'))
    r2.set('github.com', stored('r2', 'image/png'))
    expect((await request('/github.com')).body).toBe('edge')
    expect(providerCalls).toEqual([])
  })

  test('serves from R2 before the providers, and fills the edge cache', async () => {
    r2.set('github.com', stored('r2', 'image/webp'))
    const { response, body } = await request('/github.com')
    expect(body).toBe('r2')
    expect(response.headers.get('content-type')).toBe('image/webp')
    expect(providerCalls).toEqual([])
    expect(edge.get(`${ORIGIN}/github.com`)).toEqual(stored('r2', 'image/webp'))
  })

  test('ignores the query string in the edge cache key', async () => {
    edge.set(`${ORIGIN}/github.com`, stored('edge', 'image/png'))
    expect((await request('/github.com?v=2')).body).toBe('edge')
  })

  test('serves the fallback SVG without storing it in R2', async () => {
    provider = () => new Response(null, { status: 404 })
    const { response, body } = await request('/missing.example')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/svg+xml')
    expect(body).toStartWith('<svg')
    expect(providerCalls).toHaveLength(2)
    expect(r2.size).toBe(0)
    expect(edge.has(`${ORIGIN}/missing.example`)).toBe(true)
  })

  test.each([
    ['/github.com', 'github.com'],
    ['/GitHub.com', 'github.com'],
    ['/github.com/pug-sh/favicons', 'github.com'],
    ['/https://github.com/pug-sh', 'github.com'],
    ['/http://github.com:8080/', 'github.com'],
    ['/https%3A%2F%2Fgithub.com%2Fpug-sh', 'github.com'],
    ['/münchen.de', 'xn--mnchen-3ya.de'],
  ])('reads the domain from %s', async (path, domain) => {
    await request(path)
    expect([...r2.keys()]).toEqual([domain])
  })

  test.each(['/%20', '/https://', '/exa%20mple.com'])('rejects %s', async (path) => {
    const { response, body } = await request(path)
    expect(response.status).toBe(400)
    expect(body).toBe('Invalid domain')
    expect(providerCalls).toEqual([])
  })
})

describe('HEAD /:domain', () => {
  test('answers with headers only', async () => {
    const { response, body } = await request('/github.com', { method: 'HEAD' })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(body).toBe('')
    expect(r2.get('github.com')).toEqual(stored('icon', 'image/png'))
  })

  test('fills the edge cache and is served from it', async () => {
    provider = () => new Response(null, { status: 404 })
    const { background } = await request('/missing.example', { method: 'HEAD' })
    expect(background.map((result) => result.status)).toEqual(['fulfilled'])
    expect(edge.has(`${ORIGIN}/missing.example`)).toBe(true)

    providerCalls = []
    const { response } = await request('/missing.example', { method: 'HEAD' })
    expect(response.headers.get('content-type')).toBe('image/svg+xml')
    expect(providerCalls).toEqual([])
  })
})

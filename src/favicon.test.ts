import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createFaviconFinder } from './favicon'

const GOOGLE = 'https://www.google.com/s2/favicons?sz=64&domain=https://example.com'
const DUCKDUCKGO = 'https://icons.duckduckgo.com/ip3/example.com.ico'

const consoleError = spyOn(console, 'error').mockImplementation(() => {})
afterEach(() => consoleError.mockClear())

const icon = (body: string, contentType?: string) =>
  new Response(new TextEncoder().encode(body), {
    headers: contentType ? { 'content-type': contentType } : {},
  })

function setup(responses: Record<string, () => Response>) {
  const calls: string[] = []
  const find = createFaviconFinder((async (url: string) => {
    calls.push(url)
    return responses[url]()
  }) as unknown as typeof fetch)
  return { calls, find }
}

const text = (data?: ArrayBuffer) => new TextDecoder().decode(data)

describe('createFaviconFinder', () => {
  test('uses Google without asking DuckDuckGo', async () => {
    const { calls, find } = setup({ [GOOGLE]: () => icon('google', 'image/png') })
    const result = await find('example.com')
    expect(text(result?.data)).toBe('google')
    expect(result?.contentType).toBe('image/png')
    expect(calls).toEqual([GOOGLE])
  })

  test.each([
    ['returns an error status', () => new Response('nope', { status: 404 })],
    ['returns an empty body', () => new Response('')],
    ['throws', () => { throw new Error('network down') }],
  ])('falls back to DuckDuckGo when Google %s', async (_, google) => {
    const { calls, find } = setup({ [GOOGLE]: google, [DUCKDUCKGO]: () => icon('ddg', 'image/x-icon') })
    expect(text((await find('example.com'))?.data)).toBe('ddg')
    expect(calls).toEqual([GOOGLE, DUCKDUCKGO])
  })

  test('returns null when both providers fail', async () => {
    const fail = () => new Response(null, { status: 500 })
    const { find } = setup({ [GOOGLE]: fail, [DUCKDUCKGO]: fail })
    expect(await find('example.com')).toBeNull()
  })

  test('strips content type parameters', async () => {
    const { find } = setup({ [GOOGLE]: () => icon('x', 'image/svg+xml; charset=utf-8') })
    expect((await find('example.com'))?.contentType).toBe('image/svg+xml')
  })

  test('defaults the content type', async () => {
    const { find } = setup({ [GOOGLE]: () => icon('x') })
    expect((await find('example.com'))?.contentType).toBe('image/x-icon')
  })
})

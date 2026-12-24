import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { PolzaCatalogStore } from '../src/catalog.ts'
import { parsePolzaCatalogEntry } from '../src/contract.ts'
import { PolzaEndpoints } from '../src/endpoints.ts'
import { PolzaApi } from '../src/http-api.ts'
import { PolzaIconStore } from '../src/icons.ts'
import { PING_TTL_MS, pingProvider } from '../src/ping.ts'
import { PrefsStore } from '../src/prefs.ts'
import { SpendLedger } from '../src/spend.ts'
import { WhitelistStore } from '../src/whitelist.ts'

const baseUrl = 'http://127.0.0.1:1234'
const model = 'vendor/model'
const otherModel = 'vendor/image'
const localKey = 'pza_synthetic_key'
const priced = {
  pricing: { currency: 'RUB', prompt_per_million: 10, completion_per_million: 20 },
  reasoning: { supported_efforts: ['none', 'low'] },
}
const routes = [
  ...['alpha', 'beta', 'gamma', 'delta'].map(name => ({ ...priced, name })),
  { ...priced, name: 'flat', pricing: { ...priced.pricing, per_request: 1 } },
  { ...priced, name: 'mandatory', reasoning: { mandatory: true, supported_efforts: ['none', 'low'] } },
  { ...priced, name: 'partial', pricing: { prompt_per_million: 5 } },
]
const completion = () => Response.json({ choices: [{ message: { role: 'assistant', content: 'pong' } }] })
const dirs: string[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function fixture(inference: typeof fetch) {
  const dir = await mkdtemp(join(tmpdir(), 'polza-check-fixture-'))
  dirs.push(dir)
  vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    if (path === '/v1/models/' + model) return Response.json({ data: { providers: routes } })
    if (path === '/v1/chat/completions') return inference(input, init)
    throw new Error('Unexpected fixture endpoint')
  })
  const catalog = new PolzaCatalogStore({
    baseUrl, ttlMs: 1_000_000,
    load: async () => [parsePolzaCatalogEntry({
      id: model,
      architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
    })!, parsePolzaCatalogEntry({
      id: otherModel,
      architecture: { input_modalities: ['text'], output_modalities: ['image'] },
    })!],
    onChange: () => {},
  })
  const prefs = new PrefsStore(join(dir, 'settings.json'))
  const api = new PolzaApi({
    baseUrl, endpoints: new PolzaEndpoints(baseUrl),
    currentKey: async () => localKey, saveKey: async () => {}, removeKey: async () => {},
    catalog, prefs, whitelist: new WhitelistStore(join(dir, 'models.json'), () => [], () => {}),
    icons: new PolzaIconStore(dir), spend: new SpendLedger(join(dir, 'spend.json'), () => {}),
    update: () => ({ status: 'idle' }), checkUpdates: async () => {}, log: () => {},
  })
  const call = (endpoint: string, body?: unknown, signal?: AbortSignal) => {
    const url = new URL(baseUrl + '/api/polza/' + endpoint)
    const route = api.routes().find(entry => entry.path === url.pathname)
    if (route === undefined) throw new Error('Missing fixture route')
    return route.fetch(new Request(url, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    }))
  }
  const ping = (provider: string, extra: Record<string, unknown> = {}, signal?: AbortSignal) =>
    call('ping', { model, provider, timeoutSec: 10, ...extra }, signal)
  return { call, ping }
}

it('exposes only eligible providers and rejects invalid probes before requesting inference', async () => {
  const inference = vi.fn(async () => completion())
  const { call, ping } = await fixture(inference)
  const details = await call('model-providers?model=' + model)
  await expect(details.json()).resolves.toMatchObject({ pingProviders: ['alpha', 'beta', 'gamma', 'delta'] })
  const failures = await Promise.all([
    ping('unknown'), ping('flat'), ping('mandatory'), ping('partial'),
    ping('alpha', { model: otherModel }), ping('alpha', { timeoutSec: 1.5 }),
  ])
  expect(failures.map(response => response.status)).toEqual([400, 400, 400, 400, 400, 400])
  expect(inference).not.toHaveBeenCalled()
})

it('uses one pinned request per uncached check and respects timeout, TTL and manual refresh', async () => {
  const now = vi.spyOn(Date, 'now')
  now.mockReturnValue(50_000)
  const inference = vi.fn<typeof fetch>(async () => completion())
  const { ping } = await fixture(inference)
  expect(await (await ping('alpha')).json()).toMatchObject({ provider: 'alpha', verdict: 'fast' })
  expect((await ping('alpha')).status).toBe(200)
  expect(inference).toHaveBeenCalledTimes(1)
  expect(inference.mock.calls[0]?.[0]).toBe(baseUrl + '/v1/chat/completions')
  const request = inference.mock.calls[0]?.[1]
  expect(request?.redirect).toBe('error')
  expect(JSON.parse(String(request?.body))).toEqual({
    model, provider: { only: ['alpha'], allow_fallbacks: false }, max_tokens: 4, stream: false,
    reasoning: { effort: 'none' }, messages: [{ role: 'user', content: 'ping' }],
  })
  await ping('alpha', { timeoutSec: 5 })
  await ping('alpha', { refresh: true })
  now.mockReturnValue(50_000 + PING_TTL_MS + 1)
  await ping('alpha')
  expect(inference).toHaveBeenCalledTimes(4)
})

it('limits concurrent probes, prevents duplicate charges, and releases an aborted slot', async () => {
  const requests: { finish: () => void; signal?: AbortSignal }[] = []
  const inference = vi.fn<typeof fetch>(async (_url, init) => new Promise<Response>((resolve, reject) => {
    requests.push({ finish: () => resolve(completion()), signal: init?.signal ?? undefined })
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
  }))
  const { ping } = await fixture(inference)
  const abort = new AbortController()
  const active = [ping('alpha', {}, abort.signal), ping('beta'), ping('gamma')]
  await vi.waitFor(() => expect(requests).toHaveLength(3))
  expect((await ping('alpha', { timeoutSec: 1 })).status).toBe(400)
  expect((await ping('delta')).status).toBe(400)
  expect(inference).toHaveBeenCalledTimes(3)
  abort.abort()
  expect((await active[0])?.status).toBe(400)
  expect(requests[0]?.signal?.aborted).toBe(true)
  const next = ping('delta')
  await vi.waitFor(() => expect(requests).toHaveLength(4))
  requests.slice(1).forEach(request => request.finish())
  expect((await Promise.all([...active.slice(1), next])).every(response => response.status === 200)).toBe(true)
})

it('does not mark malformed or oversized replies as healthy and does not retry HTTP failures', async () => {
  const controller = new AbortController()
  const options = { baseUrl, apiKey: localKey, model, provider: 'alpha', timeoutSec: 10, signal: controller.signal }
  const calls = vi.fn<typeof fetch>()
  calls.mockResolvedValueOnce(Response.json({ choices: [] }))
  calls.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'x'.repeat(70_000) } }] }))
  calls.mockResolvedValueOnce(Response.json({ error: 'fixture failure' }, { status: 400 }))
  for (let index = 0; index < 3; index++) {
    await expect(pingProvider({ ...options, fetchImpl: calls })).resolves.toMatchObject({ verdict: 'dead' })
  }
  expect(calls).toHaveBeenCalledTimes(3)
})

it('adds multiple responders without overwriting a manually pinned route', async () => {
  const { call } = await fixture(vi.fn(async () => completion()))
  const path = 'model-providers?model=' + model
  await call(path, { providers: ['gamma'] })
  const writes = await Promise.all([call(path, { add: 'alpha' }), call(path, { add: 'beta' })])
  expect(writes.map(response => response.status)).toEqual([200, 200])
  const final = await call(path, { add: 'alpha' })
  await expect(final.json()).resolves.toMatchObject({ prefs: { modelProviders: { [model]: ['gamma', 'alpha', 'beta'] } } })
})

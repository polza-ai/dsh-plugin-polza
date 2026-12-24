// Расход сессии в ₽ и доля кэша — плашка в ряду под полем ввода (conversation.composer.dock).
import { useEffect, useRef, useState } from 'react'
import { formatRub } from './api.ts'
import type { PolzaStore, SpendView } from './api.ts'
import { PolzaMark } from './brand.tsx'
import type { T } from './locale.ts'

const POLL_MS = 3_000

function percent(rate: number | null): string {
  return rate === null ? '—' : `${Math.round(rate * 100)}%`
}

function tokens(n: number): string {
  return n.toLocaleString('ru-RU')
}

function compact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace('.', ',')}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace('.', ',')}K`
  return String(n)
}

function ModelGroup({ id, totals, providers, t }: {
  id: string
  totals: { calls: number; rub: number }
  providers: [string, { calls: number; rub: number }][]
  t: T
}) {
  const known = providers.reduce((total, [, provider]) => ({ calls: total.calls + provider.calls, rub: total.rub + provider.rub }), { calls: 0, rub: 0 })
  const unknown = { calls: totals.calls - known.calls, rub: Math.max(0, totals.rub - known.rub) }
  const rows = unknown.calls > 0 ? [...providers, ['—', unknown] as const] : providers
  return <div className="pz-spend-group">
    <div className="pz-spend-model-title pz-ellipsis">{id}:</div>
    {rows.map(([provider, p]) =>
      <div key={provider} className="pz-row pz-spend-provider">
        <span className="pz-grow pz-ellipsis">{provider}</span><span>{p.calls} {t('spendCallsShort')}</span><b>{formatRub(p.rub)}</b>
      </div>)}
  </div>
}

export function SpendPill({ t, store, sessionId }: { t: T; store: PolzaStore; sessionId?: string }) {
  const [snapshot, setSnapshot] = useState<{ sessionId: string; spend: SpendView | null } | null>(null)
  const [resetError, setResetError] = useState(false)
  const [resetting, setResetting] = useState(false)
  const readVersion = useRef(0)
  const spend = snapshot?.sessionId === sessionId ? snapshot?.spend ?? null : null
  useEffect(() => {
    if (sessionId === undefined) return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      const version = readVersion.current
      try {
        const next = await store.spend(sessionId)
        if (alive && readVersion.current === version) setSnapshot({ sessionId, spend: next })
      } catch { /* сеть — попробуем позже */ }
      if (alive) timer = setTimeout(() => { void tick() }, document.hidden ? POLL_MS * 5 : POLL_MS)
    }
    void tick()
    return () => { alive = false; clearTimeout(timer) }
  }, [sessionId, store])
  if (spend === null || spend.calls === 0) return null
  const rate = spend.cacheHitRate
  const lowCache = rate !== null && spend.calls > 2 && rate < 0.3
  const byModel = spend.modelProviders ?? {}
  // Группы берём из modelProviders: именно туда пишется точный endpointSlug.
  // models может отсутствовать в старых записях — низ плашки всё равно должен считаться.
  const modelIds = [...new Set([...Object.keys(spend.models ?? {}), ...Object.keys(byModel)])]
  const models = modelIds
    .map(id => [id, spend.models?.[id] ?? { calls: 0, rub: 0 }] as const)
    .sort((a, b) => b[1].rub - a[1].rub)
  const reasoning = spend.last?.reasoning === undefined ? '—' : tokens(spend.last.reasoning)
  const last = spend.last
  const lastRate = last === undefined ? null
    : last.cacheRead + last.input + last.cacheWrite > 0 ? last.cacheRead / (last.cacheRead + last.input + last.cacheWrite) : null
  const volume = spend.tokens.input + spend.tokens.cacheRead + spend.tokens.cacheWrite + spend.tokens.output
  const catalogModel = spend.lastModel ?? models[0]?.[0]
  const catalogUrl = catalogModel === undefined
    ? 'https://polza.ai/dashboard/models'
    : `https://polza.ai/dashboard/models/${catalogModel.split('/').map(encodeURIComponent).join('/')}`
  const reset = async () => {
    if (sessionId === undefined || resetting || !window.confirm(t('spendResetConfirm'))) return
    setResetting(true)
    setResetError(false)
    readVersion.current += 1
    try {
      await store.resetSpend(sessionId)
      readVersion.current += 1
      const version = readVersion.current
      const next = await store.spend(sessionId)
      if (version === readVersion.current) setSnapshot(current => current?.sessionId === sessionId ? { sessionId, spend: next } : current)
    } catch { setResetError(true) }
    finally { setResetting(false) }
  }
  const content = (
    <div className="pz-spend-card">
      <div className="pz-spend-title">{t('spendLastTitle')}</div>
      <div className="pz-spend-grid">
        <span>{t('spendProvider')}</span><b className="pz-ellipsis">{spend.lastProvider ?? '—'}</b>
        <span>{t('spendInput')}</span><b>{last === undefined ? '—' : tokens(last.input)}</b>
        <span>{t('spendCacheRead')}</span><b>{last === undefined ? '—' : tokens(last.cacheRead)}</b>
        <span>{t('spendCacheWrite')}</span><b>{last === undefined ? '—' : tokens(last.cacheWrite)}</b>
        <span>{t('spendOutput')}</span><b>{last === undefined ? '—' : tokens(last.output)}</b>
        <span>{t('spendReasoning')}</span><b>{reasoning}</b>
        <span>{t('spendCache')}</span><b>{percent(lastRate)}</b>
        <span>{t('spendLastCost')}</span><b>{last?.unpriced ? '—' : `≈ ${formatRub(spend.lastRub)}`}</b>
      </div>
      <div className="pz-spend-divider" />
      <div className="pz-spend-title">{t('spendSessionTitle')}</div>
      <div className="pz-spend-grid">
        <span>{t('spendCalls')}</span><b>{spend.calls}</b>
        <span>{t('spendVolume')}</span><b>{compact(volume)} {t('spendTokensUnit')}</b>
        <span>{t('spendSession')}</span><b>≈ {formatRub(spend.rub)}</b>
      </div>
      {models.length > 0
        ? <div className="pz-spend-models">{models.map(([id, totals]) => {
          const providers = Object.entries(byModel[id] ?? {}).sort((a, b) => b[1].calls - a[1].calls)
          return <ModelGroup key={id} id={id} totals={totals} providers={providers} t={t} />
        })}</div>
        : null}
      {spend.unpriced > 0 && <div className="pz-muted">{t('spendUnpriced').replace('{count}', String(spend.unpriced))}</div>}
      {lowCache ? <div className="pz-warn">{t('spendLowCache')}</div> : null}
      <div className="pz-dim">
        <div>{t('spendNote')}<a href={catalogUrl} target="_blank" rel="noopener noreferrer">{t('spendCatalog')}</a>.</div>
        <div>{t('spendNoteTail')}<a href="https://polza.ai/dashboard" target="_blank" rel="noopener noreferrer">{t('spendDashboard')}</a>.</div>
      </div>
      {resetError && <span className="pz-error" role="alert">{t('spendResetError')}</span>}
      <button type="button" disabled={resetting} className="pz-reset" onClick={() => { void reset() }}>{t('spendReset')}</button>
    </div>
  )
  return (
    <span className="pz-pop-anchor" tabIndex={0}>
      <span className={`pz-pill${lowCache ? ' warn' : ''}`}>
        <PolzaMark size={13} />
        ≈ {formatRub(spend.rub)}
      </span>
      <span className="pz-pop" role="tooltip">{content}</span>
    </span>
  )
}

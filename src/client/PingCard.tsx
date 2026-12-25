import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { PING_CONCURRENCY, PING_DEFAULT_TIMEOUT_SEC, PING_MAX_TARGETS, validPingTimeout } from '../ping.ts'
import type { PingResult } from '../ping.ts'
import type { CatalogRow, PolzaStore } from './api.ts'
import type { T } from './locale.ts'

export function PingCard({ t, store, models }: { t: T; store: PolzaStore; models: string[] }) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const savedTimeout = snapshot.state?.prefs.pingTimeoutSec ?? PING_DEFAULT_TIMEOUT_SEC
  const [timeout, setTimeout] = useState(String(savedTimeout))
  const [catalog, setCatalog] = useState<CatalogRow[]>([])
  const [model, setModel] = useState('')
  const [providers, setProviders] = useState<string[]>([])
  const [selected, setSelected] = useState<string[]>([])
  const [results, setResults] = useState<PingResult[]>([])
  const [progress, setProgress] = useState(0)
  const [busy, setBusy] = useState(false)
  const [saving, setSaving] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const running = useRef<AbortController | null>(null)

  useEffect(() => { setTimeout(String(savedTimeout)) }, [savedTimeout])
  useEffect(() => {
    let active = true
    void store.catalog().then(rows => { if (active) setCatalog(rows) }, () => { if (active) setError(true) })
    return () => { active = false; running.current?.abort() }
  }, [store])

  const selectedModel = catalog.find(row => row.id === model && models.includes(row.id))
  const eligible = selectedModel?.pingText === true
  useEffect(() => {
    setProviders([])
    setSelected([])
    setResults([])
    setProgress(0)
    if (!eligible) return
    setError(false)
    setLoading(true)
    let active = true
    void store.modelProviders(model).then(
      data => { if (active) setProviders(data.pingProviders?.toSorted((a, b) => a.localeCompare(b)) ?? []) },
      () => { if (active) setError(true) },
    ).finally(() => { if (active) setLoading(false) })
    return () => { active = false; running.current?.abort() }
  }, [store, model, eligible])

  const timeoutSec = Number(timeout)
  const canRun = eligible && !loading && selected.length > 0 && validPingTimeout(timeoutSec)
  const pinned = snapshot.state?.prefs.modelProviders[model] ?? []
  const responders = results.filter(row => row.verdict !== 'dead').toSorted((a, b) => a.ms - b.ms)
  const finished = results.length > 0 && results.length === selected.length

  async function run(refresh: boolean): Promise<void> {
    if (running.current !== null || !canRun || saving) return
    if (!window.confirm(t('pingConfirm').replace('{count}', String(selected.length)))) return
    const controller = new AbortController()
    running.current = controller
    setBusy(true)
    setResults([])
    setProgress(0)
    setError(false)
    try {
      for (let index = 0; index < selected.length && !controller.signal.aborted; index += PING_CONCURRENCY) {
        await Promise.all(selected.slice(index, index + PING_CONCURRENCY).map(async provider => {
          try {
            const result = await store.ping(model, provider, refresh, timeoutSec, controller.signal)
            if (!controller.signal.aborted) setResults(current => [...current, result])
          } catch {
            if (!controller.signal.aborted) setError(true)
          } finally {
            if (!controller.signal.aborted) setProgress(count => count + 1)
          }
        }))
      }
    } finally {
      running.current = null
      setBusy(false)
    }
  }

  async function save(provider?: string): Promise<void> {
    if (saving || busy || !eligible) return
    if (provider === undefined && !window.confirm(t('pingReplacePicker'))) return
    setSaving(true)
    setError(false)
    try {
      if (provider === undefined) await store.saveModelProviders(model, responders.map(row => row.provider))
      else await store.addModelProvider(model, provider)
    } catch { setError(true) }
    finally { setSaving(false) }
  }

  return <div className="pz-card">
    <div className="pz-title">{t('pingTitle')}</div>
    <div className="pz-row">
      <select className="pz-select" aria-label={t('pingModel')} value={model} disabled={busy || saving}
        onChange={event => { setError(false); setLoading(false); setProviders([]); setSelected([]); setResults([]); setModel(event.currentTarget.value) }}>
        <option value="">{t('pingChooseModel')}</option>
        {catalog.filter(row => models.includes(row.id)).map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select>
      <label>{t('pingTimeout')} <input className="pz-select pz-ping-timeout" type="number" min={1} max={120} value={timeout} disabled={busy}
        onChange={event => setTimeout(event.currentTarget.value)}
        onBlur={() => {
          if (validPingTimeout(timeoutSec) && timeoutSec !== savedTimeout) {
            void store.savePrefs({ pingTimeoutSec: timeoutSec }).catch(() => setError(true))
          }
        }} /> {t('pingSeconds')}</label>
    </div>
    {model !== '' && (!eligible || (!loading && providers.length === 0)) && <div className="pz-muted">{t('pingBlocked')}</div>}
    {loading && <div role="status">{t('pingLoading')}</div>}
    {eligible && providers.length > PING_MAX_TARGETS && <div className="pz-muted">{t('pingLimit').replace('{count}', String(PING_MAX_TARGETS))}</div>}
    {eligible && providers.length > 0 && <div className="pz-ping-names">
      {providers.map(provider => <label key={provider} className="pz-ping-name">
        <input type="checkbox" checked={selected.includes(provider)}
          disabled={busy || saving || (selected.length >= PING_MAX_TARGETS && !selected.includes(provider))}
          onChange={event => {
            setResults([])
            setSelected(event.currentTarget.checked ? [...selected, provider] : selected.filter(name => name !== provider))
          }} />
        {provider}{pinned.includes(provider) && <b title={t('pingInPicker')}> ✓</b>}
      </label>)}
    </div>}
    <div className="pz-row">
      {busy
        ? <Button variant="outline" onClick={() => running.current?.abort()}>{t('pingStop')}</Button>
        : <Button variant="outline" disabled={!canRun || saving} onClick={() => { void run(false) }}>{t('pingRun')}</Button>}
      {!busy && results.length > 0 && <Button variant="ghost" disabled={!canRun || saving} onClick={() => { void run(true) }}>{t('pingRefresh')}</Button>}
    </div>
    {busy && <div role="status">{t('pingProgress').replace('{done}', String(progress)).replace('{total}', String(selected.length))}</div>}
    {error && <div className="pz-error" role="alert">{t('pingError')}</div>}
    {results.toSorted((a, b) => a.ms - b.ms).map(row => <div className="pz-row" key={row.provider}>
      <span className={`pz-ping-dot ${row.verdict}`} aria-hidden="true" />
      <span>{row.provider} · {row.ms} ms · {t(row.verdict === 'fast' ? 'pingFast' : row.verdict === 'slow' ? 'pingSlow' : 'pingDead')}</span>
      {row.verdict !== 'dead' && <Button variant="ghost" disabled={pinned.includes(row.provider) || busy || saving}
        onClick={() => { void save(row.provider) }}>{t(pinned.includes(row.provider) ? 'pingInPicker' : 'pingAddToPicker')}</Button>}
    </div>)}
    {!busy && finished && responders.length > 0 && <Button variant="ghost" disabled={saving} onClick={() => { void save() }}>{t('pingReplacePicker')}</Button>}
  </div>
}

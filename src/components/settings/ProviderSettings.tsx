import { useEffect, useRef, useState } from 'react'
import { createId } from '../../utils/id.js'
import { API_ORIGIN, listModels, SEARCH_TOOL } from '../../services/api/client.js'
import {
  anthropicReasoningParams,
  normalizeProviderReasoning,
  providerReasoningOptions,
  DEEPSEEK_PROVIDER_ID,
  removeProvider,
  saveProvider,
  setActiveProvider,
  setDeepseekModels,
  setProviderModel,
  useSettings,
  type LlmProvider,
  type ProviderKind,
} from '../../services/settings.js'
import { useTranslate } from '../../i18n/index.js'
import { Button } from '../base/Button.js'
import styles from './ProviderSettings.module.css'

const defaultUrl = (kind: ProviderKind) =>
  kind === 'anthropic' ? 'https://api.anthropic.com/v1' : 'https://api.openai.com/v1'

type Draft = Pick<
  LlmProvider,
  'kind' | 'name' | 'baseUrl' | 'model' | 'apiMode' | 'reasoning' | 'webSearch'
> & { apiKey: string }
const newDraft = (kind: ProviderKind = 'openai'): Draft => ({
  kind,
  name: kind === 'openai' ? 'OpenAI' : 'Anthropic',
  baseUrl: defaultUrl(kind),
  apiKey: '',
  model: '',
  apiMode: 'chat',
  reasoning: 'off',
  webSearch: false,
})

const normalizeBaseUrl = (value: string): string | null => {
  try {
    const url = new URL(value.trim())
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return null
    }
    return url.toString().replace(/\/+$/, '')
  } catch {
    return null
  }
}

export const ProviderSettings = () => {
  const t = useTranslate()
  const { apiKey, providers, activeProviderId, deepseekModel, deepseekModels } = useSettings()
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState<Draft>(newDraft())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const editorRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (editingId) {
      editorRef.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [editingId])
  const active = providers.find((item) => item.id === activeProviderId)
  const model = active?.model ?? deepseekModel
  const models =
    active?.models ??
    (deepseekModels.length ? deepseekModels : ['deepseek-flash', 'deepseek-v4-pro'])

  const edit = (provider?: LlmProvider) => {
    setEditingId(provider?.id ?? 'new')
    setDraft(
      provider
        ? {
            kind: provider.kind,
            name: provider.name,
            baseUrl: provider.baseUrl,
            apiKey: '',
            model: provider.model,
            apiMode: provider.apiMode ?? 'chat',
            reasoning: normalizeProviderReasoning(provider.kind, provider.reasoning),
            webSearch: provider.webSearch ?? false,
          }
        : newDraft()
    )
    setError('')
  }

  const refresh = async () => {
    if (busy) {
      return
    }
    const key = active?.apiKey ?? apiKey
    if (!key) {
      setError(t('providerKeyRequired'))
      return
    }
    setBusy(true)
    setError('')
    try {
      const result = await listModels(
        active?.kind ?? 'deepseek',
        active?.baseUrl ?? API_ORIGIN,
        key
      )
      if (active) {
        saveProvider({ ...active, models: result, model: active.model || result[0] || '' })
      } else {
        setDeepseekModels(result)
      }
    } catch (cause) {
      setError(
        t('providerModelsFailed', {
          message: cause instanceof Error ? cause.message : String(cause),
        })
      )
    } finally {
      setBusy(false)
    }
  }

  const save = async () => {
    if (busy) {
      return
    }
    const baseUrl = normalizeBaseUrl(draft.baseUrl)
    const previous = providers.find((item) => item.id === editingId)
    const key = draft.apiKey.trim() || previous?.apiKey || ''
    if (!draft.name.trim() || !baseUrl || !key) {
      setError(t('providerInvalidConfig'))
      return
    }
    setBusy(true)
    setError('')
    const provider: LlmProvider = {
      id: previous?.id ?? createId(),
      kind: draft.kind,
      name: draft.name.trim(),
      baseUrl,
      apiKey: key,
      models: previous?.kind === draft.kind && previous.baseUrl === baseUrl ? previous.models : [],
      model: draft.model.trim(),
      apiMode: draft.apiMode,
      reasoning: draft.reasoning,
      thinkingEnabled: true,
      webSearch: draft.webSearch,
    }
    try {
      const models = await listModels(provider.kind, provider.baseUrl, key)
      provider.models = models
      provider.model ||= models[0] || ''
    } catch (cause) {
      setError(
        t('providerModelsFailed', {
          message: cause instanceof Error ? cause.message : String(cause),
        })
      )
    } finally {
      saveProvider(provider)
      setActiveProvider(provider.id)
      setEditingId(null)
      setBusy(false)
    }
  }

  return (
    <div className={styles.root}>
      <div className={styles.heading}>{t('providerHeading')}</div>
      <div className={styles.list}>
        <div className={styles.providerRow}>
          <button
            type="button"
            className={styles.providerChoice}
            aria-pressed={activeProviderId === DEEPSEEK_PROVIDER_ID}
            onClick={() => {
              setActiveProvider(DEEPSEEK_PROVIDER_ID)
              setError('')
            }}
          >
            <span className={styles.radio} />
            DeepSeek
          </button>
        </div>
        {providers.map((provider) => (
          <div className={styles.providerRow} key={provider.id}>
            <button
              type="button"
              className={styles.providerChoice}
              aria-pressed={activeProviderId === provider.id}
              onClick={() => {
                setActiveProvider(provider.id)
                setError('')
              }}
            >
              <span className={styles.radio} />
              <span className={styles.providerName}>
                {provider.name}
                <small>{provider.kind === 'openai' ? 'OpenAI' : 'Anthropic'}</small>
              </span>
            </button>
            <button type="button" className={styles.textButton} onClick={() => edit(provider)}>
              {t('providerEdit')}
            </button>
            <button
              type="button"
              className={styles.textButton}
              onClick={() => {
                if (deletingId === provider.id) {
                  removeProvider(provider.id)
                  setDeletingId(null)
                } else {
                  setDeletingId(provider.id)
                }
              }}
            >
              {deletingId === provider.id ? t('providerConfirmDelete') : t('delete')}
            </button>
            {deletingId === provider.id ? (
              <button
                type="button"
                className={styles.textButton}
                onClick={() => setDeletingId(null)}
              >
                {t('cancel')}
              </button>
            ) : null}
          </div>
        ))}
      </div>
      <Button variant="outlined" size="m" onClick={() => edit()}>
        {t('providerAdd')}
      </Button>

      <div className={styles.modelSection}>
        <label className={styles.heading} htmlFor="active-provider-model">
          {t('providerModel')}
        </label>
        <div className={styles.modelRow}>
          <input
            id="active-provider-model"
            list="provider-model-options"
            value={model}
            onChange={(event) => setProviderModel(activeProviderId, event.target.value)}
            placeholder={t('providerModelPlaceholder')}
            spellCheck={false}
          />
          <datalist id="provider-model-options">
            {models.map((item) => (
              <option key={item} value={item} />
            ))}
          </datalist>
          <Button variant="outlined" size="m" disabled={busy} onClick={() => void refresh()}>
            {busy ? t('providerRefreshing') : t('providerRefresh')}
          </Button>
        </div>
        <p className={styles.hint}>{t('providerModelHint')}</p>
      </div>
      {active && !active.model ? <p className={styles.error}>{t('providerChooseModel')}</p> : null}
      {error && !editingId ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}

      {editingId ? (
        <div ref={editorRef} className={styles.editor}>
          <div className={styles.heading}>
            {editingId === 'new' ? t('providerAdd') : t('providerEdit')}
          </div>
          <label>
            {t('providerType')}
            <select
              value={draft.kind}
              onChange={(event) => {
                const kind = event.target.value as ProviderKind
                setDraft((current) => ({
                  ...current,
                  kind,
                  baseUrl: defaultUrl(kind),
                  model: '',
                  reasoning: 'off',
                  apiMode: 'chat',
                  webSearch: false,
                }))
              }}
            >
              <option value="openai">OpenAI / OpenAI compatible</option>
              <option value="anthropic">Anthropic / Anthropic compatible</option>
            </select>
          </label>
          <label>
            {t('providerName')}
            <input
              value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
          </label>
          <label>
            {t('providerBaseUrl')}
            <input
              type="url"
              value={draft.baseUrl}
              onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })}
              spellCheck={false}
            />
          </label>
          <label>
            {t('providerApiKey')}
            <input
              type="password"
              value={draft.apiKey}
              onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })}
              placeholder={editingId === 'new' ? t('apiKeyPlaceholder') : t('providerKeepKey')}
              autoComplete="new-password"
            />
          </label>
          <label>
            {t('providerModel')}
            <input
              value={draft.model}
              onChange={(event) => setDraft({ ...draft, model: event.target.value })}
              placeholder={t('providerModelOptional')}
              spellCheck={false}
            />
          </label>
          {draft.kind === 'openai' ? (
            <label>
              {t('providerApiMode')}
              <select
                value={draft.apiMode}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    apiMode: event.target.value as 'chat' | 'responses',
                    webSearch: false,
                  })
                }
              >
                <option value="chat">Chat Completions</option>
                <option value="responses">Responses API</option>
              </select>
            </label>
          ) : null}
          <label>
            {t('providerReasoning')}
            <select
              value={draft.reasoning}
              onChange={(event) => setDraft({ ...draft, reasoning: event.target.value })}
            >
              <option value="off">{t('providerReasoningOff')}</option>
              {providerReasoningOptions(draft.kind).map(({ value, label }) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className={styles.checkLabel}>
            <input
              type="checkbox"
              checked={draft.webSearch ?? false}
              disabled={draft.kind === 'openai' && draft.apiMode !== 'responses'}
              onChange={(event) => setDraft({ ...draft, webSearch: event.target.checked })}
            />
            {t('providerWebSearch')}
          </label>
          <p className={styles.hint}>{t('providerCapabilityHint')}</p>
          <div className={styles.rawConfig}>
            <div>{t('providerRawConfig')}</div>
            <code>
              {JSON.stringify(
                draft.kind === 'anthropic'
                  ? {
                      ...(draft.reasoning !== 'off'
                        ? anthropicReasoningParams(draft.reasoning ?? 'adaptive:high')
                        : {}),
                      ...(draft.webSearch ? { tools: [SEARCH_TOOL] } : {}),
                    }
                  : draft.apiMode === 'responses'
                    ? {
                        ...(draft.reasoning !== 'off'
                          ? { reasoning: { effort: draft.reasoning } }
                          : {}),
                        ...(draft.webSearch ? { tools: [{ type: 'web_search' }] } : {}),
                      }
                    : {
                        ...(draft.reasoning !== 'off' ? { reasoning_effort: draft.reasoning } : {}),
                      },
                null,
                2
              )}
            </code>
          </div>
          <div className={styles.actions}>
            <Button
              variant="outlined"
              size="m"
              disabled={busy}
              onClick={() => {
                setEditingId(null)
                setError('')
              }}
            >
              {t('cancel')}
            </Button>
            <Button size="m" disabled={busy} onClick={() => void save()}>
              {busy ? t('providerRefreshing') : t('confirm')}
            </Button>
          </div>
          {error ? (
            <p className={styles.error} role="alert">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

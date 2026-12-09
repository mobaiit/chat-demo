import { create } from 'zustand'
import type { TtsVoice } from './api/speech.js'
import { normalizeLocation, type UserLocation } from './location.js'

export type Locale = 'zh-CN' | 'en-US'

/** 主题偏好；默认跟随系统 */
export type ThemePreference = 'light' | 'dark' | 'system'

export type ProviderKind = 'openai' | 'anthropic'
export type LlmProvider = {
  id: string
  kind: ProviderKind
  name: string
  baseUrl: string
  apiKey: string
  models: string[]
  model: string
  apiMode?: 'chat' | 'responses'
  reasoning?: string
  thinkingEnabled?: boolean
  webSearch?: boolean
}

export const providerReasoningOptions = (kind: ProviderKind) =>
  (kind === 'anthropic'
    ? ['low', 'medium', 'high', 'max']
    : ['low', 'medium', 'high', 'xhigh']
  ).map((level) => ({ value: kind === 'anthropic' ? `adaptive:${level}` : level, label: level }))

export const normalizeProviderReasoning = (kind: ProviderKind, value: unknown): string => {
  if (value === 'off' || typeof value !== 'string') {
    return 'off'
  }
  const level = value.split(':').at(-1)
  return providerReasoningOptions(kind).find((option) => option.label === level)?.value ?? 'off'
}

export const anthropicReasoningParams = (value: string) => {
  return {
    thinking: { type: 'adaptive' },
    output_config: {
      effort: normalizeProviderReasoning('anthropic', value).split(':')[1] || 'high',
    },
  }
}

export const DEEPSEEK_PROVIDER_ID = 'deepseek'
export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-flash'

/** 本机设置，存 localStorage：API Key、语言、主题、位置、朗读音色、深度思考与智能搜索开关、侧边栏收起状态 */
type Settings = {
  apiKey: string | null
  providers: LlmProvider[]
  activeProviderId: string
  deepseekModel: string
  deepseekModels: string[]
  locale: Locale
  themePreference: ThemePreference
  location: UserLocation | null
  ttsVoice: TtsVoice
  thinking: boolean
  search: boolean
  siderCollapsed: boolean
}

const KEYS = {
  apiKey: 'chat-demo:api-key',
  providers: 'chat-demo:llm-providers',
  activeProviderId: 'chat-demo:active-provider',
  deepseekModel: 'chat-demo:deepseek-model',
  deepseekModels: 'chat-demo:deepseek-models',
  locale: 'chat-demo:locale',
  location: 'chat-demo:location',
  themePreference: 'chat-demo:theme-preference',
  ttsVoice: 'chat-demo:tts-voice',
  thinking: 'chat-demo:thinking',
  search: 'chat-demo:search',
  siderCollapsed: 'chat-demo:sider-collapsed',
} as const

const read = (key: string) => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const write = (key: string, value: string | null) => {
  try {
    if (value === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, value)
    }
  } catch {
    // 存储不可用时只在内存中生效
  }
}

/** 位置选择模式跟随浏览器语言，与应用内选择的界面语言无关。 */
export const isChineseBrowser = (): boolean =>
  (typeof navigator === 'undefined' ? 'zh' : navigator.language).toLowerCase().startsWith('zh')

const initialLocale = (): Locale => {
  const saved = read(KEYS.locale)
  if (saved === 'zh-CN' || saved === 'en-US') {
    return saved
  }
  return isChineseBrowser() ? 'zh-CN' : 'en-US'
}

const initialLocation = (): UserLocation | null => {
  try {
    const location = normalizeLocation(JSON.parse(read(KEYS.location) ?? 'null'))
    if (!location) {
      return null
    }
    return isChineseBrowser()
      ? location.region === 'CN' && location.province
        ? location
        : null
      : { region: location.region }
  } catch {
    return null
  }
}

/** 未保存过时跟随系统 */
const initialThemePreference = (): ThemePreference => {
  const saved = read(KEYS.themePreference)
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}

/** 未保存过时使用服务端默认音色 stella（海星） */
const initialTtsVoice = (): TtsVoice => (read(KEYS.ttsVoice) === 'tide' ? 'tide' : 'stella')

const readModels = (value: unknown): string[] =>
  Array.isArray(value)
    ? [
        ...new Set(
          value.filter((item): item is string => typeof item === 'string' && !!item.trim())
        ),
      ]
    : []

const initialProviders = (): LlmProvider[] => {
  try {
    const saved: unknown = JSON.parse(read(KEYS.providers) ?? '[]')
    if (!Array.isArray(saved)) {
      return []
    }
    return saved.flatMap((item): LlmProvider[] => {
      if (
        !item ||
        typeof item !== 'object' ||
        typeof item.id !== 'string' ||
        (item.kind !== 'openai' && item.kind !== 'anthropic') ||
        typeof item.name !== 'string' ||
        typeof item.baseUrl !== 'string' ||
        typeof item.apiKey !== 'string'
      ) {
        return []
      }
      return [
        {
          id: item.id,
          kind: item.kind,
          name: item.name,
          baseUrl: item.baseUrl,
          apiKey: item.apiKey,
          models: readModels(item.models),
          model: typeof item.model === 'string' ? item.model : '',
          apiMode: item.apiMode === 'responses' ? 'responses' : 'chat',
          reasoning: normalizeProviderReasoning(item.kind, item.reasoning),
          thinkingEnabled: item.thinkingEnabled !== false,
          webSearch: item.webSearch === true,
        },
      ]
    })
  } catch {
    return []
  }
}

const providers = initialProviders()
const savedProviderId = read(KEYS.activeProviderId) ?? DEEPSEEK_PROVIDER_ID
const initialDeepseekModels = (() => {
  try {
    return readModels(JSON.parse(read(KEYS.deepseekModels) ?? '[]'))
  } catch {
    return []
  }
})()

export const useSettings = create<Settings>(() => ({
  apiKey: read(KEYS.apiKey),
  providers,
  activeProviderId:
    savedProviderId === DEEPSEEK_PROVIDER_ID ||
    providers.some((item) => item.id === savedProviderId)
      ? savedProviderId
      : DEEPSEEK_PROVIDER_ID,
  deepseekModel: read(KEYS.deepseekModel) || DEFAULT_DEEPSEEK_MODEL,
  deepseekModels: initialDeepseekModels,
  locale: initialLocale(),
  location: initialLocation(),
  themePreference: initialThemePreference(),
  ttsVoice: initialTtsVoice(),
  thinking: read(KEYS.thinking) === 'true',
  search: read(KEYS.search) === 'true',
  siderCollapsed: read(KEYS.siderCollapsed) === 'true',
}))

export const setLocale = (locale: Locale) => {
  write(KEYS.locale, locale)
  useSettings.setState({ locale })
}

export const setLocation = (value: UserLocation | null) => {
  const location = normalizeLocation(value)
  write(KEYS.location, location ? JSON.stringify(location) : null)
  useSettings.setState({ location })
}

export const setThemePreference = (themePreference: ThemePreference) => {
  write(KEYS.themePreference, themePreference)
  useSettings.setState({ themePreference })
}

export const setTtsVoice = (ttsVoice: TtsVoice) => {
  write(KEYS.ttsVoice, ttsVoice)
  useSettings.setState({ ttsVoice })
}

export const setApiKey = (apiKey: string | null) => {
  write(KEYS.apiKey, apiKey)
  useSettings.setState({ apiKey })
}

export const saveProvider = (provider: LlmProvider) => {
  provider = {
    ...provider,
    reasoning: normalizeProviderReasoning(provider.kind, provider.reasoning),
  }
  const current = useSettings.getState().providers
  const providers = current.some((item) => item.id === provider.id)
    ? current.map((item) => (item.id === provider.id ? provider : item))
    : [...current, provider]
  write(KEYS.providers, JSON.stringify(providers))
  useSettings.setState({ providers })
}

export const removeProvider = (id: string) => {
  const providers = useSettings.getState().providers.filter((item) => item.id !== id)
  write(KEYS.providers, JSON.stringify(providers))
  const activeProviderId =
    useSettings.getState().activeProviderId === id
      ? DEEPSEEK_PROVIDER_ID
      : useSettings.getState().activeProviderId
  write(KEYS.activeProviderId, activeProviderId)
  useSettings.setState({ providers, activeProviderId })
}

export const setActiveProvider = (activeProviderId: string) => {
  if (
    activeProviderId !== DEEPSEEK_PROVIDER_ID &&
    !useSettings.getState().providers.some((item) => item.id === activeProviderId)
  ) {
    return
  }
  write(KEYS.activeProviderId, activeProviderId)
  useSettings.setState({ activeProviderId })
}

export const setProviderModel = (id: string, model: string) => {
  if (id === DEEPSEEK_PROVIDER_ID) {
    write(KEYS.deepseekModel, model)
    useSettings.setState({ deepseekModel: model })
    return
  }
  const provider = useSettings.getState().providers.find((item) => item.id === id)
  if (provider) {
    saveProvider({ ...provider, model })
  }
}

export const setDeepseekModels = (models: string[]) => {
  write(KEYS.deepseekModels, JSON.stringify(models))
  useSettings.setState({ deepseekModels: models })
}

export const setThinking = (thinking: boolean) => {
  write(KEYS.thinking, String(thinking))
  useSettings.setState({ thinking })
}

export const setSearch = (search: boolean) => {
  write(KEYS.search, String(search))
  useSettings.setState({ search })
}

export const setSiderCollapsed = (siderCollapsed: boolean) => {
  write(KEYS.siderCollapsed, String(siderCollapsed))
  useSettings.setState({ siderCollapsed })
}

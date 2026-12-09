import clsx from 'clsx'
import { memo, useCallback, useEffect, useRef } from 'react'
import {
  IconGlobeLanguageOutline14,
  IconPaperclipOutline16,
  IconSendOutline16,
  IconStopFill16,
  IconThinkOutline14,
} from '../base/icons.js'
import {
  DEEPSEEK_PROVIDER_ID,
  providerReasoningOptions,
  saveProvider,
  setActiveProvider,
  setProviderModel,
  setSearch,
  setThinking,
  useSettings,
} from '../../services/settings.js'
import { useIsMobile } from '../../app/viewport.js'
import { sendMessage, stopReply, useChatStore } from '../../services/chat/store.js'
import {
  addDraftFiles,
  EMPTY_DRAFT,
  getDraft,
  prepareDraftMessage,
  removeDraftAttachment,
  retryDraftAttachment,
  setDraftText,
  useDrafts,
} from '../../services/chat/drafts.js'
import { stopReadAloud } from '../../services/speech/readAloud.js'
import { IconButton } from '../base/IconButton.js'
import { Tooltip } from '../base/Tooltip.js'
import { ensureApiKey } from '../settings/settingsDialogState.js'
import { DragMask, useFileDrop } from './DragMask.js'
import { showToast } from '../base/toastState.js'
import { ACCEPT, useUploads } from '../../services/attachments.js'
import { providerAccept, validateProviderFiles } from '../../services/chat/providerMessages.js'
import { DraftAttachments } from './DraftAttachments.js'
import { useVoiceInput } from './useVoiceInput.js'
import { VoiceButton } from './VoiceButton.js'
import { Spectrum } from './Spectrum.js'
import { useTranslate } from '../../i18n/index.js'
import styles from './ChatInput.module.css'

/** 输入框：自适应高度的文本框 + 文件 + 深度思考与智能搜索开关 + 语音输入 + 发送 / 停止 */
export const ChatInput = memo(function ChatInput({ sessionId }: { sessionId: string | null }) {
  // 切换目标时释放录音、转写和 DOM 状态；文字与附件由草稿服务保留。
  return <Input key={sessionId === null ? 'new' : `session:${sessionId}`} sessionId={sessionId} />
})

const Input = ({ sessionId }: { sessionId: string | null }) => {
  const t = useTranslate()
  const draft = useDrafts((state) => state.drafts.get(sessionId) ?? EMPTY_DRAFT)
  const { text, attachments } = draft
  const setText = (value: string) => setDraftText(sessionId, value)
  const draftReady = useUploads((state) => prepareDraftMessage(draft, state.tasks) !== null)
  const streaming = useChatStore(
    (state) => sessionId !== null && Object.hasOwn(state.streaming, sessionId)
  )
  const thinking = useSettings((state) => state.thinking)
  const importingHistory = useChatStore((state) => state.importingHistory)
  const isMobile = useIsMobile()
  const search = useSettings((state) => state.search)
  const deepseekActive = useSettings((state) => state.activeProviderId === DEEPSEEK_PROVIDER_ID)
  const activeProviderId = useSettings((state) => state.activeProviderId)
  const providers = useSettings((state) => state.providers)
  const deepseekModel = useSettings((state) => state.deepseekModel)
  const deepseekModels = useSettings((state) => state.deepseekModels)
  const activeProvider = providers.find((item) => item.id === activeProviderId)
  const providerThinking =
    !!activeProvider?.reasoning &&
    activeProvider.reasoning !== 'off' &&
    activeProvider.thinkingEnabled !== false
  const currentModel = activeProvider?.model ?? deepseekModel
  const availableModels =
    activeProvider?.models ??
    (deepseekModels.length ? deepseekModels : ['deepseek-flash', 'deepseek-v4-pro'])
  const modelOptions =
    currentModel && !availableModels.includes(currentModel)
      ? [currentModel, ...availableModels]
      : availableModels
  const fileInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (!deepseekActive) {
      return
    }
    const tasks = useUploads.getState().tasks
    for (const attachment of attachments) {
      if (!tasks[attachment.id]) {
        retryDraftAttachment(sessionId, attachment.id, useSettings.getState().apiKey ?? '')
      }
    }
  }, [attachments, deepseekActive, sessionId])

  const acceptFiles = (files: File[]) => {
    if (!deepseekActive) {
      const error = validateProviderFiles(files)
      if (error) {
        showToast({ key: error, type: 'error' })
        return
      }
    }
    if (files.length === 0 || useChatStore.getState().importingHistory || !ensureApiKey()) {
      return
    }
    const error = addDraftFiles(sessionId, files, useSettings.getState().apiKey ?? '')
    if (error) {
      showToast(error)
    }
  }
  const retryFile = useCallback(
    (id: string) => {
      if (!useChatStore.getState().importingHistory && ensureApiKey()) {
        retryDraftAttachment(sessionId, id, useSettings.getState().apiKey ?? '')
      }
    },
    [sessionId]
  )
  const removeFile = useCallback(
    (id: string) => {
      if (!useChatStore.getState().importingHistory) {
        removeDraftAttachment(sessionId, id)
      }
    },
    [sessionId]
  )
  const dragging = useFileDrop(acceptFiles)

  /** 转写结果插入到光标处，并把光标移到插入内容之后 */
  const voice = useVoiceInput((transcript) => {
    const textarea = textareaRef.current
    const current = getDraft(sessionId).text
    const start = textarea?.selectionStart ?? current.length
    const end = textarea?.selectionEnd ?? current.length
    setText(current.slice(0, start) + transcript + current.slice(end))
    requestAnimationFrame(() => {
      textarea?.focus({ preventScroll: true })
      textarea?.setSelectionRange(start + transcript.length, start + transcript.length)
    })
  })

  // 欢迎页导入后会话 ID 不变，不能依赖卸载取消语音；订阅开始事件也覆盖快速完成的导入。
  const cancelVoice = voice.cancel
  useEffect(
    () =>
      useChatStore.subscribe((state, previous) => {
        if (state.importingHistory && !previous.importingHistory) {
          cancelVoice()
        }
      }),
    [cancelVoice]
  )

  // 移动端录音时用频谱替代输入框内容
  const recording = voice.status === 'recording'

  // 排队、上传中或上传失败的附件都留在输入框，全部上传成功后才能发送
  const canSend = !importingHistory && !streaming && voice.status === 'idle' && draftReady

  const send = () => {
    if (
      useChatStore.getState().importingHistory ||
      voice.status !== 'idle' ||
      !prepareDraftMessage(getDraft(sessionId), useUploads.getState().tasks)
    ) {
      return
    }
    // 文本与上传完成态由提交动作读取最新快照，不使用上一次渲染的草稿。
    if (!ensureApiKey() || !sendMessage(sessionId)) {
      return
    }
    stopReadAloud()
    if (isMobile) {
      textareaRef.current?.blur()
    } else {
      textareaRef.current?.focus()
    }
  }

  return (
    <div
      className={clsx(styles.wrapper, sessionId === null ? styles.home : styles.session)}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          textareaRef.current?.focus({ preventScroll: true })
        }
      }}
    >
      <DraftAttachments items={attachments} onRetry={retryFile} onRemove={removeFile} />
      <div className={styles.textareaWrapper}>
        <textarea
          ref={textareaRef}
          className={clsx(styles.textarea, recording && isMobile && styles.textareaHidden)}
          placeholder={t('chatInputPlaceholderChat')}
          rows={2}
          // 移动端不自动聚焦，避免一打开就弹出键盘
          autoFocus={!isMobile}
          disabled={importingHistory}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onMouseDown={(event) => {
            // 首次点击时手动聚焦，避免 Safari 把整个页面滚到输入框位置。
            if (isMobile && event.button === 0 && document.activeElement !== event.currentTarget) {
              event.preventDefault()
              event.currentTarget.focus({ preventScroll: true })
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              send()
            }
          }}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.files)
            if (files.length > 0) {
              event.preventDefault()
              acceptFiles(files)
            }
          }}
        />
        {recording && isMobile ? <Spectrum getAnalyser={voice.getAnalyser} /> : null}
        <div className={styles.mirror} aria-hidden>
          {`${text}\n`}
        </div>
      </div>
      <div className={styles.functionRow}>
        <div className={styles.toggles}>
          <select
            className={styles.providerSelect}
            aria-label={t('providerHeading')}
            value={activeProviderId}
            onChange={(event) => setActiveProvider(event.target.value)}
          >
            <option value={DEEPSEEK_PROVIDER_ID}>DeepSeek</option>
            {providers.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.name}
              </option>
            ))}
          </select>
          <span className={styles.modelSelect}>
            <span className={styles.modelSizer} aria-hidden="true">
              {currentModel || t('providerChooseModel')}
            </span>
            <select
              aria-label={t('providerModel')}
              value={currentModel}
              onChange={(event) => setProviderModel(activeProviderId, event.target.value)}
            >
              {!currentModel ? <option value="">{t('providerChooseModel')}</option> : null}
              {modelOptions.map((model) => (
                <option key={model} value={model}>
                  {model}
                </option>
              ))}
            </select>
          </span>
          {deepseekActive ? (
            <Tooltip content={t('deactivatedThinkTooltip')}>
              <button
                type="button"
                className={clsx(styles.toggle, thinking && styles.selected)}
                aria-label={t('thinkingSwitch')}
                aria-pressed={thinking}
                onClick={() => setThinking(!thinking)}
              >
                <IconThinkOutline14 />
                <span className={styles.toggleLabel}>{t('thinkingSwitch')}</span>
              </button>
            </Tooltip>
          ) : null}
          {activeProvider ? (
            <div
              className={clsx(
                styles.thinkingControl,
                providerThinking && styles.thinkingControlActive
              )}
            >
              <button
                type="button"
                className={styles.thinkingButton}
                aria-label={t('thinkingSwitch')}
                aria-pressed={providerThinking}
                onClick={() =>
                  saveProvider({
                    ...activeProvider,
                    reasoning:
                      !activeProvider.reasoning || activeProvider.reasoning === 'off'
                        ? activeProvider.kind === 'anthropic'
                          ? 'adaptive:high'
                          : 'high'
                        : activeProvider.reasoning,
                    thinkingEnabled: !providerThinking,
                  })
                }
              >
                <IconThinkOutline14 />
                <span>{t('thinkingSwitch')}</span>
              </button>
              <select
                className={styles.reasonSelect}
                aria-label={t('providerReasoning')}
                value={
                  activeProvider.reasoning && activeProvider.reasoning !== 'off'
                    ? activeProvider.reasoning
                    : activeProvider.kind === 'anthropic'
                      ? 'adaptive:high'
                      : 'high'
                }
                onChange={(event) =>
                  saveProvider({
                    ...activeProvider,
                    reasoning: event.target.value,
                    thinkingEnabled: true,
                  })
                }
              >
                {providerReasoningOptions(activeProvider.kind).map(({ value, label }) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          {deepseekActive ? (
            <Tooltip content={t('deactivatedSearchTooltip')}>
              <button
                type="button"
                className={clsx(styles.toggle, search && styles.selected)}
                aria-label={t('search')}
                aria-pressed={search}
                onClick={() => setSearch(!search)}
              >
                <IconGlobeLanguageOutline14 />
                <span className={styles.toggleLabel}>{t('search')}</span>
              </button>
            </Tooltip>
          ) : null}
          {activeProvider ? (
            <button
              type="button"
              className={clsx(styles.toggle, activeProvider.webSearch && styles.selected)}
              aria-label={t('search')}
              aria-pressed={!!activeProvider.webSearch}
              onClick={() =>
                saveProvider({
                  ...activeProvider,
                  webSearch: !activeProvider.webSearch,
                  ...(activeProvider.kind === 'openai' && !activeProvider.webSearch
                    ? { apiMode: 'responses' as const }
                    : {}),
                })
              }
            >
              <IconGlobeLanguageOutline14 />
              <span className={styles.toggleLabel}>{t('search')}</span>
            </button>
          ) : null}
        </div>
        <div className={styles.right}>
          <VoiceButton
            status={voice.status}
            disabled={!voice.available || !deepseekActive}
            seconds={voice.seconds}
            onClick={() => {
              if (
                voice.status !== 'idle' ||
                (!useChatStore.getState().importingHistory && ensureApiKey())
              ) {
                void voice.toggle()
              }
            }}
          />
          <IconButton
            size="m"
            tone="primary"
            icon={<IconPaperclipOutline16 />}
            tooltip={t('uploadFile')}
            disabled={importingHistory}
            onClick={() => ensureApiKey() && fileInputRef.current?.click()}
          />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            accept={deepseekActive ? ACCEPT : providerAccept}
            onChange={(event) => {
              acceptFiles(Array.from(event.target.files ?? []))
              event.target.value = ''
            }}
          />
          {streaming && sessionId ? (
            <button
              type="button"
              className={styles.sendButton}
              aria-label={t('chatInputStopButtonTooltip')}
              onClick={() => {
                stopReadAloud()
                stopReply(sessionId)
              }}
            >
              <IconStopFill16 />
            </button>
          ) : (
            <button
              type="button"
              className={clsx(styles.sendButton, !canSend && styles.disabled)}
              aria-label={t('send')}
              aria-disabled={!canSend}
              onClick={send}
            >
              <IconSendOutline16 />
            </button>
          )}
        </div>
      </div>
      {dragging ? <DragMask /> : null}
    </div>
  )
}

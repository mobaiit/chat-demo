import type { LlmProvider } from '../settings.js'
import type { Message, UserMessage, AssistantMessage } from './types.js'
import { getContextRounds, getReplyText } from './reply.js'
import { getFileExt } from '../attachments.js'
import { loadFile } from './db.js'

type Part = Record<string, unknown>
export type ProviderMessage = { role: 'user' | 'assistant'; content: string | Part[] }

const textExts = new Set([
  'txt',
  'md',
  'markdown',
  'csv',
  'json',
  'xml',
  'yaml',
  'yml',
  'html',
  'css',
  'js',
  'jsx',
  'ts',
  'tsx',
  'py',
  'java',
  'go',
  'rs',
  'sql',
  'sh',
  'log',
])
const imageExts = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp'])
export const providerAccept =
  '.png,.jpg,.jpeg,.gif,.webp,.pdf,' + [...textExts].map((ext) => `.${ext}`).join(',')

export const validateProviderFiles = (
  files: File[]
): 'providerFileFormat' | 'providerFileSize' | null => {
  if (
    files.some(
      (file) =>
        !imageExts.has(getFileExt(file.name)) &&
        getFileExt(file.name) !== 'pdf' &&
        !textExts.has(getFileExt(file.name))
    )
  ) {
    return 'providerFileFormat'
  }
  if (files.some((file) => file.size > 10 * 1024 * 1024)) {
    return 'providerFileSize'
  }
  return null
}

const base64 = async (blob: Blob): Promise<string> => {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768))
  }
  return btoa(binary)
}

const contentFor = async (
  user: UserMessage,
  provider: LlmProvider,
  currentFiles: Map<string, Blob>
): Promise<string | Part[]> => {
  if (!user.files.length) {
    return user.content
  }
  const parts: Part[] = []
  for (const file of user.files) {
    const blob = currentFiles.get(file.id) ?? (await loadFile(file.id))
    if (!blob) {
      parts.push({ type: 'text', text: `[${file.name}: local file unavailable]` })
      continue
    }
    const ext = getFileExt(file.name)
    if (textExts.has(ext)) {
      parts.push({ type: 'text', text: `File: ${file.name}\n\n${await blob.text()}` })
    } else if (imageExts.has(ext)) {
      const mime = ext === 'jpg' ? 'image/jpeg' : `image/${ext === 'jpeg' ? 'jpeg' : ext}`
      const data = await base64(blob)
      parts.push(
        provider.kind === 'anthropic'
          ? { type: 'image', source: { type: 'base64', media_type: mime, data } }
          : { type: 'image_url', image_url: { url: `data:${mime};base64,${data}` } }
      )
    } else if (ext === 'pdf') {
      const data = await base64(blob)
      parts.push(
        provider.kind === 'anthropic'
          ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }
          : {
              type: 'file',
              file: { filename: file.name, file_data: `data:application/pdf;base64,${data}` },
            }
      )
    } else {
      throw new Error(`Unsupported provider attachment: ${file.name}`)
    }
  }
  if (user.content) {
    parts.push({ type: 'text', text: user.content })
  }
  return parts
}

export const buildProviderMessages = async (
  provider: LlmProvider,
  history: Message[],
  question: UserMessage,
  prefix: AssistantMessage | undefined,
  currentFiles: Map<string, Blob>
): Promise<ProviderMessage[]> => {
  const result: ProviderMessage[] = []
  for (const [user, assistant] of getContextRounds(history)) {
    const content = await contentFor(user, provider, currentFiles)
    if (typeof content !== 'string' || content.trim()) {
      result.push({ role: 'user', content })
      result.push({ role: 'assistant', content: getReplyText(assistant) })
    }
  }
  result.push({ role: 'user', content: await contentFor(question, provider, currentFiles) })
  if (prefix) {
    const text = getReplyText(prefix)
    if (text) {
      result.push({ role: 'assistant', content: text })
    }
  }
  return result
}

import { throwIfAborted } from '../../utils/abort.js'
import type { MessageStreamEvent } from './types.js'

/** 每次放出积压文字的比例分母与间隔：积压内容约 8 个间隔（约 200ms）放完，与上游批次间隔相当。 */
const DRAIN_STEPS = 8
const TICK_MS = 24

const deltaText = (event: MessageStreamEvent): string | null => {
  if (event.type !== 'content_block_delta') {
    return null
  }
  if (event.delta.type === 'text_delta') {
    return event.delta.text
  }
  if (event.delta.type === 'thinking_delta') {
    return event.delta.thinking
  }
  return null
}

const withText = (event: MessageStreamEvent, text: string): MessageStreamEvent => {
  if (event.type !== 'content_block_delta') {
    return event
  }
  if (event.delta.type === 'text_delta') {
    return { ...event, delta: { ...event.delta, text } }
  }
  if (event.delta.type === 'thinking_delta') {
    return { ...event, delta: { ...event.delta, thinking: text } }
  }
  return event
}

/**
 * 部分供应商按批次推送增量（如 kiro-rs 约每 200ms 一批），这里把文字和思考增量拆开均匀放出，
 * 呈现逐字输出的效果。其他事件按原顺序透传，读取与放出并行，不会拖慢网络读取。
 */
export async function* smoothDeltas(
  source: AsyncIterable<MessageStreamEvent>,
  signal: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  const queue: { event: MessageStreamEvent; chars: string[] | null }[] = []
  let done = false
  let failure: { error: unknown } | null = null
  let wake: (() => void) | null = null
  const notify = () => {
    wake?.()
    wake = null
  }
  void (async () => {
    try {
      for await (const event of source) {
        const text = deltaText(event)
        queue.push({ event, chars: text ? Array.from(text) : null })
        notify()
      }
    } catch (error) {
      failure = { error }
    } finally {
      done = true
      notify()
    }
  })()

  while (true) {
    throwIfAborted(signal)
    const head = queue[0]
    if (!head) {
      if (done) {
        break
      }
      await new Promise<void>((resolve) => (wake = resolve))
      continue
    }
    if (!head.chars) {
      queue.shift()
      yield head.event
      continue
    }
    const backlog = queue.reduce((sum, item) => sum + (item.chars?.length ?? 0), 0)
    const size = Math.max(1, Math.ceil(backlog / DRAIN_STEPS))
    const piece = head.chars.splice(0, size)
    if (head.chars.length === 0) {
      queue.shift()
    }
    yield withText(head.event, piece.join(''))
    await new Promise((resolve) => setTimeout(resolve, TICK_MS))
  }
  if (failure) {
    throw (failure as { error: unknown }).error
  }
}

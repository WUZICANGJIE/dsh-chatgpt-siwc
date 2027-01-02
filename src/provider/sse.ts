import { providerError, siwcError } from './errors.js'

export async function* readResponseEvents(response: Response, signal?: AbortSignal) {
  if (!response.body) throw siwcError('ChatGPT 响应缺少流。', 'SIWC_INVALID_STREAM')
  for await (const event of readEvents(response.body, signal)) {
    if (event.type === 'error' || event.type === 'response.failed') {
      const failure = event.type === 'error' ? event : (event.response as Record<string, unknown> | undefined)?.error
      throw providerError(failure, response, event)
    }
    yield event
  }
}

export async function* readEvents(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<Record<string, unknown>> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let partial = ''
  let dataSize = 0
  let data: string[] = []
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    while (true) {
      signal?.throwIfAborted()
      const next = await reader.read()
      const chunk = decoder.decode(next.value, { stream: !next.done })
      if (partial.length + chunk.length + dataSize > 8 * 1024 * 1024) {
        throw siwcError('ChatGPT SSE 事件超过大小限制。', 'SIWC_INVALID_STREAM')
      }
      let start = 0
      let newline: number
      while ((newline = chunk.indexOf('\n', start)) !== -1) {
        let end = newline
        if (end > start && chunk.charCodeAt(end - 1) === 13) end--
        let line: string
        if (partial.length === 0) {
          line = chunk.slice(start, end)
        } else {
          line = partial + chunk.slice(start, end)
          partial = ''
          if (newline === start && line.endsWith('\r')) line = line.slice(0, -1)
        }
        start = newline + 1
        if (line.startsWith('data:')) {
          const value = line.charCodeAt(5) === 32 ? line.slice(6) : line.slice(5)
          dataSize += value.length
          data.push(value)
        }
        if (line !== '' || data.length === 0) continue
        const payload = data.length === 1 ? data[0] : data.join('\n')
        data.length = 0
        dataSize = 0
        if (payload === '[DONE]') continue
        let event: unknown
        try { event = JSON.parse(payload) } catch {
          throw siwcError('ChatGPT SSE 事件格式错误。', 'SIWC_INVALID_STREAM')
        }
        if (!event || typeof event !== 'object') throw siwcError('ChatGPT SSE 事件格式错误。', 'SIWC_INVALID_STREAM')
        yield event as Record<string, unknown>
      }
      if (start < chunk.length) partial += start === 0 ? chunk : chunk.slice(start)
      if (next.done) return
    }
  } finally {
    signal?.removeEventListener('abort', cancel)
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

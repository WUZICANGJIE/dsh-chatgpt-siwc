import { createHash } from 'node:crypto'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { siwcError } from './errors.js'

export interface ToolIdentity { original: string; namespace: string; name: string }

export function toolIdentity(original: string): ToolIdentity {
  const normalized = original.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) || 'tool'
  const hash = createHash('sha256').update(original).digest('hex').slice(0, 16)
  return { original, namespace: 'dsh', name: `${normalized}_${hash}` }
}

export function projectToolCallId(id: string): string {
  if (/^[A-Za-z0-9_-]{1,64}$/.test(id)) return id
  // Responses adapters can store call_id|item_id; retain the full source identity.
  return `call_${createHash('sha256').update(id).digest('base64url')}`
}

function compareNames(left: string, right: string): number {
  if (left < right) return -1
  return left > right ? 1 : 0
}

function stableSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableSchema)
  if (!value || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  for (let i = 1; i < keys.length; i++) {
    if (keys[i - 1] > keys[i]) { keys.sort(compareNames); break }
  }
  const result: Record<string, unknown> = {}
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]
    const child = stableSchema(record[key])
    if (key === '__proto__') {
      Object.defineProperty(result, key, { value: child, enumerable: true, writable: true, configurable: true })
    } else {
      result[key] = child
    }
  }
  return result
}

export function projectTools(tools: readonly ToolSchema[] = []) {
  if (!tools.length) return { identities: [], tools: [] }
  const ordered = [...tools].sort((a, b) => compareNames(a.name, b.name))
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i].name === ordered[i - 1].name) {
      throw siwcError('DSH 工具名必须唯一。', 'SIWC_TOOL_NAME_COLLISION')
    }
  }
  const identities = ordered.map(tool => toolIdentity(tool.name))
  return {
    identities,
    tools: [{
      type: 'namespace', name: 'dsh', description: 'Tools provided by the DSH runtime.',
      tools: ordered.map((tool, i) => ({
        type: 'function', name: identities[i].name, description: tool.description,
        parameters: stableSchema(tool.parameters), strict: false,
      })),
    }],
  }
}

export function resolveTool(identities: readonly ToolIdentity[], name: string, namespace?: string): ToolIdentity {
  const found = identities.find(tool => tool.name === name && tool.namespace === (namespace ?? 'dsh'))
  if (!found) throw siwcError('ChatGPT 返回了当前请求未声明的工具。', 'SIWC_UNKNOWN_TOOL')
  return found
}

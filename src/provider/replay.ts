import { createHash } from 'node:crypto'
import type { ContentBlock, ReplayEnvelope, AssistantMessage } from '@deepseek-ai/dsh-llm'
import type { ToolIdentity } from './tools.js'

export type WireItem = Record<string, unknown>
export interface EmptyOutput { outputIndex: number; item: WireItem }
export interface ReplayBlock {
  fingerprint: string; item: WireItem; tool?: ToolIdentity; outputIndex?: number; partIndex?: number
  itemFingerprints?: readonly string[]; visiblePartIndices?: readonly number[]
}
export interface ReplayContext {
  connectionId: string; replayScope?: string; legacyConnectionId?: string
  model: string; sessionId?: string; wireSessionId?: string; reasoningEffort?: string
}
export interface NativeItemProjection {
  outputIndex: number; item: WireItem; tool?: ToolIdentity
  visibleParts: readonly { blockIndex: number; partIndex: number; blockFingerprint: string }[]
}
export interface ReplayProjection { item: WireItem; index: number; order: number; partOrder?: number }

export function fingerprint(block: ContentBlock): string {
  return createHash('sha256').update(JSON.stringify(block)).digest('hex')
}

function isValidMessagePart(part: unknown): part is WireItem {
  if (!part || typeof part !== 'object') return false
  const value = part as WireItem
  return (value.type === 'output_text' && typeof value.text === 'string') || (value.type === 'refusal' && typeof value.refusal === 'string')
}
function partText(part: WireItem): string { return String(part.type === 'refusal' ? part.refusal : part.text) }
export function isEmptyMessage(item: WireItem): boolean {
  return item.type === 'message' && (item.role === undefined || item.role === 'assistant') &&
    Array.isArray(item.content) && item.content.every(part => isValidMessagePart(part) && partText(part) === '')
}

function itemKey(block: ReplayBlock): string | undefined {
  if (Number.isSafeInteger(block.outputIndex) && block.outputIndex! >= 0) return `output:${block.outputIndex}`
  return typeof block.item.id === 'string' && block.item.id ? `id:${block.item.id}` : undefined
}

export function scopeMatches(response: Record<string, unknown>, context: ReplayContext): boolean {
  if (typeof response.replayScope === 'string' && context.replayScope) return response.replayScope === context.replayScope
  if (response.connectionId === context.connectionId) return true
  if (typeof response.connectionId === 'string' && context.legacyConnectionId && response.connectionId === context.legacyConnectionId) return true
  if (typeof response.replayScope === 'string' && response.replayScope === context.connectionId) return true
  if (typeof response.connectionId === 'string' && context.replayScope && response.connectionId === context.replayScope) return true
  return false
}

function resolveGroupPartIndices(groupIndices: readonly number[], blocks: readonly ReplayBlock[]): number[] {
  if (groupIndices.every(i => Number.isSafeInteger(blocks[i].partIndex) && blocks[i].partIndex! >= 0)) {
    return groupIndices.map(i => blocks[i].partIndex!)
  }
  const first = blocks[groupIndices[0]]
  if (first?.item.type === 'message' && Array.isArray(first.item.content)) {
    const nonEmpty = (first.item.content as unknown[]).flatMap((part, idx) =>
      isValidMessagePart(part) && partText(part).length > 0 ? [idx] : [])
    if (nonEmpty.length === groupIndices.length) return nonEmpty
  }
  return groupIndices.map((i, offset) => blocks[i].partIndex ?? offset)
}

function groupByItem(blocks: readonly (ReplayBlock | undefined)[]) {
  const groups = new Map<string, number[]>()
  blocks.forEach((block, index) => {
    const key = block && itemKey(block)
    if (!key) return
    const indices = groups.get(key)
    if (indices) indices.push(index)
    else groups.set(key, [index])
  })
  return groups
}

export function replayEnvelope(context: ReplayContext, blocks: ReplayBlock[], responseId?: string, emptyItems?: readonly EmptyOutput[]): ReplayEnvelope {
  const groupIndices = groupByItem(blocks)
  const groupFingerprints = new Map<string, string[]>()
  const groupPartIndices = new Map<string, number[]>()
  const blockResolvedPart = new Map<number, number>()
  const nativeItems: NativeItemProjection[] = []

  for (const [key, indices] of groupIndices) {
    const fps = indices.map(i => blocks[i].fingerprint)
    const parts = resolveGroupPartIndices(indices, blocks)
    groupFingerprints.set(key, fps)
    groupPartIndices.set(key, parts)
    indices.forEach((blockIndex, offset) => blockResolvedPart.set(blockIndex, parts[offset]))
    const first = blocks[indices[0]]
    nativeItems.push({
      outputIndex: first.outputIndex ?? indices[0], item: first.item, ...(first.tool ? { tool: first.tool } : {}),
      visibleParts: indices.map((blockIndex, offset) => ({ blockIndex, partIndex: parts[offset], blockFingerprint: blocks[blockIndex].fingerprint })),
    })
  }
  const empty = emptyItems?.filter(entry => Number.isSafeInteger(entry.outputIndex) && entry.outputIndex >= 0 && isEmptyMessage(entry.item))
  for (const { outputIndex, item } of empty ?? []) nativeItems.push({ outputIndex, item, visibleParts: [] })
  nativeItems.sort((a, b) => a.outputIndex - b.outputIndex)

  return {
    response: {
      version: 3, projectionVersion: 1, replayScope: context.replayScope ?? context.connectionId,
      connectionId: context.connectionId, model: context.model,
      ...(context.sessionId ? { sessionId: context.sessionId } : {}),
      ...(context.wireSessionId ? { wireSessionId: context.wireSessionId } : {}),
      ...(context.reasoningEffort ? { reasoningEffort: context.reasoningEffort } : {}),
      ...(responseId ? { responseId } : {}),
      blockFingerprints: blocks.map(block => block.fingerprint),
      ...(empty?.length ? { emptyItems: empty.map(({ outputIndex, item }) => ({ outputIndex, item })) } : {}),
      nativeItems,
    },
    blocks: blocks.map((block, index) => {
      const key = itemKey(block)
      if (!key) return block
      const partIndex = block.partIndex ?? blockResolvedPart.get(index)
      return {
        ...block, ...(partIndex !== undefined ? { partIndex } : {}),
        itemFingerprints: groupFingerprints.get(key), visiblePartIndices: groupPartIndices.get(key),
      }
    }),
  }
}

export function assistantReasoningEffort(message: AssistantMessage, context: ReplayContext): string | undefined {
  if (message.source?.provider !== 'chatgpt-siwc') return undefined
  const response = (message.source.replayState as ReplayEnvelope | undefined)?.response as Record<string, unknown> | undefined
  if (!response || typeof response !== 'object') return undefined
  const version = Number(response.version)
  if (version !== 1 && version !== 2 && version !== 3) return undefined
  if (!scopeMatches(response, context) || response.model !== context.model) return undefined
  return typeof response.reasoningEffort === 'string' && response.reasoningEffort ? response.reasoningEffort : undefined
}

function retainedReplay(blocks: readonly unknown[], currentFps: readonly string[]): (ReplayBlock | undefined)[] {
  if (blocks.length !== currentFps.length) return []
  return blocks.map((value, i) => {
    if (!value || typeof value !== 'object') return undefined
    const block = value as ReplayBlock
    if (block.fingerprint !== currentFps[i]) return undefined
    return block.item && typeof block.item === 'object' ? block : undefined
  })
}

function sameSequence<T>(actual: readonly T[], expected: readonly T[]): boolean {
  if (actual === expected && Array.isArray(actual)) return true
  return actual.length === expected.length && actual.every((value, index) => value === expected[index])
}

function validReasoningSummary(summary: unknown): summary is WireItem[] {
  return Array.isArray(summary) && summary.every(part =>
    Boolean(part) && typeof part === 'object' && (part as WireItem).type === 'summary_text' && typeof (part as WireItem).text === 'string')
}

function isIdentityIndices(indices: readonly number[], length: number): boolean {
  if (indices.length !== length) return false
  for (let i = 0; i < length; i++) if (indices[i] !== i) return false
  return true
}

function itemMatchesBlocks(
  item: WireItem,
  content: readonly ContentBlock[],
  indices: readonly number[],
  saved: ReplayBlock,
): boolean {
  if (item.type === 'message') {
    if (item.role !== 'assistant' || !Array.isArray(item.content)) return false
    const parts = item.content as unknown[]
    for (let i = 0; i < parts.length; i++) if (!isValidMessagePart(parts[i])) return false
    for (let i = 0; i < indices.length; i++) if (content[indices[i]].type !== 'text') return false
    if (parts.length === indices.length && (!saved.visiblePartIndices || isIdentityIndices(saved.visiblePartIndices, parts.length))) {
      for (let i = 0; i < parts.length; i++) {
        if (partText(parts[i] as WireItem) !== (content[indices[i]] as { text: string }).text) return false
      }
      return true
    }
    if (!saved.itemFingerprints) return false
    let visible = 0
    for (let index = 0; index < parts.length; index++) {
      const text = partText(parts[index] as WireItem)
      if (text.length === 0) continue
      if (visible >= indices.length) return false
      if (saved.visiblePartIndices && saved.visiblePartIndices[visible] !== index) return false
      if ((content[indices[visible]] as { text: string }).text !== text) return false
      visible++
    }
    if (saved.visiblePartIndices && saved.visiblePartIndices.length !== visible) return false
    return visible === indices.length
  }
  if (indices.length !== 1) return false
  const block = content[indices[0]]
  if (item.type === 'reasoning' && block.type === 'reasoning') {
    if (item.summary !== undefined && !validReasoningSummary(item.summary)) return false
    if (!saved.itemFingerprints) {
      return validReasoningSummary(item.summary) && item.summary.map(part => part.text).join('') === block.text
    }
    // retainedReplay already verified this block against the current content.
    return true
  }
  if (item.type !== 'function_call' || block.type !== 'tool-call' || !saved.tool) return false
  return item.call_id === block.id && item.arguments === block.arguments && item.name === saved.tool.name &&
    (item.namespace ?? 'dsh') === saved.tool.namespace && saved.tool.original === block.name
}

/** Complete native items are reused only while every one of their visible blocks remains intact. */
function nativeReplay(message: AssistantMessage, replay: readonly (ReplayBlock | undefined)[]): Map<number, ReplayProjection> {
  const groups = groupByItem(replay)
  const result = new Map<number, ReplayProjection>()
  for (const indices of groups.values()) {
    const first = indices[0]
    const saved = replay[first]!
    let serialized: string | undefined
    let itemsAgree = true
    for (let k = 1; k < indices.length; k++) {
      const member = replay[indices[k]]!
      if (member.item === saved.item) continue
      serialized ??= JSON.stringify(saved.item)
      if (JSON.stringify(member.item) !== serialized) { itemsAgree = false; break }
    }
    if (!itemsAgree) continue
    if (saved.itemFingerprints) {
      if (saved.itemFingerprints.length !== indices.length) continue
      let fingerprintsMatch = true
      for (let k = 0; k < indices.length; k++) {
        const member = replay[indices[k]]!
        if (member.fingerprint !== saved.itemFingerprints[k] ||
          !member.itemFingerprints ||
          !sameSequence(member.itemFingerprints, saved.itemFingerprints)) {
          fingerprintsMatch = false
          break
        }
      }
      if (!fingerprintsMatch) continue
    }
    if (!itemMatchesBlocks(saved.item, message.content, indices, saved)) continue
    const projection: ReplayProjection = { item: saved.item, index: first, order: saved.outputIndex ?? first, partOrder: saved.partIndex ?? 0 }
    for (let k = 0; k < indices.length; k++) result.set(indices[k], projection)
  }
  return result
}

export function emptyReplay(
  message: AssistantMessage,
  replay: readonly (ReplayBlock | undefined)[],
  native: ReadonlyMap<number, ReplayProjection>,
): ReplayProjection[] {
  if (!message.content.length || native.size !== message.content.length) return []
  const envelope = message.source.replayState as ReplayEnvelope | undefined
  const response = envelope?.response && typeof envelope.response === 'object' ? envelope.response as Record<string, unknown> : undefined
  if (!response) return []
  let rawEmpty: readonly unknown[] | undefined
  if (Array.isArray(response.emptyItems)) {
    rawEmpty = response.emptyItems
  } else if (Array.isArray(response.nativeItems)) {
    let collected: unknown[] | undefined
    for (const entry of response.nativeItems) {
      if (entry && typeof entry === 'object' && Array.isArray((entry as NativeItemProjection).visibleParts) &&
        (entry as NativeItemProjection).visibleParts.length === 0) {
        (collected ??= []).push(entry)
      }
    }
    rawEmpty = collected
  }
  if (!rawEmpty?.length) return []
  if (!Array.isArray(response.blockFingerprints) || response.blockFingerprints.length !== replay.length) return []
  for (let i = 0; i < replay.length; i++) {
    const expected = response.blockFingerprints[i]
    if (typeof expected !== 'string' || (replay[i]?.fingerprint ?? '') !== expected) return []
  }
  const usedIndices = new Set<number>()
  for (const block of replay) {
    if (block?.outputIndex !== undefined) usedIndices.add(block.outputIndex)
  }
  const projections: ReplayProjection[] = []
  for (let offset = 0; offset < rawEmpty.length; offset++) {
    const raw = rawEmpty[offset]
    if (!raw || typeof raw !== 'object') return []
    const entry = raw as Partial<EmptyOutput>
    if (!Number.isSafeInteger(entry.outputIndex) || entry.outputIndex! < 0 || usedIndices.has(entry.outputIndex!)) return []
    if (!entry.item || typeof entry.item !== 'object' || !isEmptyMessage(entry.item)) return []
    usedIndices.add(entry.outputIndex!)
    projections.push({ item: entry.item, order: entry.outputIndex!, partOrder: 0, index: message.content.length + offset })
  }
  return projections
}

function matchFingerprintSlots(currentFps: readonly string[], candidates: readonly (string | undefined)[]) {
  const used = new Set<number>()
  const slots = new Array<number | undefined>(currentFps.length).fill(undefined)
  currentFps.forEach((fp, i) => {
    if (candidates.length === currentFps.length && candidates[i] === fp && !used.has(i)) { slots[i] = i; used.add(i) }
  })
  if (used.size < currentFps.length) {
    // Reserve exact matches first; pop remaining duplicate slots in original order.
    const available = new Map<string, number[]>()
    for (let i = candidates.length - 1; i >= 0; i--) {
      const fp = candidates[i]
      if (fp === undefined || used.has(i)) continue
      const indices = available.get(fp)
      if (indices) indices.push(i)
      else available.set(fp, [i])
    }
    currentFps.forEach((fp, i) => {
      if (slots[i] !== undefined) return
      const found = available.get(fp)?.pop()
      if (found !== undefined) { slots[i] = found; used.add(found) }
    })
  }
  let nonMonotonic = false
  let prev = -1
  for (const s of slots) { if (s !== undefined) { if (s <= prev) { nonMonotonic = true; break } prev = s } }
  return { slots, used, nonMonotonic }
}

function dropSeparatedGroups(native: Map<number, ReplayProjection>): void {
  const previousIndices = new Map<ReplayProjection, number>()
  const separatedGroups = new Set<ReplayProjection>()
  for (const [index, projection] of native) {
    const previousIndex = previousIndices.get(projection)
    if (previousIndex !== undefined && index !== previousIndex + 1) separatedGroups.add(projection)
    previousIndices.set(projection, index)
  }
  for (const [index, projection] of native) {
    if (separatedGroups.has(projection)) native.delete(index)
  }
}

export function analyzeAssistantReplay(message: AssistantMessage, context: ReplayContext) {
  const emptyResult = {
    replay: [] as (ReplayBlock | undefined)[], native: new Map<number, ReplayProjection>(),
    slotMeta: [] as (ReplayBlock | undefined)[], trustedOrder: false, reordered: false,
  }
  const envelope = message.source.replayState as ReplayEnvelope | undefined
  const response = envelope?.response && typeof envelope.response === 'object' ? envelope.response as Record<string, unknown> : undefined
  const rawBlocks = Array.isArray(envelope?.blocks) ? envelope.blocks : undefined
  const version = Number(response?.version)
  if (!envelope || !response || (version !== 1 && version !== 2 && version !== 3) || !rawBlocks) return emptyResult
  if (response.model !== context.model || !scopeMatches(response, context)) return emptyResult

  const count = message.content.length
  const currentFps: string[] = new Array(count)
  let allExact = rawBlocks.length === count
  let allValidOrder = allExact
  for (let i = 0; i < count; i++) {
    const fp = fingerprint(message.content[i])
    currentFps[i] = fp
    if (allExact) {
      const value = rawBlocks[i]
      if (!value || typeof value !== 'object') {
        allExact = false
        allValidOrder = false
      } else {
        const block = value as ReplayBlock
        if (block.fingerprint !== fp || !block.item || typeof block.item !== 'object') {
          allExact = false
          allValidOrder = false
        } else if (allValidOrder && (!Number.isSafeInteger(block.outputIndex) || block.outputIndex! < 0)) {
          allValidOrder = false
        }
      }
    }
  }

  const rawRefFps = Array.isArray(response.blockFingerprints) ? response.blockFingerprints : undefined
  const hasValidRefFps = rawRefFps !== undefined && rawRefFps.every((v): v is string => typeof v === 'string')
  const refMatches = hasValidRefFps && sameSequence(currentFps, rawRefFps)

  // Fast path: intact message with all fingerprints matching in place.
  if (allExact && (refMatches || !hasValidRefFps)) {
    const replay = rawBlocks as ReplayBlock[]
    const native = nativeReplay(message, replay)
    if (!allValidOrder && native.size !== count) dropSeparatedGroups(native)
    return { replay, native, slotMeta: replay, trustedOrder: allValidOrder, reordered: false }
  }

  const rawFps = rawBlocks.map(b => b && typeof b === 'object' && typeof (b as ReplayBlock).fingerprint === 'string' ? (b as ReplayBlock).fingerprint : undefined)
  const refFps = hasValidRefFps ? rawRefFps : rawFps
  const rawMatch = matchFingerprintSlots(currentFps, rawFps)
  const displaced = rawBlocks.length === count && rawMatch.slots.some((s, i) => s !== undefined && s !== i)
  const reordered = rawMatch.nonMonotonic || displaced ||
    (refFps !== rawFps && !refMatches && matchFingerprintSlots(currentFps, refFps).nonMonotonic)
  const unmatchedCount = count - rawMatch.used.size
  if (!reordered && rawBlocks.length === count && unmatchedCount === 1) {
    rawMatch.slots.forEach((s, i) => { if (s === undefined && !rawMatch.used.has(i)) { rawMatch.slots[i] = i; rawMatch.used.add(i) } })
  }
  const slotMeta = rawMatch.slots.map(idx => {
    const val = idx !== undefined ? rawBlocks[idx] : undefined
    return val && typeof val === 'object' && (val as ReplayBlock).item && typeof (val as ReplayBlock).item === 'object' ? val as ReplayBlock : undefined
  })
  const replay = retainedReplay(rawBlocks, currentFps)
  const native = nativeReplay(message, replay)
  const trustedOrder = !reordered && rawMatch.slots.every(s => s !== undefined) &&
    slotMeta.every(m => m !== undefined && Number.isSafeInteger(m.outputIndex) && m.outputIndex! >= 0)
  // Without trustworthy wire order, merging separated blocks into one native item
  // would move content across the intervening blocks in DSH's current history.
  if (!trustedOrder && (reordered || native.size !== count)) dropSeparatedGroups(native)
  return { replay, native, slotMeta, trustedOrder, reordered }
}

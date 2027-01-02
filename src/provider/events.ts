import type { WireItem } from './replay.js'

export type WireEventCategory =
  | 'delta'
  | 'reasoning-summary-done'
  | 'item-added'
  | 'item-done'
  | 'completed'
  | 'incomplete'
  | 'failed'
  | 'status'

export interface WireEventClassification {
  category: WireEventCategory
  emitsOutput: boolean
  terminal: boolean
}

export function reasoningSummaryText(item: WireItem): string {
  if (!Array.isArray(item.summary)) return ''
  return (item.summary as WireItem[])
    .map(part => (typeof part?.text === 'string' ? part.text : ''))
    .filter(text => text.length > 0)
    .join('\n\n')
}

function itemHasOutput(item: WireItem | undefined): boolean {
  if (!item) return true
  if (item.type === 'reasoning') {
    return Array.isArray(item.summary) && item.summary.some(part => typeof part?.text === 'string' && part.text.length > 0)
  }
  if (item.type === 'message') {
    if (!Array.isArray(item.content)) return false
    return (item.content as WireItem[]).some(part =>
      Boolean(part) && (
        (part.type === 'output_text' && typeof part.text === 'string' && part.text.length > 0) ||
        (part.type === 'refusal' && typeof part.refusal === 'string' && part.refusal.length > 0)
      ))
  }
  return true
}

const DELTA_OUTPUT: WireEventClassification = Object.freeze({ category: 'delta', emitsOutput: true, terminal: false })
const DELTA_EMPTY: WireEventClassification = Object.freeze({ category: 'delta', emitsOutput: false, terminal: false })
const SUMMARY_DONE_OUTPUT: WireEventClassification = Object.freeze({ category: 'reasoning-summary-done', emitsOutput: true, terminal: false })
const SUMMARY_DONE_EMPTY: WireEventClassification = Object.freeze({ category: 'reasoning-summary-done', emitsOutput: false, terminal: false })
const ITEM_ADDED_OUTPUT: WireEventClassification = Object.freeze({ category: 'item-added', emitsOutput: true, terminal: false })
const ITEM_ADDED_EMPTY: WireEventClassification = Object.freeze({ category: 'item-added', emitsOutput: false, terminal: false })
const ITEM_DONE_OUTPUT: WireEventClassification = Object.freeze({ category: 'item-done', emitsOutput: true, terminal: false })
const ITEM_DONE_EMPTY: WireEventClassification = Object.freeze({ category: 'item-done', emitsOutput: false, terminal: false })
const COMPLETED: WireEventClassification = Object.freeze({ category: 'completed', emitsOutput: true, terminal: true })
const INCOMPLETE: WireEventClassification = Object.freeze({ category: 'incomplete', emitsOutput: true, terminal: true })
const FAILED: WireEventClassification = Object.freeze({ category: 'failed', emitsOutput: false, terminal: true })
const STATUS: WireEventClassification = Object.freeze({ category: 'status', emitsOutput: false, terminal: false })

export function isTerminalWireEvent(event: Record<string, unknown>): boolean {
  const type = event.type
  return type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed' || type === 'error'
}

/** Shared between transport retry boundaries and stream block materialization. */
export function classifyWireEvent(event: Record<string, unknown>): WireEventClassification {
  const type = event.type
  if (
    type === 'response.output_text.delta' ||
    type === 'response.refusal.delta' ||
    type === 'response.reasoning_summary_text.delta' ||
    type === 'response.function_call_arguments.delta'
  ) {
    return typeof event.delta === 'string' && event.delta.length > 0 ? DELTA_OUTPUT : DELTA_EMPTY
  }
  if (type === 'response.reasoning_summary_text.done' || type === 'response.reasoning_summary_part.done') {
    const text = type === 'response.reasoning_summary_text.done'
      ? event.text
      : (event.part as WireItem | undefined)?.text
    return typeof text === 'string' && text.length > 0 ? SUMMARY_DONE_OUTPUT : SUMMARY_DONE_EMPTY
  }
  if (type === 'response.output_item.added') {
    const item = event.item as WireItem | undefined
    return item?.type === 'function_call' ? ITEM_ADDED_OUTPUT : ITEM_ADDED_EMPTY
  }
  if (type === 'response.output_item.done') {
    const item = event.item as WireItem | undefined
    return itemHasOutput(item) ? ITEM_DONE_OUTPUT : ITEM_DONE_EMPTY
  }
  if (type === 'response.completed') return COMPLETED
  if (type === 'response.incomplete') return INCOMPLETE
  if (type === 'response.failed' || type === 'error') return FAILED
  return STATUS
}

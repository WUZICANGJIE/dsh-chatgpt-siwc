import { z } from 'zod'
import type { InvocationDescriptor, TypertCodec, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { TypertContribution } from '@deepseek-ai/dsh-typert-registry'
import type { SiwcRemote, SiwcStatus } from './api/types.js'

export const REMOTE_PACKAGE = '@wuzicangjie/dsh-chatgpt-siwc'
export const REMOTE_NAMESPACE = 'chatgptSiwc'

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const identifier = z.string().min(1).max(512)
const contextWindowOverrides = z.array(z.strictObject({
  modelId: identifier, contextWindow: count.positive(),
})).refine(entries => new Set(entries.map(entry => entry.modelId)).size === entries.length)

/** The Remote result admits only the Host's public connection projection. */
export const statusSchema: z.ZodType<SiwcStatus> = z.strictObject({
  accounts: z.array(z.strictObject({ id: identifier, email: z.string().optional(), authenticated: z.boolean(), planEnabled: z.boolean() })),
  activeAccountId: identifier.optional(),
  authenticated: z.boolean(),
  signingIn: z.boolean(),
  email: z.string().optional(),
  planEnabled: z.boolean(),
  availability: z.enum(['ready', 'unavailable', 'usage-limited']),
  error: z.string().optional(),
  models: z.array(z.strictObject({
    id: identifier,
    name: z.string(),
    contextWindow: count.positive().optional(),
    defaultContextWindow: count.positive().optional(),
    maxContextWindow: count.positive().optional(),
    contextWindowOverride: count.positive().optional(),
  })),
  contextWindowOverrides: contextWindowOverrides.optional(),
  allowBackground: z.boolean(),
})

function codec<Value>(typeSymbol: string, schema: z.ZodType<Value>): TypertCodec<Value> {
  return { mode: 'strict', typeSymbol, create: () => schema }
}

function method(
  name: keyof SiwcRemote,
  parameter?: { name: string; codec: TypertCodec },
  result: TypertCodec = codec('SiwcStatus', statusSchema),
): InvocationDescriptor {
  return {
    id: `${REMOTE_PACKAGE}#${REMOTE_NAMESPACE}/${name}`,
    service: REMOTE_NAMESPACE,
    namespace: REMOTE_NAMESPACE,
    method: name,
    invocation: { kind: 'direct' },
    parameters: parameter === undefined ? [] : [{
      name: parameter.name,
      wire: parameter.name,
      source: 'json',
      codec: parameter.codec,
    }],
    result,
  }
}

/** Both carriers use these exact descriptors and boundary parsers. */
const descriptors: readonly InvocationDescriptor[] = [
  method('status'),
  method('setContextWindow', {name: 'setting', codec: codec('ContextWindowSetting', z.strictObject({
    accountId: identifier, modelId: identifier, contextWindow: count.positive().nullable(),
  }))}),
  method('clearContextWindows', {name: 'setting', codec: codec('ClearContextWindowsSetting', z.strictObject({
    accountId: identifier, expected: contextWindowOverrides,
  }))}),
  method('beginSignIn'),
  method('addAccount'),
  method('switchAccount', { name: 'accountId', codec: codec('string', identifier) }),
  method('removeAccount', { name: 'accountId', codec: codec('string', identifier) }),
  method('reauthorizeAccount', { name: 'accountId', codec: codec('string', identifier) }),
  method('cancelSignIn'),
  method('signOut'),
  method('refreshModels'),
  method('setBackgroundAllowed', { name: 'allowed', codec: codec('boolean', z.boolean()) }),
]

export const remoteContribution: TypertRemoteContribution = {
  package: REMOTE_PACKAGE,
  descriptors,
}

export const contribution = remoteContribution

export const TYPERT: TypertContribution = {
  package: REMOTE_PACKAGE,
  face: 'host',
  schemas: [
    { name: 'SiwcStatus', create: () => statusSchema },
  ],
  model: { services: [], events: [], objects: [] },
  invocations: descriptors,
}

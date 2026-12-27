// The parts of DSH's packages that the models use, with plain strings where DSH has branded ones.
// DSH provides the packages; there is nothing to install.
declare module '@deepseek-ai/dsh-attachment' {
  export interface ImageAttachmentRef { attachmentId: string; width: number; height: number }
  export interface ImageRequestTarget { width: number; height: number; maxImageBytes: number; imageTargetBytes: number }
  export interface RequestImageAttachment { data: Uint8Array; mediaType: string }
  export interface AttachmentStore { readImageRequest(ref: ImageAttachmentRef, target: ImageRequestTarget, signal?: AbortSignal): Promise<RequestImageAttachment> }
}

declare module '@deepseek-ai/dsh-home-paths' {
  export function dshPath(...parts: string[]): string
}

declare module '@deepseek-ai/dsh-llm' {
  import type { AttachmentStore, ImageAttachmentRef, ImageRequestTarget, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
  export interface LlmFailure { readonly message: string; readonly code: string; readonly status?: number; readonly providerRetryAfterMs?: number }
  export type BuiltinLlmFailureCode =
    | 'ABORTED' | 'CONTENT_REFUSED' | 'CONTEXT_WINDOW_EXCEEDED' | 'EMPTY_RESPONSE' | 'INVALID_CREDENTIAL' | 'INVALID_REQUEST' | 'INVALID_RESPONSE'
    | 'INVALID_TOOL_ARGUMENTS' | 'MALFORMED_RESPONSE' | 'MISSING_CREDENTIAL' | 'RATE_LIMIT' | 'SERVER' | 'STREAM_CLOSED' | 'TIMEOUT' | 'TRANSPORT'
    | 'UNKNOWN_MODEL' | 'UNSUPPORTED_CONTENT' | 'UNSUPPORTED_OPTION' | `HTTP_${number}`
  export class LlmError extends Error {
    readonly code: string
    readonly failure: LlmFailure
    constructor(message: string, code: BuiltinLlmFailureCode, options?: { status?: number; providerRetryAfterMs?: number })
    static fromFailure(failure: LlmFailure): LlmError
  }

  interface ImageAccess { readonlyPath: string }

  export type ContentBlock =
    | { type: 'text'; text: string }
    | { type: 'reasoning'; text: string }
    | { type: 'image'; attachment: ImageAttachmentRef; offloaded?: true }
    | { type: 'tool-call'; id: string; name: string; arguments: string }
  export interface ReplayEnvelope { response: unknown; blocks?: readonly unknown[] }
  interface Said { content: readonly ContentBlock[] }
  export type RequestMessage =
    | Said & { role: 'system' | 'developer' | 'user' }
    | Said & { role: 'assistant'; source: { provider: string; model: string; replayState?: unknown } }
    | Said & { role: 'tool'; toolCallId: string; isError?: boolean }
  export interface ToolSchema { name: string; description: string; parameters: unknown }
  export interface GenerateOptions {
    provider: string
    model: string
    reasoningEffort?: string
    messages: readonly RequestMessage[]
    system?: string
    tools?: readonly ToolSchema[]
    temperature?: number
    maxTokens?: number
    stop?: readonly string[]
    signal?: AbortSignal
    sessionId?: string
  }

  export interface TokenUsage { inputTokens: number; outputTokens: number; totalTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }
  export type FinishReason = { kind: 'stop' | 'tool-calls' | 'max-tokens' } | { kind: 'aborted' | 'error'; failure: LlmFailure }
  export type StreamChunk =
    | { type: 'block-start'; index: number; blockType: string }
    | { type: 'text-delta' | 'reasoning-delta'; index: number; text: string }
    | { type: 'tool-call-delta'; index: number; id: string; name?: string; argumentsDelta: string }
    | { type: 'block-end'; index: number; block: ContentBlock }
    | { type: 'usage'; usage: TokenUsage }
    | { type: 'finish'; reason: FinishReason; replayState?: ReplayEnvelope }

  export interface LlmModelInfo { provider: string; id: string; name: string; description?: string; inputModalities?: ('text' | 'image')[] }
  export interface LlmResolvedModelInfo extends LlmModelInfo {
    context?: { contextWindow: number }
    reasoning?: { efforts: { id: string; name: string; description?: string }[]; defaultEffort?: string }
  }
  export interface ResolvedRetryPolicy { readonly mode: 'normal' | 'always' }
  export abstract class LlmAdapter {
    providerInfo(provider: string): { id: string; name: string }
    providerRetryPolicy(provider: string): ResolvedRetryPolicy | undefined
    imageRequestTarget(provider: string, model: string, image: ImageAttachmentRef): ImageRequestTarget
    listModels(provider: string): Promise<readonly LlmModelInfo[]>
    resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>
    abstract stream(options: GenerateOptions): AsyncIterable<StreamChunk>
  }

  export function attributionHeaders(): Record<string, string>
  export function resolveRetryPolicy(config: { mode: 'normal'; retryableCodes: string[] }, path: string): ResolvedRetryPolicy
  export function isContextWindowExceededError(detail: string): boolean
  export function isQuotaExceededError(detail: string): boolean
  export function offloadedImageText(ref: ImageAttachmentRef, access?: ImageAccess): string
  export function requestImageHandleText(ref: ImageAttachmentRef, image: RequestImageAttachment, access?: ImageAccess): string
  export function projectOffloadedImages(messages: readonly RequestMessage[], text: (ref: ImageAttachmentRef) => string): readonly RequestMessage[]
  export function resolveImageAttachmentAccess(attachments: AttachmentStore, hostPath: (path: string) => string | undefined, ref: ImageAttachmentRef): ImageAccess | undefined
}

declare module '@deepseek-ai/dsh-llm/message' {
  import type { ImageAttachmentRef, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
  import type { LlmFailure, RequestMessage } from '@deepseek-ai/dsh-llm'
  export function uniqueRequestImageRefs(messages: readonly RequestMessage[]): ImageAttachmentRef[]
  export function requestImageBudgetFailure(
    messages: readonly RequestMessage[],
    images: ReadonlyMap<string, RequestImageAttachment>,
    budget: { representation: 'base64'; maxBytes: number; maxImages: number },
    message: string,
  ): LlmFailure | undefined
}

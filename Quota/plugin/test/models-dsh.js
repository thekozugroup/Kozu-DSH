// The parts of DSH's packages the models use, reduced to what they rely on.
// Run with DSH itself (see models.test.js), the tests use the real ones instead.

export class LlmError extends Error {
  constructor(message, code, options = {}) {
    super(message)
    this.code = code
    this.failure = Object.freeze({ message, code, ...options })
  }
  static fromFailure({ message, code, ...options }) { return new LlmError(message, code, options) }
}
export class LlmAdapter {}
export const attributionHeaders = () => ({ 'user-agent': 'deepseek-harness/test' })
export const resolveRetryPolicy = config => ({ maxRetries: 5, initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.1, ...config })
export const isContextWindowExceededError = detail => /context[\s_-](length|window)[\s_-]exceeded/i.test(detail)
export const isQuotaExceededError = detail => /(quota|usage limit) (exceeded|reached)|out of credits/i.test(detail)

export const resolveImageAttachmentAccess = (attachments, hostPath, ref) => {
  const readonlyPath = hostPath(attachments.imageHostPath(ref))
  return readonlyPath && { readonlyPath }
}
export const requestImageHandleText = (ref, image, access) => `[image ${ref.attachmentId} at ${access?.readonlyPath}]`
export const offloadedImageText = ref => `[left out ${ref.attachmentId}]`
export const projectOffloadedImages = (messages, text) => messages.map(message => ({
  ...message,
  content: message.content.map(block => block.type === 'image' && block.offloaded ? { type: 'text', text: text(block.attachment) } : block),
}))
const images = messages => messages.flatMap(({ content }) => content.filter(block => block.type === 'image' && !block.offloaded))
export const uniqueRequestImageRefs = messages => [...new Map(images(messages).map(({ attachment }) => [attachment.attachmentId, attachment])).values()]
export const requestImageBudgetFailure = (messages, versions, { maxImages }, message) => images(messages).length > maxImages
  ? { message, code: 'IMAGE_OFFLOAD_REQUIRED', offloadImages: images(messages).length - maxImages }
  : undefined

export const dshPath = () => { throw new Error('a test must not touch the folder of DSH') }

export const builtinProviders = () => [
  { id: 'openai-codex', getModels: () => [{ id: 'gpt-6.2-sol', baseUrl: 'https://chatgpt.com/backend-api', cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } }] },
]

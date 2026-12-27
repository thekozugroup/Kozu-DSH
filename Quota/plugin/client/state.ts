/** What the page knows about each tab, and in which order it believes the answers. */
import type { ErrorCode, LoginFlow, Methods, Range, Result } from './types.ts'

/** `unreachable`: DSH itself did not answer. */
export interface Failure { code: ErrorCode | 'unreachable'; message: string }

export interface Snapshot<T> {
  /** The last good answer. A failed refresh keeps it. */
  value: T | null
  /** When `value` arrived, epoch ms. */
  at: number | null
  error: Failure | null
  loading: boolean
}

export type Call = <M extends keyof Methods>(method: M, params: Methods[M]['params']) => Promise<Result<Methods[M]['value']>>

/** Turns a thrown transport error into a failed result. */
export async function settle<T>(ask: () => Promise<Result<T>>): Promise<{ ok: true; value: T } | { ok: false; error: Failure }> {
  try {
    return await ask()
  } catch (error) {
    return { ok: false, error: { code: 'unreachable', message: error instanceof Error ? error.message : String(error) } }
  }
}

/** One tab's data. An answer that a later one has overtaken is thrown away. */
export class Source<T> {
  readonly #ask: (fresh: boolean) => Promise<Result<T>>
  readonly #listeners = new Set<() => void>()
  #snapshot: Snapshot<T> = { value: null, at: null, error: null, loading: false }
  /** The number of the last request sent. */
  #sent = 0
  /** Answers to requests before this one are out of date. */
  #oldest = 0
  #reading = 0
  #writing = 0

  constructor(ask: (fresh: boolean) => Promise<Result<T>>) { this.#ask = ask }

  getSnapshot = (): Snapshot<T> => this.#snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  get watched(): boolean { return this.#listeners.size > 0 }

  /** `fresh` asks the providers again, where a plain read may answer from what is already known. */
  async refresh(fresh = false): Promise<void> {
    // The answer to a change is newer than anything read while it runs.
    if (this.#writing > 0) return
    const ticket = ++this.#sent
    this.#reading = ticket
    this.#set({ loading: true })
    const answer = await settle(() => this.#ask(fresh))
    if (ticket === this.#reading) this.#set({ loading: false })
    if (ticket < this.#oldest) return
    this.#oldest = ticket
    this.#set(answer.ok ? { value: answer.value, at: Date.now(), error: null } : { error: answer.error })
  }

  /** Sends a change whose answer is the tab's new state. Resolves to what went wrong, or null. */
  async change(ask: () => Promise<Result<T>>): Promise<Failure | null> {
    const ticket = ++this.#sent
    // A read already on its way may not have seen this change.
    this.#oldest = ticket
    this.#writing += 1
    const answer = await settle(ask)
    this.#writing -= 1
    const overtaken = ticket < this.#oldest
    if (answer.ok && !overtaken) this.#set({ value: answer.value, at: Date.now(), error: null })
    // Two changes at once, or a failed one: ask what is true now.
    if (this.#writing === 0 && (overtaken || !answer.ok)) void this.refresh(true)
    return answer.ok ? null : answer.error
  }

  #set(part: Partial<Snapshot<T>>): void {
    this.#snapshot = { ...this.#snapshot, ...part }
    for (const listener of this.#listeners) listener()
  }
}

/** Every source of the page. It outlives the page, so coming back shows the last answer at once. */
export function createSources(call: Call) {
  const usage = (range: Range) => new Source(() => call('usage', { range }))
  return {
    usage: { today: usage('today'), '7d': usage('7d'), '30d': usage('30d') },
    subscriptions: new Source(fresh => call('subscriptions', fresh ? { refresh: true } : {})),
    apis: new Source(() => call('apis', {})),
  }
}
export type Sources = ReturnType<typeof createSources>

/** Refreshes what is on screen; the rest is read when it is opened. */
export async function refreshShown({ usage, ...rest }: Sources, fresh = false): Promise<void> {
  await Promise.all([...Object.values(usage), ...Object.values(rest)].filter(source => source.watched).map(source => source.refresh(fresh)))
}

/** Asks how a sign-in is going until it ends. Null when `signal` ended the asking first. */
export async function followLogin(call: Call, flow: LoginFlow, signal: AbortSignal, everyMs = 2_000): Promise<LoginFlow | null> {
  while (flow.state === 'waiting') {
    await new Promise(resolve => { setTimeout(resolve, everyMs) })
    if (signal.aborted) return null
    const { flowId } = flow
    const answer = await settle(() => call('login.status', { flowId }))
    if (signal.aborted) return null
    if (answer.ok) flow = answer.value
    // Losing DSH for a moment says nothing about the sign-in.
    else if (answer.error.code !== 'unreachable') return { ...flow, state: 'failed', message: answer.error.message }
  }
  return flow
}

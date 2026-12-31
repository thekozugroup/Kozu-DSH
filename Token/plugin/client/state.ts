/** What the page knows, and which answers it believes. */
import type { Failure, Result } from './types.ts'

export interface Snapshot<T> {
  /** The last good answer. A failed refresh keeps it. */
  value: T | null
  /** When `value` arrived, epoch ms. */
  at: number
  error: Failure | null
  loading: boolean
}

/** Asks the host half and keeps its answer, as a store that DSH can give to a page. */
export class Source<T> {
  readonly #ask: () => Promise<Result<T>>
  readonly #listeners = new Set<() => void>()
  #snapshot: Snapshot<T> = { value: null, at: 0, error: null, loading: false }
  /** The number of the last request sent. */
  #sent = 0

  constructor(ask: () => Promise<Result<T>>) { this.#ask = ask }

  getSnapshot = (): Snapshot<T> => this.#snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  get watched(): boolean { return this.#listeners.size > 0 }

  refresh = async (): Promise<void> => {
    const ticket = ++this.#sent
    this.#set({ loading: true })
    let answer: Result<T>
    try {
      answer = await this.#ask()
    } catch {
      answer = { ok: false, error: { code: 'unreachable' } }
    }
    // A newer request is on its way or has answered already.
    if (ticket !== this.#sent) return
    this.#set({ loading: false, ...answer.ok ? { value: answer.value, at: Date.now(), error: null } : { error: answer.error } })
  }

  #set(part: Partial<Snapshot<T>>): void {
    this.#snapshot = { ...this.#snapshot, ...part }
    for (const listener of this.#listeners) listener()
  }
}

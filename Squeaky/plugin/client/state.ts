/** What the page knows, how often it asks for news, and what it has the Host half do. */
import type { Failure, Methods, Result, View } from './types.ts'

/** `unreachable`: DSH itself did not answer. */
export interface Problem { code: Failure['code'] | 'unreachable', message: string }
export type Answer<T> = { ok: true, value: T } | { ok: false, error: Problem }
export type Call = <M extends keyof Methods>(method: M, params: Methods[M]['params']) => Promise<Result<Methods[M]['value']>>

/** Shown over everything for a moment. */
export interface Notice { text: string, good: boolean, undo?: () => void }

export interface State {
  /** The last good answer. A failed one keeps it. */
  view: View | null
  problem: Problem | null
  notice: Notice & { id: number } | null
}

const SOON_MS = 800
const LATER_MS = 30_000

/** Turns a thrown transport error into a failed answer. */
export async function settle<T>(ask: () => Promise<Result<T>>): Promise<Answer<T>> {
  try {
    return await ask()
  } catch (error) {
    return { ok: false, error: { code: 'unreachable', message: error instanceof Error ? error.message : String(error) } }
  }
}

/** It outlives the page, so that what somebody started goes on, and coming back shows the last answer at once. */
export class Squeaky {
  #state: State = { view: null, problem: null, notice: null }
  readonly #listeners = new Set<() => void>()
  readonly #call: Call
  readonly #marks: () => boolean
  /** How many pages show it. */
  #pages = 0
  #acting = 0
  #notices = 0
  #asking: Promise<void> | undefined
  #again = false
  #looking = false
  #timer: ReturnType<typeof setTimeout> | undefined
  #closed = false

  /** `marks`: threads in the sidebar are marked, so news matter without a page too. */
  constructor(call: Call, marks: () => boolean) {
    this.#call = call
    this.#marks = marks
  }

  getSnapshot = (): State => this.#state

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  /** Somebody opens the page. Call the answer when it closes. */
  open = (): (() => void) => {
    this.#pages++
    void this.refresh(true)
    return () => {
      this.#pages--
      this.#plan()
    }
  }

  /** Something may have changed. `looking`: somebody just came to look. */
  async refresh(looking = false): Promise<void> {
    this.#looking ||= looking
    // What is on its way may not have seen the change.
    if (this.#asking !== undefined) this.#again = true
    else this.#asking = this.#ask().finally(() => { this.#asking = undefined })
    return this.#asking
  }

  /** The same, unless nobody would see it. */
  notice(looking = false): void {
    if (this.#wanted) void this.refresh(looking)
  }

  get #wanted(): boolean {
    return !this.#closed && document.visibilityState !== 'hidden' && (this.#pages > 0 || this.#marks())
  }

  async #ask(): Promise<void> {
    do {
      const looking = this.#looking
      this.#again = this.#looking = false
      // Some answers cost more, and only the page shows them.
      const answer = await settle(() => this.#call('view', { seen: this.#state.view?.revision, looking, open: this.#pages > 0 }))
      if (!answer.ok) this.#set({ problem: answer.error })
      else this.#set({ problem: null, ...'projects' in answer.value && { view: answer.value } })
    } while (this.#again)
    this.#plan()
  }

  #plan(): void {
    clearTimeout(this.#timer)
    if (!this.#wanted) return
    const { view } = this.#state
    const busy = this.#acting > 0 || view !== null && (view.checking !== null || view.cleanup.running || view.projects.some(({ doing }) => doing !== null))
    this.#timer = setTimeout(() => { this.notice() }, busy ? SOON_MS : LATER_MS)
  }

  /** Have something done. The page shows meanwhile how it goes. */
  async act<M extends keyof Methods>(method: M, params: Methods[M]['params']): Promise<Answer<Methods[M]['value']>> {
    this.#acting++
    const asked = settle(() => this.#call(method, params))
    void this.refresh()
    const answer = await asked
    this.#acting--
    await this.refresh()
    return answer
  }

  tell(notice: Notice): void {
    this.#set({ notice: { ...notice, id: ++this.#notices } })
  }

  dismiss = (): void => { this.#set({ notice: null }) }

  close(): void {
    this.#closed = true
    clearTimeout(this.#timer)
  }

  #set(part: Partial<State>): void {
    if (Object.entries(part).every(([key, value]) => this.#state[key as keyof State] === value)) return
    this.#state = { ...this.#state, ...part }
    for (const listener of this.#listeners) listener()
  }
}

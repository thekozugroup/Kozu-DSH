// The models a service offers, as it last said. Nothing here knows a model by itself.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Model } from './services'

const FRESH_MS = 3600_000
const RETRY_MS = 60_000

export class Catalogue {
  private models: Model[] | undefined
  private nextLoad = 0
  private loading: Promise<Model[]> | undefined

  /**
   * @param file - keeps the list for the next start.
   * @param changed - the service now offers something else than last told.
   */
  constructor(
    private readonly file: string,
    private readonly load: () => Promise<Model[]>,
    private readonly changed: () => void,
    private readonly warn: (message: string) => void,
  ) {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      if (Array.isArray(saved) && saved.length > 0) this.models = saved
    } catch {
      // Not there yet, or unreadable: the service is asked.
    }
  }

  /** The list at hand, renewed behind the caller's back when it is old. */
  async list(): Promise<Model[]> {
    if (!this.models) return this.renew()
    if (Date.now() >= this.nextLoad) this.renew().catch(() => {})
    return this.models
  }

  /** Without asking the service. */
  known(id: string): Model | undefined {
    return this.models?.find(model => model.id === id)
  }

  /** shortcut: a caller that gives up still waits for the first list ever, 20 seconds at most. */
  async find(id: string): Promise<Model | undefined> {
    return this.known(id) ?? (await this.renew()).find(model => model.id === id)
  }

  private renew(): Promise<Model[]> {
    this.loading ??= this.load().then((models) => {
      this.nextLoad = Date.now() + FRESH_MS
      const text = JSON.stringify(models)
      const before = this.models
      this.models = models
      if (text !== JSON.stringify(before)) {
        this.save(text)
        if (before) this.changed()
      }
      return models
    }, (error) => {
      this.nextLoad = Date.now() + RETRY_MS
      throw error
    }).finally(() => { this.loading = undefined })
    return this.loading
  }

  private save(text: string): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
      writeFileSync(`${this.file}.new`, text, { mode: 0o600 })
      renameSync(`${this.file}.new`, this.file)
    } catch (error) {
      this.warn(`the list of models could not be kept: ${(error as Error).message}`)
    }
  }
}

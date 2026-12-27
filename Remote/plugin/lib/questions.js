// @ts-check
/**
 * Approvals and questions of sessions on devices.
 *
 * A device waits for an answer without a limit and asks again whenever this
 * Host connects to it. So a card shows in every open window, the first answer
 * goes to the device, and one that gets lost on the way brings the card back.
 */

/** How a person declines a question. Any other rejection is a fault of the window. */
const DECLINED = new Set(['ASK_CANCELLED', 'ASK_TIMED_OUT'])
const RESULT = '$events/result'

/**
 * @typedef {import('./mirror.js').Mirror} Mirror
 * @typedef {import('./mirror.js').Frame} Frame
 * @typedef {import('./feed.js').Feed<any>} Feed
 */

export class Questions {
  /** The event stream of each open window, by the identity this Host gave it. @type {Map<string, Feed>} */
  #windows = new Map()
  /** Open questions, and the windows that show them. @type {Map<string, { mirror: Mirror, windows: Set<string> }>} */
  #open = new Map()

  /**
   * @param {(message: string) => void} log
   * @param {(text: string) => void} notice - tells the person.
   */
  constructor(log, notice) {
    this.log = log
    this.notice = notice
  }

  /**
   * Send one frame to every window.
   * @param {Frame} frame
   */
  broadcast(frame) {
    for (const feed of this.#windows.values()) feed.push(frame)
  }

  /**
   * A window opened its event stream.
   * @param {string} window
   * @param {Feed} feed
   */
  joined(window, feed) {
    this.#windows.set(window, feed)
    for (const [eventId, question] of this.#open) {
      const frame = question.mirror.waiting.get(eventId)
      if (frame === undefined) continue
      question.windows.add(window)
      feed.push(frame)
    }
  }

  /** @param {string} window */
  left(window) {
    this.#windows.delete(window)
    for (const question of this.#open.values()) question.windows.delete(window)
  }

  /**
   * @param {Mirror} mirror
   * @param {Frame} frame
   */
  ask(mirror, frame) {
    const open = this.#open.get(frame.eventId)
    // An id names one question of one device, and no other can take it over.
    if (open !== undefined && open.mirror !== mirror) return
    this.withdraw(mirror, frame.eventId)
    this.#open.set(frame.eventId, { mirror, windows: new Set(this.#windows.keys()) })
    this.broadcast(frame)
  }

  /**
   * Take a card away.
   * @param {Mirror} mirror - of the device that asked.
   * @param {string} eventId
   * @param {string} [except] - the window that answered closes its own card.
   */
  withdraw(mirror, eventId, except) {
    const question = this.#open.get(eventId)
    if (question?.mirror !== mirror) return
    this.#open.delete(eventId)
    for (const window of question.windows) if (window !== except) this.#windows.get(window)?.push({ type: 'cancel', eventId })
  }

  /**
   * @param {any} args - what a window sent to `$events/result`.
   * @returns {boolean} whether the question came from a device.
   */
  answer({ clientId: window, eventId, outcome }) {
    const question = this.#open.get(eventId)
    if (question === undefined) return false
    const { mirror } = question
    const frame = mirror.waiting.get(eventId)
    const given = outcome?.kind === 'result' || (outcome?.kind === 'rejected' && DECLINED.has(outcome.error?.code))
    if (!given) {
      // Passed on, this would deny the request. Without it, the device keeps waiting.
      question.windows.delete(window)
      return true
    }
    mirror.waiting.delete(eventId)
    this.withdraw(mirror, eventId, window)
    // The window must not wait: an error here would make it drop its whole connection.
    const { clientId, device } = mirror
    device.call(RESULT, { args: { clientId, eventId, outcome } }).then((result) => {
      if (result.ok) return
      this.log(`${device.info.name} did not get an answer: ${result.error.message}`)
      // After a lost connection the device asks again by itself.
      if (frame === undefined || clientId === undefined || mirror.clientId !== clientId || !device.online) return
      mirror.waiting.set(eventId, frame)
      this.ask(mirror, frame)
      this.notice(`${device.info.name} did not get your answer, so it asks again.`)
    }).catch((/** @type {unknown} */ error) => { this.log(String(error)) })
    return true
  }

  /** End every event stream; the windows open new ones. */
  end() {
    for (const feed of this.#windows.values()) feed.end()
  }
}

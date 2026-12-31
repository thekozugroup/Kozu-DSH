// @ts-check
/**
 * Two short instructions for the model, one for each switch. They are constant, so a session reads them once and then
 * from the cache. Presets with a prompt of their own, such as Chat and Minimal, do not get them.
 */

/** How long an answer is. */
export const SHORT_ANSWERS = 'Final answer to the user: only what was asked, result first, and what they need to act on it. '
  + 'No greeting, restated question, unrequested background or closing offer. '
  + 'Do not paste code you wrote to a file unless asked; always give its file and line. '
  + 'End briefly with anything that failed, was skipped, assumed or not checked.'

/** How much code a task needs. */
export const LESS_CODE = 'Write the least code that fully does the task. '
  + 'Reuse project code first, then platform features, the standard library or installed dependencies. '
  + 'No options or abstractions nobody asked for. Update every affected caller, test and config. '
  + 'Bug fix: grep every caller of the function you change, then fix the cause once in the shared code. '
  + 'New non-trivial logic or a fixed bug gets one small test. '
  + 'Never omit input validation, error handling that prevents data loss, security or accessibility.'

/** After DSH's own rule on updates about the progress, and before its texts about tools. */
const ORDER = 150

/** @param {any} ctx @param {any} config */
export function addRules(ctx, config) {
  const rules = [
    { name: 'token:answers', isOn: config.shortAnswers, text: SHORT_ANSWERS, start: 'Final answer to the user' },
    { name: 'token:code', isOn: config.lessCode, text: LESS_CODE, start: 'Write the least code' },
  ]
  // A session can run without a system prompt of DSH.
  ctx.inject(['systemPrompt'], (/** @type {any} */ scope) => {
    /** What takes a rule away again. @type {Map<string, () => void>} */
    const active = new Map()
    const update = () => {
      for (const { name, isOn, text, start } of rules) {
        const remove = active.get(name)
        if (isOn.get() === (remove !== undefined)) continue
        remove?.()
        if (remove !== undefined) active.delete(name)
        else active.set(name, scope.systemPrompt.section({ name, order: ORDER, interpolate: false, text, retirement: `The instructions that begin with "${start}" no longer apply.` }))
      }
    }
    update()
    // Only a listener of the plugin's own context hears of a change.
    scope.effect(() => ctx.on('loader/volatile-update', update))
  })
}

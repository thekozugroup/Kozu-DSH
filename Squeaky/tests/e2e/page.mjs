/** DSH's page in a real browser. It needs Playwright: PLAYWRIGHT is the package.json it is installed next to [default: where Node.js finds it]. */
import { createRequire } from 'node:module'

export function playwright() {
  try {
    return createRequire(process.env.PLAYWRIGHT ?? import.meta.url)('playwright')
  } catch {
    return undefined
  }
}

const greeted = new WeakSet()

/** @param {import('./lab.mjs').Lab} lab */
export async function openPage(lab, { scheme = 'light', width = 1280, height = 860, scale = 1 } = {}) {
  const browser = await playwright().chromium.launch(process.platform === 'darwin' ? { channel: 'chrome' } : {})
  try {
    const page = await browser.newPage({ colorScheme: scheme, viewport: { width, height }, deviceScaleFactor: scale, locale: 'en-US' })
    page.setDefaultTimeout(10_000)
    /** What the page wrote to the console, without DSH's own word that a slow computer keeps it waiting. @type {string[]} */
    const said = []
    page.on('console', (message) => {
      const text = message.text().slice(0, 300)
      if (['error', 'warning'].includes(message.type()) && !text.startsWith('[connection] ')) said.push(text)
    })
    page.on('pageerror', (error) => { said.push(String(error.stack).slice(0, 600)) })
    await page.goto(lab.address)
    // DSH greets everybody once, a moment after the rest of the page is there.
    if (!greeted.has(lab)) {
      const button = page.getByRole('button', { name: 'Continue' })
      await button.click({ timeout: 30_000 })
      await button.waitFor({ state: 'detached' })
      greeted.add(lab)
    }
    const sidebar = page.locator('[data-sidebar-list-area]')
    await sidebar.waitFor()
    return { browser, page, sidebar, said }
  } catch (error) {
    await browser.close()
    throw error
  }
}

/** Open Settings on the page of Squeaky, and return the dialog. */
export async function openSettings(page) {
  await page.locator("[data-slot='settings.launcher'] button").first().click()
  await page.getByRole('menuitem', { name: 'Settings' }).first().click()
  const settings = page.getByRole('dialog').last()
  await settings.getByRole('button', { name: 'Squeaky', exact: true }).first().click()
  await settings.getByRole('heading', { name: 'Squeaky' }).waitFor()
  return settings
}

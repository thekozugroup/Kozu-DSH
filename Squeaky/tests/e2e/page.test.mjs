/**
 * Squeaky's page and its marks, as somebody uses them. The tests build on each other.
 * LAB_PICTURES is a folder for a picture of the page when a test fails.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { after, afterEach, before, test } from 'node:test'
import { Lab, until } from './lab.mjs'
import { openPage, openSettings, playwright } from './page.mjs'

const skip = playwright() === undefined && 'Playwright is not installed'
const options = { skip }
const MAC = process.platform === 'darwin'
const HERE = MAC ? 'this Mac' : 'this computer'

/** @type {Lab} */
let lab
let browser, page, sidebar, said, settings
const made = {}
before(async () => {
  if (skip) return
  lab = await Lab.open({ scrubMode: true })
  await lab.sample('solar-tracker', { files: { 'package.json': '{}\n' } })
  await lab.write('solar-tracker', { '.env': 'KEY=1\n', 'node_modules/sun/package.json': '{}\n', 'node_modules/sun/index.js': 3_000_000 })
  await lab.sample('weather-station')
  await lab.sample('recipe-box', { files: { 'package.json': '{}\n' } })
  await lab.write('recipe-box', { 'README.md': '# Recipes\n', '.next/BUILD_ID': '1', '.next/cache/page': 2_000_000 })
  await lab.start()
  for (const name of ['solar-tracker', 'weather-station', 'recipe-box']) made[name] = await lab.thread(name, `Work on ${name}`)
  await lab.view();
  ({ browser, page, sidebar, said } = await openPage(lab))
})
after(async () => { await browser?.close(); await lab?.close() })
let failed = 0
afterEach(async (t) => {
  if (!t.passed && page !== undefined && process.env.LAB_PICTURES !== undefined) await page.screenshot({ path: join(process.env.LAB_PICTURES, `failed-${++failed}.png`) })
})

const named = (role, name) => settings.getByRole(role, { name, exact: true })
/** What has the focus. */
const focus = () => page.evaluate(() => {
  const { ariaLabel, textContent } = document.activeElement
  return (ariaLabel ?? textContent).trim()
})
const focused = name => until(`the focus on ${name}`, async () => await focus() === name, 5000)
const press = async (...keys) => { for (const key of keys) await page.keyboard.press(key) }
/** Move on with Tab until this has the focus. */
const reach = (name, key = 'Tab') => until(`the focus on ${name}`, async () => { await press(key); return await focus() === name }, 10_000)
const message = text => page.getByText(text).last().waitFor()
const question = () => page.getByRole('dialog').last()
/** Until only Settings is open. */
const answered = () => until('the question to be gone', async () => await page.getByRole('dialog').count() === 1)
const there = (...parts) => existsSync(join(lab.projects, ...parts))

test('threads of a project that is backed up have a mark', options, async () => {
  const mark = name => sidebar.locator(`[data-row-key='session:${made[name].id}']`).getByRole('img', { name: /backed up/i })
  for (const name of ['solar-tracker', 'weather-station', 'recipe-box']) {
    if (await sidebar.getByText(`Work on ${name}`).count() === 0) await sidebar.getByText(name, { exact: true }).click()
    await sidebar.getByText(`Work on ${name}`).waitFor()
  }
  await mark('solar-tracker').waitFor()
  await mark('weather-station').waitFor()
  assert.equal(await mark('recipe-box').count(), 0)
})

test('the page says which project is on the server, and what is not', options, async () => {
  settings = await openSettings(page)
  await settings.getByText('2 of 3 projects are fully backed up').waitFor()
  await settings.getByText(`1 changed file is only on ${HERE}.`).waitFor()
  assert.deepEqual([await named('checkbox', 'solar-tracker').count(), await named('checkbox', 'recipe-box').count()], [1, 0], 'only what is backed up can be chosen')
  await named('button', 'Details of solar-tracker').click()
  await settings.getByText('github.com/alex/solar-tracker, branch main').waitFor()
  await settings.getByText('.env').first().waitFor()
  await named('button', 'Details of solar-tracker').click()
  assert.equal(await settings.getByText('github.com/alex/solar-tracker').count(), 0)
  await named('button', 'Show the one that is not').click()
  assert.equal(await focus(), 'Not backed up')
})

test('a project goes and comes back with the keyboard alone', options, async () => {
  const ask = async () => {
    await press('ArrowDown')
    await page.getByRole('menuitem', { name: 'Move to Trash…' }).waitFor()
    await press('End', 'Enter')
    await question().getByText('Move “solar-tracker” to the Trash?').waitFor()
  }
  await named('button', 'More actions for solar-tracker').focus()
  await ask()
  assert.equal(await focus(), 'Cancel', 'Return alone removes nothing')
  await press('Escape')
  await focused('More actions for solar-tracker')
  assert.ok(there('solar-tracker'))

  await ask()
  await reach('Move to Trash')
  await press('Enter')
  await message('“solar-tracker” is in the Trash')
  assert.ok(!there('solar-tracker'))
  await focused('Backed up')
  await reach('Put back solar-tracker')
  await press('Enter')
  await message('“solar-tracker” is back')
  assert.ok(there('solar-tracker', '.env'))
  assert.equal(await page.evaluate(() => document.activeElement?.closest('.ksq-page') !== null), true, 'the focus is still in the page')
  await named('checkbox', 'solar-tracker').waitFor()
})

test('several projects go at once with the keys of Finder, and all come back', options, async () => {
  await named('button', 'Select all').click()
  await settings.getByText(/^2 selected/).waitFor()
  await press(MAC ? 'Meta+Backspace' : 'Delete')
  await question().getByText('Move 2 projects to the Trash?').waitFor()
  await question().getByRole('button', { name: 'Move to Trash' }).click()
  await message('2 projects are in the Trash')
  assert.ok(!there('weather-station') && there('recipe-box'))
  await press(MAC ? 'Meta+z' : 'Control+z')
  await message('2 projects are back')
  assert.ok(there('solar-tracker') && there('weather-station'))
})

test('names of one\'s own say what is private', options, async () => {
  await lab.write('weather-station', { 'customers-may.csv': 'Kim,Oslo\n', 'plan.md': 'x\n' })
  await named('button', 'Check again').click()
  await settings.getByText(`2 new files are only on ${HERE}.`).waitFor()
  await named('button', 'Edit…').click()
  const names = question().getByRole('textbox', { name: 'Names' })
  await names.fill('*')
  await question().getByRole('button', { name: 'Save' }).click()
  await question().getByRole('alert').getByText('* fits every file. Add a part of the name.').waitFor()
  await names.fill('customers-*.csv')
  await question().getByRole('button', { name: 'Save' }).click()
  await answered()
  await settings.getByText(`1 new file is only on ${HERE}.`).waitFor()

  await named('button', 'Details of weather-station').click()
  await named('button', 'Count as private: new files of weather-station…').click()
  await question().getByRole('checkbox', { name: 'plan.md' }).click()
  await question().getByRole('button', { name: 'Count as private' }).click()
  await answered()
  await settings.getByText(`Everything committed is on github.com. 2 private files are only on ${HERE}.`).waitFor()
  await named('checkbox', 'weather-station').waitFor()
  await settings.getByText('2 names of your own count as private.', { exact: false }).waitFor()
})

test('many projects still fit into the question', options, async () => {
  const many = async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    const { value } = body.result
    if (value.projects !== undefined) {
      const [safe] = value.projects.filter(({ report }) => report?.state === 'backedUp')
      value.projects = Array.from({ length: 20 }, (_, index) => ({ ...safe, id: `copy-${index}`, title: `copy-${index}`, report: { ...safe.report, path: `/copy/${index}` } }))
    }
    await route.fulfill({ response, json: body })
  }
  await page.route('**/squeaky/view', many)
  await page.setViewportSize({ width: 1280, height: 700 })
  await named('button', 'Check again').click()
  await named('checkbox', 'copy-19').waitFor()
  await named('button', 'Select all').click()
  await named('button', 'Move to Trash…').click()
  const inside = async (what) => {
    const { y, height } = await what.boundingBox()
    assert.ok(y >= 0 && y + height <= 700, `${y} to ${y + height}`)
  }
  await question().getByRole('button', { name: 'Show all 20' }).click()
  await inside(question().getByText('Move 20 projects to the Trash?'))
  await inside(question().getByRole('button', { name: 'Cancel' }))
  await inside(question().getByRole('button', { name: 'Move to Trash' }))
  await press('Escape')
  await answered()
  await page.unroute('**/squeaky/view', many)
  await page.setViewportSize({ width: 1280, height: 860 })
  await named('button', 'Check again').click()
  await named('checkbox', 'solar-tracker').waitFor()
})

test('caches go for the projects that are chosen', options, async () => {
  await settings.getByRole('tab', { name: 'Projects' }).focus()
  await press('ArrowRight')
  await until('the other tab', async () => await settings.getByRole('tab', { name: 'Cleanup' }).getAttribute('aria-selected') === 'true')
  await settings.getByText('2 MB in 1 project. Your tools make them again.').waitFor()
  await named('button', 'Clear caches of projects…').click()
  await question().getByText('2 MB in all').waitFor()
  await question().getByRole('checkbox', { name: 'recipe-box' }).click()
  await question().getByText('0 bytes in all').waitFor()
  await question().getByRole('checkbox', { name: 'recipe-box' }).click()
  await question().getByRole('button', { name: 'Clear' }).click()
  await message('2 MB of caches cleared in “recipe-box”')
  assert.ok(!there('recipe-box', '.next') && there('recipe-box', 'README.md'))
})

test('a cleanup is shown before it happens', options, async () => {
  await named('button', 'Clean up…').click()
  await question().getByText('There is nothing to clean up').waitFor()
  await focused('Done')
  await press('Enter')
  await answered()
  await focused('Clean up…')
})

test('everything fits in a narrow window', options, async () => {
  await page.setViewportSize({ width: 400, height: 800 })
  for (const tab of ['Cleanup', 'Projects']) {
    await settings.getByRole('tab', { name: tab }).click()
    if (tab === 'Projects') await named('button', 'Details of solar-tracker').click()
    const wide = await settings.locator('.ksq-page').evaluate((page) => {
      const edge = page.getBoundingClientRect()
      return [...page.querySelectorAll('*')].filter(({ className }) => typeof className === 'string' && className.includes('ksq-')).filter((element) => {
        const { left, right } = element.getBoundingClientRect()
        return left < edge.left - 1 || right > edge.right + 1
      }).map(({ className }) => className)
    })
    assert.deepEqual(wide, [], tab)
  }
  await page.setViewportSize({ width: 1280, height: 860 })
})

test('a new thread gets the words for backing a project up', options, async () => {
  await named('button', 'More actions for recipe-box').click()
  await page.getByRole('menuitem', { name: 'Back up in a new thread…' }).click()
  await settings.waitFor({ state: 'detached' })
  await page.getByText(`What Squeaky found: 1 changed file is only on ${HERE}.`).first().waitFor()
  assert.equal((await lab.dsh.call('session/list', { _request: {} })).items.filter(({ blank }) => !blank).length, 3, 'nothing is sent')
})

test('without Scrub mode there is no list and no mark', options, async () => {
  settings = await openSettings(page)
  await settings.getByRole('switch', { name: 'Scrub mode' }).click()
  await until('the list to be gone', async () => await named('button', 'Details of solar-tracker').count() === 0)
  await press('Escape')
  await settings.waitFor({ state: 'detached' })
  assert.equal(await sidebar.getByRole('img', { name: /backed up/i }).count(), 0)
})

test('the console of the page said nothing', options, () => { assert.deepEqual(said, []) })

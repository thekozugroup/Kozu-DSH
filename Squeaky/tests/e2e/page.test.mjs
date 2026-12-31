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
const HERE = process.platform === 'darwin' ? 'this Mac' : 'this computer'

/** @type {Lab} */
let lab
let browser, page, sidebar, said, settings
const made = {}
before(async () => {
  if (skip) return
  lab = await Lab.open({ scrubMode: true })
  await lab.sample('solar-tracker', { files: { 'package.json': '{}\n' } })
  await lab.write('solar-tracker', { '.env': 'KEY=1\n', 'node_modules/sun/index.js': 3_000_000 })
  await lab.sample('weather-station')
  await lab.sample('recipe-box')
  await lab.write('recipe-box', { 'README.md': '# Recipes\n' })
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
const press = async (...keys) => { for (const key of keys) await page.keyboard.press(key) }
/** Move on with Tab until this has the focus. */
const reach = (name, key = 'Tab') => until(`the focus on ${name}`, async () => { await press(key); return await focus() === name }, 10_000)
const message = text => page.getByText(text).last().waitFor()
const question = () => page.getByRole('dialog').last()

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
  await settings.getByText('github.com/alex/solar-tracker').waitFor()
  await settings.getByText('.env', { exact: true }).waitFor()
  await named('button', 'Details of solar-tracker').click()
  assert.equal(await settings.getByText('github.com/alex/solar-tracker').count(), 0)
})

test('a project goes and comes back with the keyboard alone', options, async () => {
  await named('button', 'More actions for solar-tracker').focus()
  await press('ArrowDown')
  await page.getByRole('menuitem', { name: 'Move to Trash…' }).waitFor()
  await press('End', 'Enter')
  await question().getByText('Move “solar-tracker” to the Trash?').waitFor()
  assert.equal(await focus(), 'Cancel', 'Return alone removes nothing')
  await press('Escape')
  await until('the focus where it was', async () => await focus() === 'More actions for solar-tracker')
  assert.ok(existsSync(join(lab.projects, 'solar-tracker')))

  await press('ArrowDown')
  await page.getByRole('menuitem', { name: 'Move to Trash…' }).waitFor()
  await press('End', 'Enter')
  await question().getByText('Move “solar-tracker” to the Trash?').waitFor()
  await press('Tab')
  assert.equal(await focus(), 'Move to Trash')
  await press('Enter')
  await message('“solar-tracker” is in the Trash')
  assert.ok(!existsSync(join(lab.projects, 'solar-tracker')))
  assert.equal(await focus(), 'Backed up')
  await reach('Put back solar-tracker')
  await press('Enter')
  await message('“solar-tracker” is back')
  assert.ok(existsSync(join(lab.projects, 'solar-tracker', '.env')))
  assert.notEqual(await focus(), '', 'the focus is still in the page')
  await named('checkbox', 'solar-tracker').waitFor()
})

test('several projects go at once, and Undo brings them all back', options, async () => {
  await named('button', 'Select all').click()
  await settings.getByText('2 selected').waitFor()
  await named('button', 'Move to Trash…').click()
  await question().getByRole('button', { name: 'Move to Trash' }).click()
  await message('2 projects are in the Trash')
  assert.ok(!existsSync(join(lab.projects, 'weather-station')) && existsSync(join(lab.projects, 'recipe-box')))
  await page.getByRole('button', { name: 'Undo' }).click()
  await message('2 projects are back')
  assert.ok(existsSync(join(lab.projects, 'solar-tracker')) && existsSync(join(lab.projects, 'weather-station')))
})

test('a name of one\'s own says what is private', options, async () => {
  await lab.write('weather-station', { 'customers-may.csv': 'Kim,Oslo\n' })
  await named('button', 'Check again').click()
  await settings.getByText(`1 new file is only on ${HERE}.`).waitFor()
  await named('button', 'Edit…').click()
  const names = question().getByRole('textbox', { name: 'Names' })
  await names.fill('*')
  await question().getByRole('button', { name: 'Save' }).click()
  await question().getByRole('alert').getByText('* fits every file. Add a part of the name.').waitFor()
  await names.fill('customers-*.csv')
  await question().getByRole('button', { name: 'Save' }).click()
  await settings.getByText(`1 private file is only on ${HERE}.`, { exact: false }).last().waitFor()
  await named('checkbox', 'weather-station').waitFor()
  await settings.getByText('1 name of your own counts as private.', { exact: false }).waitFor()
})

test('a cleanup is shown before it happens', options, async () => {
  await settings.getByRole('tab', { name: 'Projects' }).focus()
  await press('ArrowRight')
  await until('the other tab', async () => await settings.getByRole('tab', { name: 'Cleanup' }).getAttribute('aria-selected') === 'true')
  await named('button', 'Clean up…').click()
  await question().getByText('There is nothing to clean up').waitFor()
  await until('the focus on Done', async () => await focus() === 'Done')
  await press('Enter')
  await until('the question to be gone', async () => await page.getByRole('dialog').count() === 1)
  assert.equal(await focus(), 'Clean up…')
})

test('everything fits in a narrow window', options, async () => {
  await page.setViewportSize({ width: 420, height: 800 })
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

test('without Scrub mode there is no list and no mark', options, async () => {
  await settings.getByRole('switch', { name: 'Scrub mode' }).click()
  await until('the list to be gone', async () => await named('button', 'Details of solar-tracker').count() === 0)
  await press('Escape')
  await settings.waitFor({ state: 'detached' })
  assert.equal(await sidebar.getByRole('img', { name: /backed up/i }).count(), 0)
})

test('the console of the page said nothing', options, () => { assert.deepEqual(said, []) })

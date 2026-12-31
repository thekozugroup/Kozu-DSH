// The pictures of docs/squeaky.md and of the plugin's page in DSH: node guide.mjs <folder>. Not part of `main`.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { Lab } from '../../Squeaky/tests/e2e/lab.mjs'
import { openPage, openSettings } from '../../Squeaky/tests/e2e/page.mjs'

const to = process.argv[2]
mkdirSync(to, { recursive: true })
const HOUR = 3_600_000
const DAY = 24 * HOUR
/** Threads, and how long ago each was. */
const THREADS = [
  [94 * DAY, 'trail-map', 'Draw the lakes'], [40 * DAY, 'scans', 'Name the receipts'], [31 * DAY, 'solar-tracker', 'Faster charts'],
  [28 * DAY, 'solar-tracker', 'Export to CSV'], [26 * DAY, 'solar-tracker', 'Panels by season'], [15 * DAY, 'weather-station', 'Rain in millimetres'],
  [12 * DAY, 'weather-station', 'Show wind gusts'], [5 * DAY, 'field-notes', 'Sort by date'], [DAY + 2 * HOUR, 'photo-sorter', 'Find duplicates'], [2 * HOUR, 'recipe-box', 'Scale servings'],
]
/** The window of Settings alone, as tall as what it shows. */
const alone = height => `
  #root { visibility: hidden !important }
  [class$=_overlay] > :not([role=dialog]) { display: none !important }
  [role=dialog] { height: ${height}px !important; max-height: none !important; border-radius: 0 !important; box-shadow: none !important }`

const lab = await Lab.open({ scrubMode: true })
let page
try {
  await lab.sample('solar-tracker', { files: { 'package.json': '{}\n' }, ago: 26 * DAY })
  await lab.write('solar-tracker', { '.env': 'KEY=1\n', 'node_modules/vite/package.json': '{}\n', 'node_modules/vite/chunk.js': 48_000_000 })
  await lab.sample('weather-station', { ago: 12 * DAY })
  await lab.write('weather-station', { '.env': 'KEY=1\n', 'server.pem': 'KEY\n', 'readings.csv': 3_400_000 })
  await lab.commit('weather-station', 'Keep the readings of May', 12 * DAY)
  await lab.run('weather-station', ['push', '-q'], 12 * DAY)
  await lab.sample('trail-map', { ago: 94 * DAY })
  await lab.sample('recipe-box', { files: { 'package.json': '{}\n' }, ago: DAY })
  await lab.write('recipe-box', { 'src/index.js': 'changed\n', 'ideas.md': 'x\n', 'shopping.md': 'x\n', '.next/BUILD_ID': '1', '.next/cache/page': 31_000_000 })
  await lab.sample('photo-sorter', { ago: 9 * DAY })
  for (const what of ['Read EXIF dates', 'Skip duplicates']) { await lab.write('photo-sorter', { 'src/index.js': what }); await lab.commit('photo-sorter', what, DAY) }
  await lab.sample('field-notes', { pushed: false, ago: 5 * DAY })
  await lab.write('scans', { 'letter.pdf': 2_400_000 })
  for (const [ago, project, title] of THREADS) {
    await lab.start(-ago)
    await lab.thread(project, title)
    await lab.stop()
  }
  await lab.start()
  await lab.ask('check', {})
  await lab.view()

  const opened = await openPage(lab, { height: 900, scale: 2 })
  const { browser, sidebar, said } = opened
  page = opened.page
  for (const [name, thread] of [['solar-tracker', 'Panels by season'], ['weather-station', 'Show wind gusts'], ['photo-sorter', 'Find duplicates'], ['recipe-box', 'Scale servings']]) {
    if (await sidebar.getByText(thread).count() === 0) await sidebar.getByText(name, { exact: true }).first().click()
  }
  await pause(500)
  await page.getByText('Show wind gusts').first().hover()
  await pause(1000)
  await page.screenshot({ path: join(to, 'squeaky-sidebar.png'), clip: { x: 0, y: 0, width: 530, height: 760 } })

  await page.setViewportSize({ width: 1010, height: 1700 })
  const dialog = await openSettings(page)
  const style = await page.addStyleTag({ content: '/**/' })
  const tall = async (height) => {
    await style.evaluate((node, text) => { node.textContent = text }, height === undefined ? '' : alone(height))
    await page.mouse.move(5, 5)
    await pause(400)
  }
  /** Down to the end of a group. */
  const shot = async (name, group) => {
    await tall(1690)
    const [{ y }, last] = [await dialog.boundingBox(), await dialog.getByRole('region', { name: group }).boundingBox()]
    await tall(Math.ceil(last.y + last.height - y + 24))
    await dialog.screenshot({ path: join(to, `${name}.png`) })
  }
  await shot('projects', 'Not backed up')
  await dialog.getByRole('button', { name: 'Details of solar-tracker' }).click()
  await shot('squeaky-projects', /^Backed up/)
  await tall()
  await dialog.getByRole('tab', { name: 'Cleanup' }).click()
  await dialog.getByRole('button', { name: 'Clean up: Never' }).click()
  await page.getByRole('menuitemradio', { name: 'Every week' }).or(page.getByRole('menuitem', { name: 'Every week' })).click()
  await dialog.getByText('Next time', { exact: false }).waitFor()
  await shot('squeaky-cleanup', 'Clean up now')
  console.log(said.length === 0 ? 'the console said nothing' : said.join('\n'))
  await browser.close()
} catch (error) {
  await page?.screenshot({ path: join(to, 'guide-failed.png') })
  throw error
} finally {
  await lab.close()
}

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
/** When each project was last used, which a new DSH cannot have by itself. */
const USED = { 'solar-tracker': 26 * DAY, 'weather-station': 12 * DAY, 'trail-map': 94 * DAY, 'recipe-box': 2 * HOUR, 'photo-sorter': DAY, 'field-notes': 5 * DAY, scans: 40 * DAY }
const THREADS = [
  ['trail-map', 'Draw the lakes'], ['scans', 'Name the receipts'], ['field-notes', 'Sort by date'], ['photo-sorter', 'Find duplicates'],
  ['weather-station', 'Rain in millimetres'], ['weather-station', 'Show wind gusts'], ['recipe-box', 'Scale servings'],
  ['solar-tracker', 'Faster charts'], ['solar-tracker', 'Export to CSV'], ['solar-tracker', 'Angle the panels by season'],
]
/** The window of Settings alone, as tall as what it shows. */
const alone = height => `
  #root { visibility: hidden !important }
  [class$=_overlay] > :not([role=dialog]) { display: none !important }
  [role=dialog] { height: ${height}px !important; max-height: none !important; border-radius: 0 !important; box-shadow: none !important }`

const lab = await Lab.open({ scrubMode: true, cleanup: 'weekly' })
let page
try {
  await lab.sample('solar-tracker', { files: { 'package.json': '{}\n' }, ago: 26 * DAY })
  await lab.write('solar-tracker', { '.env': 'KEY=1\n', 'node_modules/vite/chunk.js': 48_000_000 })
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
  await lab.start()
  for (const [project, title] of THREADS) await lab.thread(project, title)
  await lab.view()

  const opened = await openPage(lab, { height: 900, scale: 2 })
  const { browser, sidebar, said } = opened
  page = opened.page
  await page.route('**/squeaky/view', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    for (const project of body.result?.value?.projects ?? []) project.usedAt = Date.now() - (USED[project.title] ?? 0)
    await route.fulfill({ response, json: body })
  })
  await page.reload()
  await sidebar.waitFor()
  await pause(1000)
  for (const [name, thread] of [['solar-tracker', 'Angle the panels by season'], ['weather-station', 'Show wind gusts'], ['photo-sorter', 'Find duplicates']]) {
    if (await sidebar.getByText(thread).count() === 0) await sidebar.getByText(name, { exact: true }).first().click()
  }
  await pause(500)
  await page.getByText('Angle the panels by season').first().hover()
  await pause(1000)
  await page.screenshot({ path: join(to, 'squeaky-sidebar.png'), clip: { x: 0, y: 0, width: 530, height: 760 } })

  await page.setViewportSize({ width: 1010, height: 1700 })
  const dialog = await openSettings(page)
  const style = await page.addStyleTag({ content: alone(1290) })
  const shot = async (name, height) => {
    await style.evaluate((node, text) => { node.textContent = text }, alone(height))
    await page.mouse.move(5, 5)
    await pause(400)
    await dialog.screenshot({ path: join(to, `${name}.png`) })
  }
  await shot('projects', 1080)
  await dialog.getByRole('button', { name: 'Details of solar-tracker' }).click()
  await shot('squeaky-projects', 1290)
  await dialog.getByRole('tab', { name: 'Cleanup' }).click()
  await shot('squeaky-cleanup', 1000)
  console.log(said.length === 0 ? 'the console said nothing' : said.join('\n'))
  await browser.close()
} catch (error) {
  await page?.screenshot({ path: join(to, 'guide-failed.png') })
  throw error
} finally {
  await lab.close()
}

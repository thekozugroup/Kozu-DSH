// Pictures of Squeaky in a real DSH on this computer: node pictures.mjs <folder>. Not part of `main`.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { Lab } from '../../Squeaky/tests/e2e/lab.mjs'
import { openPage, openSettings } from '../../Squeaky/tests/e2e/page.mjs'

const to = process.argv[2]
mkdirSync(to, { recursive: true })
const lab = await Lab.open({ scrubMode: true })
const said = []
try {
  await lab.sample('solar-tracker', { files: { 'package.json': '{}\n' } })
  await lab.write('solar-tracker', { '.env': 'KEY=1\n', 'node_modules/vite/package.json': '{}\n', 'node_modules/vite/chunk.js': 48_000_000 })
  await lab.sample('weather-station')
  await lab.write('weather-station', { '.env': 'KEY=1\n', 'server.pem': 'KEY\n' })
  await lab.sample('recipe-box', { files: { 'package.json': '{}\n' } })
  await lab.write('recipe-box', { 'src/index.js': 'changed\n', 'ideas.md': 'x\n', 'tmp_squeaky_lab.py': 'print(1)\n', '.next/BUILD_ID': '1', '.next/cache/page': 31_000_000 })
  await lab.sample('field-notes', { pushed: false })
  await lab.write('scans', { 'letter.pdf': 2_400_000 })
  await lab.start()
  for (const [project, title] of [['scans', 'Name the receipts'], ['field-notes', 'Sort by date'], ['weather-station', 'Show wind gusts'], ['solar-tracker', 'Angle the panels by season'], ['recipe-box', 'Scale servings']]) await lab.thread(project, title)
  await lab.view()

  for (const scheme of ['light', 'dark']) {
    const { browser, page, sidebar, said: says } = await openPage(lab, { scheme, scale: 2 })
    globalThis.page = page
    const shot = name => page.screenshot({ path: join(to, `${name}-${scheme}.png`) })
    for (const name of ['solar-tracker', 'weather-station', 'field-notes']) await sidebar.getByText(name, { exact: true }).first().click()
    await pause(500)
    await page.getByText('Angle the panels by season').first().hover()
    await pause(900)
    await shot('sidebar')
    const settings = await openSettings(page)
    await pause(1500)
    await settings.getByRole('button', { name: 'Details of solar-tracker' }).click()
    await pause(400)
    await shot('projects')
    await settings.getByRole('checkbox', { name: 'solar-tracker' }).click()
    await settings.getByRole('button', { name: 'Move to Trash…' }).click()
    await pause(500)
    await shot('remove')
    await page.keyboard.press('Escape')
    await settings.getByRole('tab', { name: 'Cleanup' }).click()
    await pause(500)
    await shot('cleanup')
    said.push(...says)
    await browser.close()
  }
} catch (error) {
  await globalThis.page?.screenshot({ path: join(to, 'failed.png') })
  throw error
} finally {
  await lab.close()
}
console.log(said.length === 0 ? 'the console said nothing' : said.join('\n'))

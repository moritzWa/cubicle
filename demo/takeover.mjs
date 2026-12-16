// Plays the human in the real Cua viewer: signs in on the demo site and records the
// viewer page at 2x with timestamped screenshots. usage: bun takeover.mjs <viewer-url> <outdir>
import { chromium } from 'playwright-core'
import { mkdirSync, writeFileSync } from 'node:fs'
const [url, out] = process.argv.slice(2)
mkdirSync(out + '/frames', { recursive: true })
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH })
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })
await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(url).origin })
const page = await ctx.newPage()
await page.goto(url)
await page.waitForTimeout(4000)
const canvas = await page.$('canvas')
if (!canvas) throw new Error('no canvas in viewer')
const box = await canvas.boundingBox()
const s = box.width / 1280
console.log('canvas', JSON.stringify(box), 'scale', s)
const frames = []
let rec = true
const loop = (async () => {
  while (rec) {
    const t = Date.now() / 1000
    const f = out + '/frames/' + t.toFixed(3) + '.jpg'
    await page.screenshot({ path: f, type: 'jpeg', quality: 92 })
    frames.push({ f, t })
  }
})()
const at = (x, y) => [box.x + x * s, box.y + y * s]
let cur = at(900, 700)
async function moveTo(x, y) {
  const [tx, ty] = at(x, y)
  const n = 22
  for (let i = 1; i <= n; i++) {
    const k = i / n, e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2
    await page.mouse.move(cur[0] + (tx - cur[0]) * e, cur[1] + (ty - cur[1]) * e)
    await page.waitForTimeout(22)
  }
  cur = [tx, ty]
}
async function click(x, y) { await moveTo(x, y); await page.waitForTimeout(150); await page.mouse.down(); await page.mouse.up(); await page.waitForTimeout(300) }
const marks = {}
for (let i = 0; i < 3; i++) {
  const b = page.locator('button', { hasText: /Not\s*now/ })
  if (await b.count()) { await b.first().click(); await page.waitForTimeout(600) } else break
}
const info = await page.evaluate(() => { const els = [...document.querySelectorAll('*')].filter(e => /Not\s*now/.test(e.textContent || '') && e.children.length === 0); return els.map(e => e.tagName + ' ' + e.className + ' ' + JSON.stringify(e.getBoundingClientRect())) })
console.log('toast els', info)
await page.mouse.click(694, 58); await page.waitForTimeout(800)
console.log('toast buttons left', await page.locator('button', { hasText: /Not\s*now/ }).count())
await page.waitForTimeout(1200)
marks.start = Date.now() / 1000
await click(640, 393)
await page.keyboard.type('sam@acme.test', { delay: 70 })
await click(640, 473)
await page.keyboard.type('correct-horse', { delay: 60 })
await page.waitForTimeout(300)
marks.check = Date.now() / 1000
await click(511, 539)
await page.waitForTimeout(500)
await click(640, 603)
marks.signed = Date.now() / 1000
await page.waitForTimeout(3500)
rec = false
await loop
writeFileSync(out + '/frames.json', JSON.stringify({ box, scale: s, marks, frames }, null, 1))
await browser.close()
console.log('frames', frames.length)

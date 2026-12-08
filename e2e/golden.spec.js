// Golden check: the built index.html must produce exactly the recorded outputs.
// Record from a known-good build with: yarn test:e2e --update-snapshots
const fs = require('fs')
const path = require('path')
const { test, expect } = require('@playwright/test')
const acorn = require('acorn')
const bs58check = require('bs58check')
const scrypt = require('scryptsy')
const { ec: EC } = require('elliptic')
const VECTORS = require('./vectors')

const BUILD_HTML = path.resolve(__dirname, '../build/index.html')
const INDEX = 'file://' + BUILD_HTML
const SCRYPT_TIMEOUT = 150000

const readBuild = () => fs.readFileSync(BUILD_HTML, 'utf8')
const byName = name => VECTORS.find(v => v.name === name)

// The page must never touch the network, whatever the test does.
let requests = []
test.beforeEach(() => { requests = [] })
test.afterEach(() => { expect(requests).toEqual([]) })

async function openPage(page, route) {
  const consoleErrors = []
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()) })
  page.on('pageerror', e => consoleErrors.push(String(e)))
  page.on('request', r => {
    const u = r.url()
    if (!/^(file|data|blob):/.test(u)) requests.push(u)
  })
  page.on('websocket', ws => requests.push(ws.url()))
  page.on('dialog', d => d.dismiss())
  await page.goto(INDEX + route)
  return { consoleErrors, requests }
}

async function enterPassphrase(page, v) {
  if (v.ballet) {
    const chars = v.passphrase.replace(/-/g, '').split('')
    for (let i = 0; i < chars.length; i++) {
      await page.locator('.passphrase__real .inputItem').nth(i).fill(chars[i])
    }
  } else {
    await page.locator('.switchbutton').click()
    await page.getByPlaceholder('Enter the cold storage passphrase').fill(v.passphrase)
  }
}

// Recompute an intermediate code's passpoint in Node, independently of the bundle:
// passpoint = scrypt(passphrase, ownerEntropy, 16384, 8, 8, 32) * G, as genIntermediate does.
function intermediateMatchesPassphrase(code, passphrase) {
  const raw = bs58check.decode(code)
  // 0x53 = no lot/sequence (BIP-0038), which is how the passpoint below is computed.
  if (raw[7] !== 0x53) return false
  const ownerEntropy = raw.slice(8, 16)
  const passpoint = Buffer.from(raw.slice(16, 49)).toString('hex')
  const prefactor = scrypt(passphrase.normalize('NFC'), ownerEntropy, 16384, 8, 8, 32)
  const expected = new EC('secp256k1').g.mul(prefactor.toString('hex')).encode('hex', true)
  return passpoint === expected
}

// A WIF decodes to version + 32-byte key (+ 0x01 if compressed); addresses are shorter.
function wifCompressionFlags(values) {
  const flags = []
  for (const v of values) {
    let raw
    try { raw = bs58check.decode(v) } catch (e) { continue }
    if (raw.length === 33) flags.push(false)
    else if (raw.length === 34 && raw[33] === 0x01) flags.push(true)
  }
  return flags
}

const epkBox = page => page.getByPlaceholder(/BIP38 encrypted private key/)
const decryptButton = page => page.locator('a.button', { hasText: /^Decrypt$/ })

async function decrypt(page, code) {
  await epkBox(page).fill(code)
  await decryptButton(page).click()
}

async function verify(page, code) {
  await page.getByPlaceholder(/BIP38 confirmation code/).fill(code)
  await page.locator('a.button', { hasText: /^Verify$/ }).click()
}

// Every input and textarea, hidden ones included.
const inputValues = page => page.evaluate(() => [...document.querySelectorAll('input, textarea')].map(el => el.value))

function snap(obj) {
  return JSON.stringify(obj, null, 2) + '\n'
}

for (const v of VECTORS) {
  test(`vector ${v.name}`, async ({ page }) => {
    const guard = await openPage(page, '#/')
    await enterPassphrase(page, v)
    await (v.kind === 'epk' ? decrypt : verify)(page, v.code)
    await page.locator('.display__success, .display__failed').first().waitFor({ timeout: SCRYPT_TIMEOUT })

    const result = await page.evaluate(() => ({
      status: document.querySelector('.display__success') ? 'success' : 'failed',
      message: (document.querySelector('.display__resulttext') || {}).textContent || '',
      outputs: [...document.querySelectorAll('.outputComponent')]
        .filter(el => el.offsetParent !== null)
        .map(el => [el.querySelector('.outputTitle').textContent, el.querySelector('input').value]),
    }))

    expect(result.status).toBe(v.status)
    const values = result.outputs.map(o => o[1])
    for (const expected of v.mustContain) expect(values).toContain(expected)
    if (v.status === 'success') expect(values.filter(Boolean).length).toBeGreaterThan(10)
    if ('wifCompressed' in v) {
      // Every WIF shown must match the key's compression, or it won't import to the shown address.
      const flags = wifCompressionFlags(values)
      expect(flags.length).toBeGreaterThan(5)
      expect(flags.filter(f => f !== v.wifCompressed)).toEqual([])
    }
    expect(snap({ ...result, consoleErrors: guard.consoleErrors })).toMatchSnapshot(`${v.name}.json`)
  })
}

// A Verify result that lands after a Decrypt must not leave card B's addresses beside card A's keys.
test('a Decrypt click during a pending Verify cannot mix two cards', async ({ page }) => {
  const cardA = byName('epk-uncompressed-generic')
  const cardB = byName('cfrm-generic')
  const cardBPublicKey = JSON.parse(fs.readFileSync(path.join(__dirname, 'golden/cfrm-generic.json'), 'utf8')).outputs[0][1]
  await openPage(page, '#/')
  await enterPassphrase(page, cardB)
  await epkBox(page).fill(cardA.code)
  await verify(page, cardB.code)
  await page.getByPlaceholder('Enter the cold storage passphrase').fill(cardA.passphrase)
  await decryptButton(page).dispatchEvent('click')
  await expect.poll(() => inputValues(page), { timeout: SCRYPT_TIMEOUT }).toContain(cardBPublicKey)
  expect(await inputValues(page)).not.toContain(cardA.mustContain[0])
  await expect(page.locator('.display__success')).toHaveCount(1)
})

// BIP38 allows an empty passphrase. Key 0x11 * 32, encrypted with '' by the bip38 package.
test('a key encrypted with an empty passphrase decrypts', async ({ page }) => {
  await openPage(page, '#/')
  await page.locator('.switchbutton').click()
  await decrypt(page, '6PYMgbeR5RwKHq3mkWMHv2yx9ziMnKqSdaHnD8FwBKJCBRHhbAmUZcJjBi')
  await page.locator('.display__success').waitFor({ timeout: SCRYPT_TIMEOUT })
  expect(await inputValues(page)).toContain('11'.repeat(32))
})

// Hidden inputs count too: a key from an earlier decrypt must not stay anywhere in the page.
test('private keys from an earlier decrypt are cleared by a later verify or failed decrypt', async ({ page }) => {
  const cardA = byName('epk-compressed-ballet')
  let secrets = []
  const decryptCardA = async () => {
    await enterPassphrase(page, cardA)
    await decrypt(page, cardA.code)
    await page.locator('.display__success').waitFor({ timeout: SCRYPT_TIMEOUT })
    // Every value in the private key column: the hex key and each coin's WIF.
    secrets = await page.evaluate(() => [...document.querySelectorAll('.outputComponent')]
      .filter(el => /Private Key/.test(el.querySelector('.outputTitle').textContent))
      .map(el => el.querySelector('input').value))
    expect(new Set(secrets).size).toBeGreaterThanOrEqual(5) // hex, BTC-style WIF, DOGE, LTC, DASH
    for (const secret of cardA.mustContain.slice(1)) expect(secrets).toContain(secret)
  }
  await openPage(page, '#/')

  await decryptCardA()
  const cardB = byName('cfrm-ballet')
  await enterPassphrase(page, cardB)
  await verify(page, cardB.code)
  await expect.poll(() => inputValues(page), { timeout: SCRYPT_TIMEOUT }).toContain(cardB.mustContain[0])
  for (const secret of secrets) expect(await inputValues(page)).not.toContain(secret)

  await decryptCardA()
  await enterPassphrase(page, byName('epk-wrong-passphrase'))
  await decryptButton(page).click()
  await page.locator('.display__failed').waitFor({ timeout: SCRYPT_TIMEOUT })
  for (const secret of secrets) expect(await inputValues(page)).not.toContain(secret)
})

test('intermediate code page generates a well-formed code offline', async ({ page }) => {
  const guard = await openPage(page, '#/bip38-intermediate-code')
  await page.getByPlaceholder('Please enter the passphrase').fill('golden-test-passphrase')
  await page.getByPlaceholder('Re-enter the passphrase').fill('golden-test-passphrase')
  await page.locator('a.button', { hasText: 'Generate Intermediate Code' }).click()
  const textarea = page.locator('.intermediateCode textarea')
  await expect(textarea).toHaveValue(/^passphrase[1-9A-HJ-NP-Za-km-z]{62}$/, { timeout: SCRYPT_TIMEOUT })
  const code = await textarea.inputValue()
  expect(intermediateMatchesPassphrase(code, 'golden-test-passphrase')).toBe(true)
  expect(intermediateMatchesPassphrase(code, 'wrong-passphrase')).toBe(false)
  expect(snap({ consoleErrors: guard.consoleErrors })).toMatchSnapshot('intermediate.json')
})

for (const [name, route, selector] of [
  ['route-claim-spark', '#/claim-spark', '.claimSpark'],
  ['route-qrscan', '#/qrscan', '#root *'],
]) {
  test(`${name} renders`, async ({ page }) => {
    const guard = await openPage(page, route)
    await page.locator(selector).first().waitFor()
    await page.waitForTimeout(1000)
    expect(snap({ consoleErrors: guard.consoleErrors, requests: guard.requests })).toMatchSnapshot(`${name}.json`)
  })
}

test('page starts without a native globalThis (Chrome 61-70, Firefox 60-64, Safari 11-12.0)', async ({ page }) => {
  await page.addInitScript(() => { delete window.globalThis })
  const guard = await openPage(page, '#/')
  await page.locator('#root *').first().waitFor({ timeout: 10000 })
  expect(guard.consoleErrors).toEqual([])
})

test('build/index.html external URLs are unchanged', () => {
  const html = readBuild()
  // Template placeholders hold minified variable names; blank them so renames don't fail the check.
  const found = (html.match(/(?:https?|wss?):\/\/[^\s"'`)<>\\]+/g) || []).map(u => u.replace(/\$\{[^}]*\}/g, '${}'))
  const urls = [...new Set(found)].sort()
  expect(snap(urls)).toMatchSnapshot('external-urls.json')
})

test('build/index.html is self-contained', () => {
  const html = readBuild()
  expect(html).not.toContain('static/media')
  expect(html).not.toMatch(/<script[^>]+src=/)
  expect(html).not.toMatch(/<link[^>]+href="(?!data:)/)
  expect(html).not.toMatch(/url\((?!["']?data:)["']?[^)"']+\.(svg|png|woff2|wav)/)
  expect(fs.readdirSync(path.dirname(BUILD_HTML)).filter(f => /\.map$/.test(f))).toEqual([])
})

test('build/index.html app script parses as ES2017 (module-script browsers)', () => {
  // Floor: browsers that run <script type="module"> — Chrome 61, Safari 11, Firefox 60.
  const html = readBuild()
  const scripts = [...html.matchAll(/<script type="module"[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1])
  expect(scripts.length).toBe(1)
  expect(() => acorn.parse(scripts[0], { ecmaVersion: 2017, sourceType: 'module' })).not.toThrow()
})

test('build/index.html bundles exactly one Buffer implementation', () => {
  // Every copy of the buffer package sets Buffer.poolSize = 8192 once.
  const html = readBuild()
  expect((html.match(/poolSize\s*=\s*8192/g) || []).length).toBe(1)
})

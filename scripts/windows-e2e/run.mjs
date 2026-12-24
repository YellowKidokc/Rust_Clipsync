// Drives the installed Windows app the way a person would: real clipboard, real keystrokes.
// Usage: node scripts/windows-e2e/run.mjs <path to clipsync.exe>. Creates a vault, so run it only in CI.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright-core'

assert.ok(process.env.CI, 'This test creates a vault and changes startup settings. Run it only in CI.')
const exe = process.argv[2]
const here = import.meta.dirname
const shots = 'e2e-screenshots'
mkdirSync(shots, { recursive: true })
const targetFile = join(process.env.RUNNER_TEMP, 'target.txt')
rmSync(targetFile, { force: true })
const powershell = (command) => execFileSync('powershell', ['-NoProfile', '-Command', command], { encoding: 'utf8' }).trim()

async function until(what, check, timeout = 20_000) {
  const end = Date.now() + timeout
  let last
  while (Date.now() < end) {
    try { const value = await check(); if (value) return value } catch (error) { last = error }
    await sleep(150)
  }
  throw new Error(`Timed out: ${what}${last ? ` (${last.message})` : ''}`)
}
const step = (text) => console.log(`ok - ${text}`)

// WebView2 accepts extra arguments from the environment or from policy. Set both.
const DEBUG = '--remote-debugging-port=9222'
for (const hive of ['HKCU', 'HKLM']) {
  execFileSync('reg', ['add', `${hive}\\Software\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments`,
    '/v', 'clipsync.exe', '/t', 'REG_SZ', '/d', DEBUG, '/f'], { stdio: 'ignore' })
}
function launch(...args) {
  const child = spawn(exe, args, { stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: DEBUG } })
  child.on('exit', (code) => console.log(`# clipsync ${args.join(' ')} exited with ${code}`))
  return child
}
async function report() {
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222', { timeout: 5000 }).catch(() => null)
  for (const page of browser?.contexts().flatMap((context) => context.pages()) ?? []) {
    const state = await Promise.race([sleep(5000).then(() => 'no answer in 5 seconds'), page.evaluate(async () => ({
      ready: document.readyState, visibility: document.visibilityState, text: document.body.innerText.slice(0, 600),
      status: await Promise.race([
        window.__TAURI__?.core.invoke('status').catch((error) => `error: ${error}`),
        new Promise((resolve) => setTimeout(() => resolve('no answer'), 3000)),
      ]),
    })).catch((error) => error.message)])
    console.log(`# page ${page.url()} ${JSON.stringify(state)}`)
  }
  console.log(powershell(`Get-CimInstance Win32_Process | ? { $_.Name -match 'clipsync|msedgewebview2' } | % { "# $($_.ProcessId) $($_.Name) $($_.CommandLine)".Substring(0, [Math]::Min(700, "# $($_.ProcessId) $($_.Name) $($_.CommandLine)".Length)) }; Get-Process | ? MainWindowTitle | % { "# window: $($_.ProcessName) - $($_.MainWindowTitle)" }; Get-NetTCPConnection -State Listen | ? LocalPort -eq 9222 | % { "# port 9222 owned by $($_.OwningProcess)" }`))
}
async function attach() {
  const browser = await until('connect to the app', () => chromium.connectOverCDP('http://127.0.0.1:9222'))
  const pages = () => browser.contexts().flatMap((context) => context.pages())
  const main = await until('main window', () => pages().find((page) => /(\/|index\.html)$/.test(page.url())))
  await until('popup window', () => pages().find((page) => page.url().includes('?popup')))
  return { browser, main }
}

const input = spawn('powershell', ['-NoProfile', '-File', join(here, 'input.ps1')], { stdio: ['pipe', 'pipe', 'inherit'] })
await once(input.stdout, 'data')
async function send(line) { input.stdin.write(`${line}\n`); await once(input.stdout, 'data') }
const VK = { ctrl: '11', shift: '10', v: '56', enter: '0D', down: '28', two: '32', alt: '12' }
const keys = (...names) => send(`keys ${names.map((name) => VK[name]).join(' ')}`)

const visible = (title) => powershell(`Add-Type -Namespace W -Name U -MemberDefinition '[DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string c,string t); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);'; [W.U]::IsWindowVisible([W.U]::FindWindow([NullString]::Value,'${title}'))`) === 'True'
const clipboard = () => powershell('Get-Clipboard -Raw')
const target = () => readFileSync(targetFile, 'utf8')

let app = launch()
let targetApp
try {
  let { browser, main } = await attach()
  const row = (page, text) => page.getByRole('list', { name: 'Clipboard history' }).getByRole('button', { name: text })
  const titles = (page) => page.getByRole('list', { name: 'Clipboard history' }).getByRole('button').locator('span').allTextContents()
  const copy = async (text, title = text) => {
    powershell(`Set-Clipboard -Value '${text}'`)
    await until(`capture "${title}"`, async () => (await titles(main))[0] === title)
  }
  const pasteWith = async (...actions) => {
    const before = target()
    await send('click 325 130') // right of the text, so the cursor lands at its end
    await keys('ctrl', 'shift', 'v')
    await until('popup opens', () => visible('ClipSync Quick Search'))
    await sleep(700)
    for (const action of actions) { await keys(...action); await sleep(150) }
    await until('text arrives in the other app', () => target() !== before)
    await sleep(300)
    return target().slice(before.length)
  }

  main.setDefaultTimeout(15_000)
  main.on('pageerror', (error) => console.log(`# page error: ${error.message}`))
  await main.locator('input[name=passphrase]').fill('correct horse battery')
  await main.getByRole('button', { name: 'Create vault' }).click()
  await row(main, /.*/).first().or(main.getByText('Copy something to start your history.')).waitFor()
  step('created a vault with the key in Windows Credential Manager')

  // Machine-wide when running as administrator, as CI does. Otherwise only for this user.
  const run = powershell("'HKCU:','HKLM:' | % { Get-ItemProperty ($_ + '\\Software\\Microsoft\\Windows\\CurrentVersion\\Run') -ErrorAction SilentlyContinue } | % { $_.PSObject.Properties | ? Value -like '*clipsync.exe*' | % Value }")
  assert.match(run, /--hidden/)
  step('registered to start with Windows')

  for (const text of ['clip-one', 'clip-two', 'clip-three']) await copy(text)
  powershell("Add-Type -AssemblyName System.Windows.Forms,System.Drawing; [Windows.Forms.Clipboard]::SetImage((New-Object Drawing.Bitmap 64,48))")
  await until('capture an image', async () => (await titles(main))[0].startsWith('Image 64'))
  powershell(`Set-Clipboard -Path '${join(here, 'target.ps1')}'`)
  await until('capture a file', async () => (await titles(main))[0] === 'target.ps1')
  step('captured text, an image and a file')

  await copy('clip-one')
  assert.equal((await titles(main)).filter((title) => title === 'clip-one').length, 1)
  step('copying the same text again moved it to the top without a duplicate')

  targetApp = spawn('powershell', ['-NoProfile', '-STA', '-File', join(here, 'target.ps1'), '-Out', targetFile], { stdio: 'ignore' })
  await until('paste target opens', () => target() === '')
  await copy('clip-four')
  assert.equal(await pasteWith(['enter']), 'clip-four')
  step('Ctrl+Shift+V then Enter pasted into another app')
  assert.equal(await pasteWith(['down'], ['enter']), 'clip-one')
  await copy('clip-newest')
  assert.equal(await pasteWith(['enter']), 'clip-newest')
  step('the popup opened on the newest clip after an older one was picked')
  assert.equal(await pasteWith(['alt', 'two']), 'clip-four')
  step('Alt+2 quick paste')

  await main.getByRole('button', { name: 'clip-two' }).click()
  await main.getByRole('button', { name: 'Keep', exact: true }).click()
  await copy('after-pin')
  await main.getByRole('button', { name: 'Pinned' }).click()
  await until('pinned filter', async () => (await titles(main)).join() === 'clip-two')
  await main.getByRole('button', { name: 'Pinned' }).click()
  step('a pin did not bury the newest clip, and the Pinned filter found it')

  const link = 'https://claude.ai/code/session_01Dupnr5BmdeztzWouLBAydy'
  await copy(link)
  await sleep(32_000)
  assert.equal(clipboard(), link)
  step('an ordinary link was still on the clipboard after 32 seconds')
  await copy('password: hunter2 xyz', 'Hidden secret')
  await until('secret cleared', () => clipboard() === '', 40_000)
  step('a password was masked and cleared')
  await main.screenshot({ path: join(shots, 'main.png') })

  await main.evaluate(() => window.__TAURI__.core.invoke('dismiss'))
  await until('window hides', () => !visible('ClipSync'))
  const second = launch()
  const [code] = await once(second, 'exit')
  assert.equal(code, 0)
  await until('window shows again', () => visible('ClipSync'))
  step('opening it twice showed the running app')

  await browser.close()
  app.kill()
  await sleep(1500)
  app = launch('--hidden')
  ;({ browser, main } = await attach())
  await until('history after restart', async () => (await titles(main)).includes('clip-two'))
  assert.ok(!visible('ClipSync'))
  step('history survived a restart, and starting at login stayed in the tray')
  await browser.close()
} catch (error) {
  try { await report() } catch (reason) { console.error(reason.message) }
  throw error
} finally {
  try {
    powershell(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[Windows.Forms.Screen]::PrimaryScreen.Bounds; $i=New-Object Drawing.Bitmap $b.Width,$b.Height; [Drawing.Graphics]::FromImage($i).CopyFromScreen(0,0,0,0,$i.Size); $i.Save('${join(process.cwd(), shots, 'desktop.png')}')`)
  } catch (error) { console.error(error.message) }
  app.kill()
  targetApp?.kill()
  input.kill()
}

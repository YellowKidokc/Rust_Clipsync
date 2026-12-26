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
const VK = { ctrl: '11', shift: '10', v: '56', enter: '0D', down: '28', two: '32', alt: '12', k: '4B' }
const keys = (...names) => send(`keys ${names.map((name) => VK[name]).join(' ')}`)

const windowIs = (test, title) => powershell(`Add-Type -Namespace W -Name U -MemberDefinition '[DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string c,string t); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h); [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h); [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h,uint m,IntPtr w,IntPtr l);'; [W.U]::${test}([W.U]::FindWindow([NullString]::Value,'${title}')${test === 'PostMessage' ? ',0x10,0,0' : ''})`) === 'True'
const visible = (title) => windowIs('IsWindowVisible', title)
const minimized = (title) => visible(title) && windowIs('IsIconic', title)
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
  // Repeated, because reading the clipboard too early makes some of these copies fail.
  powershell("$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Windows.Forms,System.Drawing; 1..25 | % { [Windows.Forms.Clipboard]::SetImage((New-Object Drawing.Bitmap 64,48)); Start-Sleep -Milliseconds 250 }")
  await until('capture an image', async () => (await titles(main))[0].startsWith('Image 64'))
  powershell(`Set-Clipboard -Path '${join(here, 'target.ps1')}'`)
  await until('capture a file', async () => (await titles(main))[0] === 'target.ps1')
  step('captured text, an image and a file')

  // The way a screenshot arrives: a picture with words in it, and nothing else.
  powershell("Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=New-Object Drawing.Bitmap 640,160; $g=[Drawing.Graphics]::FromImage($b); $g.Clear('White'); $g.DrawString(\"Grocery receipt`nTotal 42 dollars\",(New-Object Drawing.Font 'Segoe UI',24),[Drawing.Brushes]::Black,10,10); [Windows.Forms.Clipboard]::SetImage($b)")
  await until('capture a screenshot', async () => (await titles(main))[0].startsWith('Image 640'))
  await main.getByLabel('Search clips').fill('grocery dollars')
  await until('find a screenshot by its words', async () => (await titles(main)).join().startsWith('Image 640'), 30_000)
  await main.getByRole('button', { name: 'Copy words' }).click()
  await until('words on the clipboard', () => /grocery receipt\s+total 42 dollars/i.test(clipboard()))
  await main.screenshot({ path: join(shots, 'picture.png') })
  await main.getByLabel('Search clips').fill('')
  await row(main, 'target.ps1').waitFor()
  step('found a screenshot by the words in it and copied them')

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

  await keys('ctrl', 'alt', 'k')
  await until('kept with a shortcut', async () => /Kept/.test(await row(main, 'after-pin').innerHTML()))
  step('Ctrl+Alt+K kept the newest clip')

  const search = async (query, expected) => {
    await main.getByLabel('Search clips').fill(query)
    await until(`search ${query}`, async () => (await titles(main)).join() === expected)
  }
  await search('kind:file today', 'target.ps1')
  await search('app:powershell clip-newest', 'clip-newest')
  await search('kind:text yesterday', '')
  await main.getByLabel('Search clips').fill('')
  await row(main, 'clip-one').waitFor()
  step('searched by kind, app and date')

  await main.getByLabel('Select clip-one').check()
  await main.getByLabel('Select clip-three').check()
  await main.getByRole('button', { name: 'Copy as one' }).click()
  await until('combined text', () => clipboard().replaceAll('\r', '') === 'clip-one\nclip-three')
  await main.getByRole('button', { name: 'Clear' }).click()
  step('combined two clips into one')

  await row(main, 'target.ps1').click()
  await main.getByRole('button', { name: 'Save to disk' }).click()
  await until('file on disk', () => readFileSync(join(process.env.USERPROFILE, 'Downloads', 'ClipSync', 'target.ps1')).equals(readFileSync(join(here, 'target.ps1'))))
  await main.getByLabel('Add a tag').fill('from test')
  await main.getByLabel('Add a tag').press('Enter')
  await main.getByRole('region', { name: 'Your tags' }).getByRole('button', { name: 'from test' }).click()
  await until('tag filter', async () => (await titles(main)).join() === 'target.ps1')
  await main.getByRole('button', { name: 'All clips' }).click()
  step('saved a file back to disk and found it by tag')

  // Real mouse drags, because Windows can swallow them before the page sees them.
  const corner = () => {
    const at = powershell(`Add-Type -Namespace W -Name P -MemberDefinition '[DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string c,string t); [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, int[] p); [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h,IntPtr a,int x,int y,int w,int t,uint f); [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'; [void][W.P]::SetProcessDPIAware(); $h=[W.P]::FindWindow([NullString]::Value,'ClipSync'); [void][W.P]::SetWindowPos($h,[IntPtr](-1),0,0,0,0,0x41); $p=[int[]](0,0); [void][W.P]::ClientToScreen($h,$p); $p -join ' '`)
    return at.split(' ').map(Number)
  }
  const drag = async (from, to) => {
    const [x, y] = corner()
    const scale = await main.evaluate(() => window.devicePixelRatio)
    const middle = async (locator) => {
      const box = await locator.boundingBox()
      return [x + (box.x + box.width / 2) * scale, y + (box.y + box.height / 2) * scale].map(Math.round)
    }
    await send(`drag ${[...await middle(from), ...await middle(to)].join(' ')}`)
  }
  const list = (name) => main.getByRole('list', { name, exact: true })
  const cards = (name) => list(name).locator('button[title="Copy"]').allInnerTexts()
  await main.getByRole('button', { name: 'New board' }).click()
  await main.getByLabel('Board name').fill('Recipes')
  await main.getByLabel('Board name').press('Enter')
  await main.getByRole('button', { name: 'Add list' }).click()
  await main.getByLabel('List name').fill('Tried')
  await main.getByLabel('List name').press('Enter')
  await list('Tried').waitFor()
  await drag(row(main, 'clip-three'), list('Clips'))
  await until('drag a clip onto a board', async () => (await cards('Clips')).join() === 'clip-three')
  await drag(row(main, 'clip-four'), list('Clips').getByText('clip-three'))
  await until('drop above another clip', async () => (await cards('Clips')).join() === 'clip-four,clip-three')
  await drag(list('Clips').getByText('clip-three'), list('Tried'))
  await until('move between lists', async () => (await cards('Clips')).join() === 'clip-four' && (await cards('Tried')).join() === 'clip-three')
  await list('Tried').getByText('clip-three').click()
  await until('copy from a board', () => clipboard() === 'clip-three')
  await drag(row(main, 'clip-newest'), main.getByRole('button', { name: 'Recipes', exact: true }).first())
  await until('drop on the sidebar', async () => (await cards('Clips')).join() === 'clip-four,clip-newest')
  await main.screenshot({ path: join(shots, 'board.png') })
  await main.getByRole('button', { name: 'All clips' }).click()
  step('made a board and sorted clips onto it with the mouse')

  const link = 'https://claude.ai/code/session_01Dupnr5BmdeztzWouLBAydy'
  await copy(link)
  await sleep(32_000)
  assert.equal(clipboard(), link)
  step('an ordinary link was still on the clipboard after 32 seconds')
  await copy('password: hunter2 xyz', 'Hidden secret')
  await until('secret cleared', () => clipboard() === '', 40_000)
  step('a password was masked and cleared')
  await main.screenshot({ path: join(shots, 'main.png') })

  windowIs('PostMessage', 'ClipSync') // WM_CLOSE, the X button
  await until('window minimizes', () => minimized('ClipSync'))
  step('closing the window left it running in the taskbar')
  const second = launch()
  const [code] = await once(second, 'exit')
  assert.equal(code, 0)
  await until('window shows again', () => visible('ClipSync') && !minimized('ClipSync'))
  step('opening it twice showed the running app')

  await browser.close()
  app.kill()
  await sleep(1500)
  app = launch('--hidden')
  ;({ browser, main } = await attach())
  await until('history after restart', async () => (await titles(main)).includes('clip-two'))
  await until('minimized at login', () => minimized('ClipSync'))
  await sleep(1000)
  assert.ok(minimized('ClipSync'))
  await main.getByRole('button', { name: 'Recipes', exact: true }).first().click()
  await until('board after restart', async () => (await main.getByRole('list', { name: 'Tried' }).locator('button[title="Copy"]').allInnerTexts()).join() === 'clip-three')
  step('history survived a restart, and starting at login went to the taskbar')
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

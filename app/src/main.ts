import { invoke } from '@tauri-apps/api/core'
import { openPath, openUrl } from '@tauri-apps/plugin-opener'

// Everything goes through Rust commands (strict CSP: no fetch from the webview). The daemon's
// control port is read from server.conf by the Rust side; 1237 is the default.
const CONTROL_PORT = 1237
type Worker = { alias: string; state: string; rssMB: number; pid: number | null; inFlight: number; idleMin: number; tg?: number | null; pp?: number | null; lastCtxTokens?: number | null; model: { name?: string; flags?: string[]; ctx?: string; enabled?: boolean; invalid?: string[]; runtime?: string; class?: string } }
type Status = { state: string; hold: boolean; pinned: boolean; default?: string; active?: string; memFreePct?: number; workers?: Record<string, Worker>; canary?: { verdict?: string; tg256?: number | null; tg256Base?: number | null; ageH?: number } | null; conf?: Record<string, unknown>; registryWarnings?: string[] }
type Prereqs = { node: string | null; llamaServer: string | null; daemonInstalled: boolean; daemonLoaded: boolean; canaryInstalled: boolean; quarantine: boolean; serverDir: boolean; serverDirPath: string; appPath: string; logDir: string }

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`
let last: Status | null = null
let prereq: Prereqs | null = null

function authorized(text: string): Promise<boolean> {
  const dlg = $<HTMLDialogElement>('authorize')
  $('authorize-text').textContent = text
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true })
    dlg.showModal()
  })
}

async function showSetup(cmd: string, text: string, args: Record<string, unknown> = {}) {
  const out = $('setup-out')
  if (!(await authorized(text))) { out.textContent = 'cancelled — nothing was changed'; return }
  out.textContent = `running ${cmd}…`
  try { out.textContent = await invoke<string>(cmd, args); } catch (e) { out.textContent = `FAILED: ${String(e)}` }
  await Promise.all([refresh(), refreshPrereqs()])
}

function renderStatus(s: Status | null) {
  const badge = $('daemon-badge')
  if (!s) { badge.textContent = 'daemon not reachable'; badge.className = 'badge off'; }
  else {
    const active = s.workers?.[s.active ?? '']?.state
    badge.textContent = `${s.state}${s.hold && s.state !== 'ready' ? ' (held)' : ''}${s.pinned ? ' · pinned' : ''} · default ${s.default ?? '-'} · mem free ${s.memFreePct ?? '?'}%${active === 'ready' ? '' : ' · wakes on request'}`
    badge.className = `badge ${s.state === 'ready' ? 'ready' : ''}`
  }
  $<HTMLButtonElement>('btn-pin').textContent = s?.pinned ? 'Unpin' : 'Pin'
  const body = $<HTMLTableSectionElement>('models').querySelector('tbody')!
  body.innerHTML = ''
  for (const w of Object.values(s?.workers ?? {}).sort((a, b) => a.alias.localeCompare(b.alias))) {
    const tr = document.createElement('tr')
    const dis = w.model.enabled === false
    const speed = w.tg ? `${w.tg.toFixed(0)} tok/s gen${w.pp ? ` · ${w.pp.toFixed(0)} prompt` : ''}` : w.state === 'ready' ? 'idle' : '—'
    tr.innerHTML = `<td><code>${w.alias}</code><div class="small">${w.model.name ?? ''}${w.model.class && w.model.class !== 'primary' ? ` · ${w.model.class}` : ''}</div>${(w.model.invalid ?? []).map((x) => `<div class="small" style="color:var(--bad)">${x}</div>`).join('')}</td>
      <td><span class="state ${dis ? 'disabled' : w.state}">${dis ? 'disabled' : w.state}</span>${w.inFlight ? ` · ${w.inFlight} in flight` : ''}</td>
      <td class="num">${w.state === 'ready' ? gb(w.rssMB) : w.state === 'loading' ? 'loading…' : 'released'}</td>
      <td class="num">${speed}${w.lastCtxTokens ? `<div class="small">ctx ${(w.lastCtxTokens / 1000).toFixed(0)}K</div>` : ''}</td>
      <td class="num">${w.model.ctx ?? '-'}</td>
      <td><code>${(w.model.flags ?? []).join(' ')}</code></td>
      <td></td>`
    const actions = tr.lastElementChild as HTMLTableCellElement
    const mk = (label: string, fn: () => Promise<unknown>, disabled = false) => { const b = document.createElement('button'); b.className = 'ghost'; b.textContent = label; b.disabled = disabled; b.onclick = async () => { b.disabled = true; try { await fn() } catch (e) { $('setup-out').textContent = `FAILED: ${String(e)}` } await refresh() }; actions.appendChild(b) }
    if (dis) mk('edit registry.toml', () => openPath(`${prereq?.serverDirPath ?? ''}`))
    else if (w.state === 'ready') { mk('unload', () => invoke('control', { port: CONTROL_PORT, action: 'unload', model: w.alias })); if (s?.pinned) mk('unpin', () => invoke('control', { port: CONTROL_PORT, action: 'pin', pinned: false })) }
    else { mk('load', () => invoke('control', { port: CONTROL_PORT, action: 'load', model: w.alias })); mk('pin all', () => invoke('control', { port: CONTROL_PORT, action: 'pin', pinned: true })) }
    body.appendChild(tr)
  }
  if (!Object.keys(s?.workers ?? {}).length) { const tr = document.createElement('tr'); tr.innerHTML = '<td colspan="7" class="small">no models in the registry</td>'; body.appendChild(tr) }
}

function renderCanary(s: Status | null) {
  const b = $('canary-banner')
  const c = s?.canary
  if (c && c.verdict === 'REGRESSION' && (c.ageH ?? 999) < 48) {
    b.className = 'banner bad'
    b.textContent = `⚠️ canary REGRESSION ${c.ageH}h ago — tg256 ${c.tg256Base ?? '?'} → ${c.tg256 ?? '?'} tok/s vs baseline. Run 'bench verify-baseline' on a quiet machine; re-record only if the machine really changed.`
  } else if (c) { b.className = 'banner hidden' }
  else { b.className = 'banner'; b.textContent = 'No canary has run yet (schedule it below: ~2 min daily, skips itself while the daemon is busy).' }
}

function renderPrereqs(p: Prereqs) {
  const box = $('prereqs'); box.innerHTML = ''
  const item = (k: string, v: string, cls: 'ok' | 'bad' | 'warn' | '') => { const d = document.createElement('div'); d.className = `check ${cls}`; d.innerHTML = `<div class="k">${k}</div><div class="v">${v}</div>`; box.appendChild(d) }
  item('node', p.node ? p.node : 'not found — brew install node', p.node ? 'ok' : 'bad')
  item('llama.cpp (llama-server)', p.llamaServer ? p.llamaServer : 'not found — brew install llama.cpp', p.llamaServer ? 'ok' : 'bad')
  item('server files', p.serverDir ? p.serverDirPath : 'not installed yet (Install / upgrade server)', p.serverDir ? 'ok' : 'warn')
  item('daemon (launchd local.llama-srvd)', p.daemonLoaded ? 'loaded' : p.daemonInstalled ? 'installed, not loaded' : 'not installed', p.daemonLoaded ? 'ok' : 'warn')
  item('daily canary (launchd local.llama-canary)', p.canaryInstalled ? 'scheduled 04:30' : 'not scheduled', p.canaryInstalled ? 'ok' : 'warn')
  const banner = $('prereq-banner')
  if (p.quarantine) { banner.className = 'banner warn'; banner.textContent = `This app carries the macOS quarantine flag (it was downloaded, not notarized). If macOS refuses to open it: right-click the app → Open, or run  xattr -dr com.apple.quarantine "${p.appPath}"` }
  else banner.className = 'banner hidden'
  $<HTMLButtonElement>('btn-remove').disabled = !p.daemonInstalled
  $<HTMLButtonElement>('btn-unschedule').disabled = !p.canaryInstalled
  $<HTMLButtonElement>('btn-log').onclick = () => openPath(`${p.logDir}/daemon.log`).catch(() => openUrl(`file://${p.logDir}/daemon.log`))
}

async function refresh() { try { last = await invoke<Status>('status', { port: CONTROL_PORT }) } catch { last = null } renderStatus(last); renderCanary(last) }
async function refreshPrereqs() { try { prereq = await invoke<Prereqs>('prereqs') } catch (e) { $('setup-out').textContent = `prereqs failed: ${String(e)}`; return } renderPrereqs(prereq) }
async function refreshLog() { try { $('log').textContent = await invoke<string>('tail_log', { name: 'daemon.log', lines: 60 }) } catch { $('log').textContent = '(no daemon log yet)' } }

$('btn-reload').onclick = async () => { try { await invoke('control', { port: CONTROL_PORT, action: 'reload' }) } catch (e) { $('setup-out').textContent = `FAILED: ${String(e)}` } await refresh() }
$('btn-pin').onclick = async () => { try { await invoke('control', { port: CONTROL_PORT, action: 'pin', pinned: !last?.pinned }) } catch (e) { $('setup-out').textContent = `FAILED: ${String(e)}` } await refresh() }
$('btn-stop').onclick = () => showSetup('control_stop', 'Stop the local LLM server and release its memory? Requests get 503 until Start or the next wake.')
$('btn-install').onclick = () => showSetup('install_server', 'Copy the server files to ~/.local/opt/local-llm-server and install the launchd agent local.llama-srvd (starts now; installs ~/.config/llama-srvd defaults if absent; links ~/.local/bin/llama-srvd).')
$('btn-canary').onclick = () => showSetup('install_canary', 'Install the daily launchd job local.llama-canary (04:30)? It holds the daemon for ~2 minutes and skips itself while the daemon is busy.')
$('btn-doctor').onclick = () => showSetup('run_doctor', 'Run llama-srvd doctor (read-only checks of config, weights, runtime)?')
$('btn-remove').onclick = () => showSetup('remove_server', 'Stop and unload the launchd agent local.llama-srvd? Config and weights are left in place.')
$('btn-unschedule').onclick = () => showSetup('remove_canary', 'Remove the daily canary job local.llama-canary?')

async function main() {
  await refresh(); await refreshPrereqs(); await refreshLog()
  setInterval(refresh, 2000)
  setInterval(() => { refreshLog(); refreshPrereqs() }, 15000)
}
void main()

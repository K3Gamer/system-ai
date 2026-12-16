import { Plugin } from "@opencode/plugin"
import { promises as fs, existsSync } from "node:fs"
import { execFile, spawn } from "node:child_process"
import { createRequire } from "node:module"
import { promisify } from "node:util"
import path from "node:path"
import os from "node:os"
import { fileURLToPath, pathToFileURL } from "node:url"

const execFileAsync = promisify(execFile)

const HANDOFF_DIR = path.join(os.homedir(), "handoff")
const BACKUP_DIR = path.join(os.homedir(), ".opencode", "backups")
const HANDOFF_NAME_RE = /^handoff_.+_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.txt$/
const STAMP_RE = /_(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})\.txt$/

const pad = (n) => String(n).padStart(2, "0")

function stamp(date = new Date()) {
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join("-") + "_" + [
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join("-")
}

function slug(value) {
  const out = String(value ?? "handoff")
    .normalize("NFKD")
    .replace(/[^\x00-\x7F]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
  return out || "handoff"
}

async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true })
}

async function atomicWrite(file, content) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  await fs.writeFile(tmp, content, "utf8")
  await fs.rename(tmp, file)
}

async function listHandoffs() {
  try {
    return await fs.readdir(HANDOFF_DIR)
  } catch {
    return []
  }
}

function parseStampFromName(name) {
  const m = name.match(STAMP_RE)
  if (!m) return null
  const date = new Date(
    Number(m[1]), Number(m[2]) - 1, Number(m[3]),
    Number(m[4]), Number(m[5]), Number(m[6]),
  )
  return Number.isNaN(date.getTime()) ? null : date
}

function redact(value) {
  const s = String(value)
  if (s.length <= 8) return "*".repeat(s.length)
  return s.slice(0, 4) + "*".repeat(Math.min(8, s.length - 8)) + s.slice(-4)
}

const SECRET_PATTERNS = [
  ["AWS access key", /AKIA[0-9A-Z]{16}/g],
  ["GitHub token", /gh[pousr]_[A-Za-z0-9]{36,}/g],
  ["GitHub fine-grained token", /github_pat_[A-Za-z0-9_]{20,}/g],
  ["Google API key", /AIza[0-9A-Za-z\-_]{35}/g],
  ["Slack token", /xox[baprs]-[A-Za-z0-9-]{10,}/g],
  ["Stripe live key", /sk_live_[0-9a-zA-Z]{16,}/g],
  ["Private key block", /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g],
  ["JWT", /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
  ["Generic secret assignment", /(?:password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*["'][^"'\s]{6,}["']/gi],
]

function scanText(text) {
  const lines = String(text).split(/\r?\n/)
  const findings = []
  for (let i = 0; i < lines.length; i++) {
    for (const [type, re] of SECRET_PATTERNS) {
      re.lastIndex = 0
      let m
      while ((m = re.exec(lines[i])) !== null) {
        findings.push({ line: i + 1, type, preview: redact(m[0]) })
      }
    }
  }
  return findings
}

function resolveInput(target, context) {
  const base = context?.directory || process.cwd()
  return path.resolve(base, String(target))
}

function assertSafeTarget(target) {
  const parsed = path.parse(target)
  if (parsed.root === target) throw new Error("Tu choi thao tac tren thu muc goc cua o dia.")
  if (path.resolve(target) === path.resolve(os.homedir())) {
    throw new Error("Tu choi thao tac tren thu muc home.")
  }
}

async function copyPath(src, dest, isDir) {
  await fs.cp(src, dest, {
    recursive: isDir,
    preserveTimestamps: true,
    errorOnExist: true,
    force: false,
  })
}

// ---------------------------------------------------------------------------
// Browser tools: AI dieu khien trinh duyet that, tu dong thu loi cho AI.
// ---------------------------------------------------------------------------

const BROWSER_ROOT = path.join(os.homedir(), ".opencode")
const BROWSER_LOG_DIR = path.join(BROWSER_ROOT, "browser-logs")
const BROWSER_SHOT_DIR = path.join(BROWSER_ROOT, "browser-shots")
const BROWSER_PROFILE_DIR = path.join(BROWSER_ROOT, "browser-profile")

let browserSession = null
let browserQueue = Promise.resolve()
let puppeteerModule = null

function withBrowserLock(fn) {
  const run = browserQueue.then(() => fn())
  browserQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

function pluginDirectory() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url))
    if (existsSync(path.join(here, "package.json"))) return here
  } catch {}
  return path.join(os.homedir(), ".config", "opencode", "plugins", "system-ai")
}

async function loadPuppeteer() {
  if (puppeteerModule) return puppeteerModule
  const roots = [
    pluginDirectory(),
    path.join(os.homedir(), ".config", "opencode"),
    path.join(os.homedir(), ".config", "opencode", "plugins", "system-ai"),
  ]
  let lastError = null
  for (const root of roots) {
    try {
      const req = createRequire(pathToFileURL(path.join(root, "package.json")))
      const entry = req.resolve("puppeteer-core")
      const mod = await import(pathToFileURL(entry).href)
      puppeteerModule = mod.default ?? mod
      return puppeteerModule
    } catch (error) {
      lastError = error
    }
  }
  throw new Error(
    `Khong tim thay puppeteer-core. Hay chay 'npm install puppeteer-core' trong ${path.join(
      os.homedir(),
      ".config",
      "opencode",
    )}. ${lastError?.message || ""}`,
  )
}

function findBrowserExecutable() {
  const override = process.env.OPENCODE_BROWSER_PATH
  if (override) {
    if (!existsSync(override)) {
      throw new Error(`OPENCODE_BROWSER_PATH khong ton tai: ${override}`)
    }
    return override
  }

  const localAppData = process.env.LOCALAPPDATA || ""
  const candidates =
    process.platform === "win32"
      ? [
          path.join(process.env.PROGRAMFILES || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
          path.join(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
          path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
          path.join(process.env.PROGRAMFILES || "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
          path.join(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/microsoft-edge",
          ]

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate
  }
  throw new Error(
    "Khong tim thay Chrome/Edge. Hay dat bien moi truong OPENCODE_BROWSER_PATH tro toi trinh duyet.",
  )
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function shorten(value, limit = 500) {
  const s = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
  return s.length > limit ? `${s.slice(0, limit)}...` : s
}

function isNoiseUrl(url) {
  return (
    !url ||
    /^(data|blob|chrome-extension|devtools|about):/i.test(url) ||
    /favicon\.ico/i.test(url)
  )
}

function recordBrowserError(kind, message, extra = {}) {
  const session = browserSession
  if (!session) return
  const entry = {
    at: new Date().toISOString(),
    kind,
    message: shorten(message, 2000),
    ...(extra.url ? { url: shorten(extra.url, 500) } : {}),
    ...(extra.status ? { status: extra.status } : {}),
  }
  session.errors.push(entry)
  if (session.errors.length > 2000) {
    const drop = session.errors.length - 2000
    session.errors.splice(0, drop)
    session.drained = Math.max(0, session.drained - drop)
  }
  fs.mkdir(BROWSER_LOG_DIR, { recursive: true })
    .then(() =>
      fs.appendFile(
        session.logFile,
        `[${entry.at}] ${entry.kind}: ${entry.message}${entry.url ? ` (${entry.url})` : ""}\n`,
        "utf8",
      ),
    )
    .catch(() => {})
}

function attachPage(page) {
  page.on("console", (msg) => {
    const type = msg.type()
    if (type !== "error" && type !== "warning" && type !== "warn" && type !== "assert") return
    const text = msg.text()
    // Loi tai tai nguyen da duoc bat o 'requestfailed' va 'response' (tranh trung lap).
    if (type === "error" && /^Failed to load resource:/i.test(text)) return
    const loc = typeof msg.location === "function" ? msg.location() : null
    recordBrowserError(
      type === "error" || type === "assert" ? "console.error" : "console.warn",
      text,
      { url: loc?.url },
    )
  })

  page.on("pageerror", (error) => {
    recordBrowserError("pageerror", error?.message || String(error))
  })

  page.on("requestfailed", (request) => {
    const url = request.url()
    if (isNoiseUrl(url)) return
    const reason = request.failure()?.errorText || "request failed"
    if (/ERR_ABORTED/i.test(reason)) return
    recordBrowserError("network.failed", `${request.method()} ${url} -> ${reason}`)
  })

  page.on("response", (response) => {
    const status = response.status()
    if (status < 400) return
    const url = response.url()
    if (isNoiseUrl(url)) return
    recordBrowserError(`http.${status}`, `${response.request().method()} ${url} -> HTTP ${status}`)
  })

  page.on("dialog", async (dialog) => {
    recordBrowserError(`dialog.${dialog.type()}`, dialog.message())
    try {
      await dialog.dismiss()
    } catch {}
  })
}

async function ensureBrowser(options = {}) {
  if (browserSession && browserSession.browser?.connected) {
    if (!browserSession.page || browserSession.page.isClosed()) {
      const page = await browserSession.browser.newPage()
      attachPage(page)
      browserSession.page = page
    }
    return browserSession
  }

  const puppeteer = await loadPuppeteer()
  const executablePath = findBrowserExecutable()
  await ensureDir(BROWSER_PROFILE_DIR)
  await ensureDir(BROWSER_LOG_DIR)

  const browser = await puppeteer.launch({
    executablePath,
    headless: options.headless === true,
    userDataDir: BROWSER_PROFILE_DIR,
    defaultViewport: {
      width: clampNumber(options.width, 320, 3840, 1280),
      height: clampNumber(options.height, 240, 2160, 800),
    },
    args: [
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-session-crashed-bubble",
      "--hide-crash-restore-bubble",
    ],
  })

  const page = await browser.newPage()
  const session = {
    browser,
    page,
    errors: [],
    drained: 0,
    startedAt: Date.now(),
    lastAction: "open",
    logFile: path.join(BROWSER_LOG_DIR, `errors-${stamp().slice(0, 10)}.log`),
  }
  browserSession = session
  attachPage(page)
  browser.on("disconnected", () => {
    if (browserSession && browserSession.browser === browser) browserSession = null
  })
  return session
}

async function readPageState(page, options = {}) {
  const maxText = clampNumber(options.maxText, 200, 20000, 4000)
  try {
    return await page.evaluate((max) => {
      const clean = (value) => String(value || "").replace(/\s+/g, " ").trim()
      const visible = (el) => {
        const rect = el.getBoundingClientRect()
        const style = getComputedStyle(el)
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          style.visibility !== "hidden" &&
          style.display !== "none" &&
          style.opacity !== "0"
        )
      }
      const selectorFor = (el) => {
        const parts = []
        let node = el
        while (node && node.nodeType === 1 && parts.length < 8) {
          if (node.id) {
            parts.unshift(`#${CSS.escape(node.id)}`)
            break
          }
          let part = node.tagName.toLowerCase()
          const parent = node.parentElement
          if (parent) {
            const siblings = Array.from(parent.children).filter(
              (child) => child.tagName === node.tagName,
            )
            if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(node) + 1})`
          }
          parts.unshift(part)
          node = node.parentElement
        }
        return parts.join(" > ")
      }
      const items = []
      for (const el of document.querySelectorAll(
        'a[href],button,input,textarea,select,[role="button"],[role="link"],[contenteditable="true"]',
      )) {
        if (items.length >= 80) break
        if (!visible(el)) continue
        const tag = el.tagName.toLowerCase()
        const type = el.getAttribute("type") || undefined
        if (tag === "input" && type === "hidden") continue
        const label = clean(
          el.innerText ||
            el.value ||
            el.getAttribute("aria-label") ||
            el.getAttribute("placeholder") ||
            el.getAttribute("title") ||
            "",
        ).slice(0, 100)
        items.push({
          tag,
          type,
          label,
          name: el.getAttribute("name") || undefined,
          id: el.id || undefined,
          href:
            tag === "a"
              ? (el.getAttribute("href") || "").slice(0, 200) || undefined
              : undefined,
          selector: selectorFor(el),
        })
      }
      const body = (document.body?.innerText || "").replace(/\n{3,}/g, "\n\n").trim()
      return {
        url: location.href,
        title: document.title,
        text: body.slice(0, max),
        truncated: body.length > max,
        items,
      }
    }, maxText)
  } catch (error) {
    return {
      url: page.url(),
      title: "",
      text: "",
      truncated: false,
      items: [],
      error: error?.message || String(error),
    }
  }
}

function formatPageState(state, options = {}) {
  const lines = []
  if (options.includeMeta !== false) {
    lines.push(`URL: ${state.url || "(trong)"}`)
    lines.push(`Title: ${state.title || "(khong co)"}`)
  }
  if (state.error) lines.push(`Loi doc trang: ${state.error}`)
  if (options.includeElements !== false) {
    lines.push(`Phan tu tuong tac (${state.items.length}):`)
    if (state.items.length === 0) lines.push("- (khong co)")
    for (const item of state.items) {
      const bits = [item.tag + (item.type ? `[${item.type}]` : "")]
      if (item.label) bits.push(`"${item.label}"`)
      if (item.name) bits.push(`name=${item.name}`)
      if (item.id) bits.push(`id=${item.id}`)
      if (item.href) bits.push(`href=${item.href}`)
      lines.push(`- ${bits.join(" ")} | ${item.selector}`)
    }
  }
  if (options.includeText) {
    lines.push(`Noi dung trang:\n${state.text || "(trong)"}${state.truncated ? "\n...[da cat bot]" : ""}`)
  }
  return lines.join("\n")
}

function drainBrowserErrors() {
  if (!browserSession) return []
  const list = browserSession.errors.slice(browserSession.drained)
  browserSession.drained = browserSession.errors.length
  return list
}

function formatBrowserErrors(list, options = {}) {
  if (!list || list.length === 0) return "Loi moi: khong phat hien."
  const limit = clampNumber(options.limit, 1, 100, 15)
  const shown = list.slice(-limit)
  const lines = shown.map((entry) => `- [${entry.kind}] ${entry.message}`)
  const hidden = list.length - shown.length
  return `Loi moi (${list.length}):\n${lines.join("\n")}${
    hidden > 0 ? `\n- ... con ${hidden} loi khac (dung browser_errors de xem tat ca)` : ""
  }`
}

function sessionStatus(session) {
  return `Phien: dang mo | Loi da ghi: ${session.errors.length} | Log: ${session.logFile}`
}

function requireBrowserSession() {
  if (!browserSession || !browserSession.browser?.connected) {
    throw new Error("Chua mo trinh duyet. Goi browser_open truoc.")
  }
  if (!browserSession.page || browserSession.page.isClosed()) {
    throw new Error("Trang da bi dong. Goi browser_open hoac browser_act action=goto de mo trang moi.")
  }
  return browserSession
}

const WAIT_UNTIL = new Set(["load", "domcontentloaded", "networkidle0", "networkidle2"])

function normalizeUrl(value) {
  const raw = String(value ?? "").trim()
  if (!raw) throw new Error("Thieu 'url'.")
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) return raw
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::|\/|$)/i.test(raw)) return `http://${raw}`
  return `https://${raw}`
}

async function navigatePage(page, value, options = {}) {
  const url = normalizeUrl(value)
  const timeout = clampNumber(options.timeoutMs, 1000, 120000, 30000)
  const waitUntil = WAIT_UNTIL.has(options.waitUntil) ? options.waitUntil : "load"
  let status = null
  try {
    const response = await page.goto(url, { waitUntil, timeout })
    status = response ? response.status() : null
  } catch (error) {
    if (!/timeout/i.test(String(error?.message))) throw error
    recordBrowserError("navigation.timeout", `Tai trang qua thoi gian: ${url}`)
  }
  await sleep(clampNumber(options.settleMs, 0, 10000, 800))
  return { url: page.url(), status }
}

function cleanText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim()
}

async function findByText(page, text, timeoutMs) {
  const needle = cleanText(text)
  if (!needle) throw new Error("Thieu 'text'.")
  const deadline = Date.now() + clampNumber(timeoutMs, 500, 120000, 15000)
  let lastError = null

  while (Date.now() <= deadline) {
    try {
      const handle = await page.evaluateHandle((needle) => {
        const clean = (value) => String(value || "").replace(/\s+/g, " ").trim()
        const visible = (el) => {
          const rect = el.getBoundingClientRect()
          const style = getComputedStyle(el)
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            style.visibility !== "hidden" &&
            style.display !== "none" &&
            style.opacity !== "0"
          )
        }
        const needleLower = clean(needle).toLowerCase()
        const candidates = []
        const nodes = document.querySelectorAll(
          'a,button,input,textarea,select,label,summary,[role="button"],[role="link"],[contenteditable="true"],span,div,li,p,td,th,h1,h2,h3,h4,h5,h6',
        )
        let checked = 0
        for (const el of nodes) {
          if (++checked > 5000) break
          if (!visible(el)) continue
          const inner = clean(
            el.innerText ||
              el.value ||
              el.getAttribute("aria-label") ||
              el.getAttribute("placeholder") ||
              el.getAttribute("title") ||
              "",
          ).toLowerCase()
          if (!inner || !inner.includes(needleLower)) continue
          candidates.push(el)
        }
        if (candidates.length === 0) return null
        candidates.sort((a, b) => {
          const at = clean(a.innerText || a.value || "").toLowerCase()
          const bt = clean(b.innerText || b.value || "").toLowerCase()
          const aExact = at === needleLower ? 0 : 1
          const bExact = bt === needleLower ? 0 : 1
          if (aExact !== bExact) return aExact - bExact
          if (at.length !== bt.length) return at.length - bt.length
          const ar = a.getBoundingClientRect()
          const br = b.getBoundingClientRect()
          return ar.width * ar.height - br.width * br.height
        })
        return candidates[0]
      }, needle)

      const element = handle.asElement()
      if (element) {
        const box = await element.boundingBox()
        if (box) return { selector: `text=${needle}`, element }
        await handle.dispose()
      } else {
        await handle.dispose()
      }
    } catch (error) {
      lastError = error
    }
    await sleep(150)
  }

  throw new Error(
    `Khong tim thay phan tu co chu "${shorten(needle, 80)}"${
      lastError ? ` (${lastError.message})` : ""
    }`,
  )
}

async function findVisibleElement(page, input, timeoutMs) {
  const timeout = clampNumber(timeoutMs, 500, 120000, 15000)
  if (input.selector) {
    const selector = String(input.selector)
    const element = await page.waitForSelector(selector, { visible: true, timeout })
    if (!element) throw new Error(`Khong tim thay phan tu: ${selector}`)
    return { selector, element }
  }
  if (input.text) return findByText(page, input.text, timeout)
  throw new Error("Can 'selector' hoac 'text' de xac dinh phan tu.")
}

async function takeScreenshot(page, fullPage = false) {
  await ensureDir(BROWSER_SHOT_DIR)
  const file = path.join(
    BROWSER_SHOT_DIR,
    `shot_${stamp()}_${Math.random().toString(36).slice(2, 8)}.png`,
  )
  await page.screenshot({ path: file, fullPage })
  return file
}

// ---------------------------------------------------------------------------
// Dev server tools: chay server local, thu log/loi va cho URL san sang.
// ---------------------------------------------------------------------------

const SERVER_LOG_DIR = path.join(BROWSER_ROOT, "server-logs")
const serverSessions = new Map()
const SERVER_MAX_LINES = 2000
const SERVER_MAX_CHARS = 200000
const SERVER_LINE_MAX = 4000
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g
const SERVER_URL_RE =
  /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/[^\s"'`]*)?/gi
const SERVER_ERROR_RE =
  /\b(error|exception|fatal|panic|traceback|failed|failure|ECONNREFUSED|EADDRINUSE|EACCES|UnhandledPromiseRejection|Cannot find module|Module not found)\b|npm ERR!/i

function stripAnsi(value) {
  return String(value ?? "").replace(ANSI_RE, "")
}

function looksLikeServerError(text) {
  const value = String(text ?? "")
  if (!value.trim()) return false
  if (/\b0 errors?\b/i.test(value)) return false
  return SERVER_ERROR_RE.test(value)
}

function detectServerUrl(text) {
  SERVER_URL_RE.lastIndex = 0
  let match
  let last = null
  while ((match = SERVER_URL_RE.exec(text)) !== null) last = match[0]
  if (!last) return null
  return last.replace(/[),.;]+$/, "").replace("//0.0.0.0", "//localhost")
}

function timeLabel(timestamp) {
  const date = new Date(timestamp)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000))
  if (total < 60) return `${total}s`
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (minutes < 60) return `${minutes}m${seconds ? ` ${seconds}s` : ""}`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return `${hours}h${rest ? ` ${rest}m` : ""}`
}

function addServerLine(session, stream, raw) {
  const text =
    raw.length > SERVER_LINE_MAX ? `${raw.slice(0, SERVER_LINE_MAX)}...` : String(raw)
  const entry = { at: Date.now(), stream, text }
  session.lines.push(entry)
  session.chars += text.length

  while (session.lines.length > SERVER_MAX_LINES || session.chars > SERVER_MAX_CHARS) {
    const removed = session.lines.shift()
    if (!removed) break
    session.chars -= removed.text.length
    if (session.readIndex > 0) session.readIndex -= 1
  }

  const url = detectServerUrl(text)
  if (url) session.url = url

  fs.appendFile(
    session.logFile,
    `[${new Date(entry.at).toISOString()}] [${stream}] ${text}\n`,
    "utf8",
  ).catch(() => {})
}

function serverSummary(session) {
  const state = session.running
    ? "dang chay"
    : `da dung${session.exitCode !== null ? ` (code ${session.exitCode})` : ""}`
  return [
    `id: ${session.id}`,
    `trang thai: ${state}`,
    `pid: ${session.pid ?? "-"}`,
    `thoi gian: ${formatDuration(Date.now() - session.startedAt)}`,
    `cwd: ${session.cwd}`,
    `lenh: ${session.command}`,
    `url: ${session.url || "(chua phat hien)"}`,
    `log: ${session.logFile}`,
  ].join("\n")
}

function readServerLogs(session, options = {}) {
  const tail = Math.trunc(clampNumber(options.tail, 1, 500, 120))
  let window
  if (options.sinceLastRead === false) {
    window = session.lines.slice(-tail)
  } else {
    window = session.lines.slice(session.readIndex)
    session.readIndex = session.lines.length
  }

  const errors = window.filter((entry) => looksLikeServerError(entry.text))
  let displayed = window.slice(-tail)
  if (options.grep) {
    const needle = String(options.grep).toLowerCase()
    displayed = displayed.filter((entry) => entry.text.toLowerCase().includes(needle))
  }
  return { displayed, total: window.length, errors }
}

function formatServerLogs(session, options = {}) {
  const { displayed, total, errors } = readServerLogs(session, options)
  const lines = [serverSummary(session)]

  if (errors.length > 0) {
    lines.push(`CANH BAO: ${errors.length} dong co dau hieu loi.`)
    for (const entry of errors.slice(-8)) {
      lines.push(`- [${timeLabel(entry.at)}] ${shorten(entry.text, 400)}`)
    }
  }

  lines.push(`Log (${displayed.length}/${total} dong):`)
  if (displayed.length === 0) {
    lines.push("- (khong co log moi)")
  } else {
    for (const entry of displayed) {
      const flag = looksLikeServerError(entry.text) ? "[!] " : ""
      const text =
        entry.text.length > 1000 ? `${entry.text.slice(0, 1000)}...` : entry.text
      lines.push(`[${timeLabel(entry.at)}] [${entry.stream}] ${flag}${text}`)
    }
  }

  return lines.join("\n")
}

async function startServerProcess(input, context) {
  const id = slug(input.id || "default")
  const existing = serverSessions.get(id)
  if (existing && existing.running) {
    throw new Error(
      `Server '${id}' dang chay (pid ${existing.pid}). Goi server_stop truoc hoac dung id khac.`,
    )
  }

  const command = String(input.command ?? "").trim()
  if (!command) throw new Error("Thieu 'command'.")
  if (command.length > 4000) throw new Error("Lenh qua dai (gioi han 4000 ky tu).")

  const cwd = resolveInput(input.cwd ? String(input.cwd) : ".", context)
  const stat = await fs.stat(cwd).catch(() => null)
  if (!stat || !stat.isDirectory()) {
    throw new Error(`Thu muc khong ton tai hoac khong phai thu muc: ${cwd}`)
  }

  const env = { ...process.env }
  if (input.env && typeof input.env === "object") {
    for (const [key, value] of Object.entries(input.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new Error(`Ten bien moi truong khong hop le: ${key}`)
      }
      env[key] = String(value)
    }
  }

  await ensureDir(SERVER_LOG_DIR)
  const logFile = path.join(SERVER_LOG_DIR, `${id}-${stamp()}.log`)
  const child = spawn(command, {
    cwd,
    shell: true,
    windowsHide: true,
    env,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  })

  const session = {
    id,
    command,
    cwd,
    pid: child.pid ?? null,
    child,
    startedAt: Date.now(),
    running: true,
    exitCode: null,
    signal: null,
    lines: [],
    chars: 0,
    readIndex: 0,
    url: null,
    logFile,
    stopRequested: false,
  }
  serverSessions.set(id, session)

  const handle = (stream) => (chunk) => {
    const text = stripAnsi(chunk.toString("utf8"))
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) addServerLine(session, stream, line)
    }
  }
  child.stdout?.on("data", handle("out"))
  child.stderr?.on("data", handle("err"))

  child.on("error", (error) => {
    session.running = false
    addServerLine(session, "sys", `Khong khoi dong duoc: ${error.message}`)
  })
  child.on("exit", (code, signal) => {
    session.exitCode = code
    session.signal = signal
    session.running = false
    addServerLine(
      session,
      "sys",
      `Tien trinh ket thuc (code=${code ?? "null"}, signal=${signal ?? "null"})`,
    )
  })

  await sleep(clampNumber(input.startupMs, 0, 15000, 1200))
  return session
}

async function stopServerProcess(session) {
  if (!session.running || !session.pid) {
    session.running = false
    return
  }

  session.stopRequested = true
  if (process.platform === "win32") {
    try {
      await execFileAsync("taskkill", ["/PID", String(session.pid), "/T", "/F"], {
        timeout: 15000,
      })
    } catch {}
    await sleep(300)
    if (session.running) {
      try {
        session.child.kill()
      } catch {}
    }
  } else {
    try {
      process.kill(-session.pid, "SIGTERM")
    } catch {
      try {
        session.child.kill("SIGTERM")
      } catch {}
    }
    await sleep(1000)
    if (session.running) {
      try {
        process.kill(-session.pid, "SIGKILL")
      } catch {
        try {
          session.child.kill("SIGKILL")
        } catch {}
      }
    }
  }

  await sleep(200)
  session.running = false
}

async function stopAllServers() {
  const sessions = Array.from(serverSessions.values())
  await Promise.allSettled(sessions.map((session) => stopServerProcess(session)))
}

function resolveServerSession(id) {
  if (!id && serverSessions.size === 1) return serverSessions.values().next().value
  if (!id) {
    if (serverSessions.size === 0) {
      throw new Error("Chua co server nao. Goi server_start truoc.")
    }
    throw new Error(
      `Co nhieu server (${Array.from(serverSessions.keys()).join(", ")}). Hay truyen 'id'.`,
    )
  }
  const key = slug(id)
  const session = serverSessions.get(key)
  if (!session) {
    throw new Error(
      `Khong tim thay server '${key}'. Dang co: ${
        Array.from(serverSessions.keys()).join(", ") || "(khong co)"
      }`,
    )
  }
  return session
}

async function waitForUrl(input) {
  const raw = String(input.url ?? "").trim()
  if (!raw) throw new Error("Thieu 'url'.")
  const url = normalizeUrl(raw)
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`URL khong hop le: ${raw}`)
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("wait_for_url chi ho tro http/https.")
  }

  const timeout = clampNumber(input.timeoutMs, 500, 300000, 30000)
  const interval = clampNumber(input.intervalMs, 100, 10000, 500)
  const expectStatus =
    input.expectStatus !== undefined && input.expectStatus !== null
      ? Number(input.expectStatus)
      : null
  if (expectStatus !== null && !Number.isFinite(expectStatus)) {
    throw new Error("'expectStatus' phai la so.")
  }
  const expectText = input.expectText ? String(input.expectText) : null

  const startedAt = Date.now()
  const deadline = startedAt + timeout
  let attempts = 0
  let lastStatus = null
  let lastError = null
  let textMatched = false

  while (Date.now() <= deadline) {
    attempts += 1
    const remaining = Math.max(1000, deadline - Date.now() + 1000)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), Math.min(10000, remaining))

    try {
      const response = await fetch(url, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
        headers: { "user-agent": "opencode-system-ai/1.0" },
      })
      lastStatus = response.status
      const statusOk =
        expectStatus !== null ? response.status === expectStatus : response.status < 500

      if (statusOk) {
        if (!expectText) {
          try {
            await response.body?.cancel()
          } catch {}
          return {
            ok: true,
            url,
            status: response.status,
            attempts,
            elapsedMs: Date.now() - startedAt,
            expectText: null,
            textMatched: true,
          }
        }

        const body = await response.text()
        textMatched = body.toLowerCase().includes(expectText.toLowerCase())
        if (textMatched) {
          return {
            ok: true,
            url,
            status: response.status,
            attempts,
            elapsedMs: Date.now() - startedAt,
            expectText,
            textMatched: true,
          }
        }
        lastError = `Khong thay noi dung "${shorten(expectText, 100)}"`
      } else {
        lastError = `HTTP ${response.status}`
        try {
          await response.body?.cancel()
        } catch {}
      }
    } catch (error) {
      const code = error?.cause?.code ? ` (${error.cause.code})` : ""
      lastError =
        error?.name === "AbortError"
          ? "Het thoi gian cho moi lan thu"
          : `${error?.message || String(error)}${code}`
    } finally {
      clearTimeout(timer)
    }

    await sleep(interval)
  }

  return {
    ok: false,
    url,
    status: lastStatus,
    attempts,
    elapsedMs: Date.now() - startedAt,
    expectText,
    textMatched,
    error: lastError || "Het thoi gian cho",
  }
}

function formatWaitResult(result) {
  const lines = [
    `URL: ${result.url}`,
    `Ket qua: ${result.ok ? "SAN SANG" : "CHUA SAN SANG"}`,
    `HTTP: ${result.status ?? "-"}`,
    `So lan thu: ${result.attempts} | Thoi gian: ${formatDuration(result.elapsedMs)}`,
  ]
  if (result.expectText) {
    lines.push(
      `Noi dung cho: "${shorten(result.expectText, 100)}" -> ${
        result.textMatched ? "da thay" : "chua thay"
      }`,
    )
  }
  if (!result.ok) {
    lines.push(`Loi cuoi: ${result.error}`)
    lines.push("Goi server_logs de xem log server.")
  }
  return lines.join("\n")
}

async function performBrowserAction(session, input) {
  const page = session.page
  const action = String(input.action || "").toLowerCase()
  const timeoutMs = clampNumber(input.timeoutMs, 500, 120000, 15000)

  if (action === "goto" || action === "navigate") {
    if (!input.url) throw new Error("Action goto can 'url'.")
    const result = await navigatePage(page, input.url, input)
    return `Da tai ${result.url}${result.status !== null ? ` (HTTP ${result.status})` : ""}`
  }

  if (action === "back") {
    await page.goBack({ waitUntil: "load", timeout: timeoutMs })
    await sleep(500)
    return "Da quay lai trang truoc."
  }

  if (action === "forward") {
    await page.goForward({ waitUntil: "load", timeout: timeoutMs })
    await sleep(500)
    return "Da tien toi trang sau."
  }

  if (action === "reload") {
    await page.reload({ waitUntil: "load", timeout: timeoutMs })
    await sleep(500)
    return "Da tai lai trang."
  }

  if (action === "wait") {
    if (input.selector || input.text) {
      const { selector } = await findVisibleElement(page, input, timeoutMs)
      return `Da thay phan tu: ${selector}`
    }
    await sleep(clampNumber(input.waitMs ?? input.timeoutMs, 0, 120000, 1000))
    return "Da cho."
  }

  if (action === "waitforselector" || action === "wait_for_selector") {
    const { selector } = await findVisibleElement(page, input, timeoutMs)
    return `Da thay phan tu: ${selector}`
  }

  if (action === "scroll") {
    const amount = clampNumber(input.amount, -20000, 20000, 800)
    await page.evaluate((y) => window.scrollBy(0, y), amount)
    await sleep(300)
    return `Da cuon ${amount}px.`
  }

  if (action === "press") {
    const key = String(input.key || input.value || "").trim()
    if (!key) throw new Error("Action press can 'key'.")
    if (input.selector || input.text) {
      const { element, selector } = await findVisibleElement(page, input, timeoutMs)
      await element.focus()
      await page.keyboard.press(key)
      return `Da nhan ${key} tren ${selector}.`
    }
    await page.keyboard.press(key)
    return `Da nhan ${key}.`
  }

  if (
    action === "click" ||
    action === "hover" ||
    action === "select" ||
    action === "check" ||
    action === "uncheck" ||
    action === "type" ||
    action === "fill"
  ) {
    const { element, selector } = await findVisibleElement(page, input, timeoutMs)

    if (action === "click") {
      await element.click()
    } else if (action === "hover") {
      await element.hover()
    } else if (action === "select") {
      await element.select(String(input.value ?? ""))
    } else if (action === "check" || action === "uncheck") {
      const checked = await page.evaluate((el) => Boolean(el.checked), element)
      const want = action === "check"
      if (checked !== want) await element.click()
    } else {
      const value = String(input.value ?? "")
      await element.click()
      const modifier = process.platform === "darwin" ? "Meta" : "Control"
      await page.keyboard.down(modifier)
      await page.keyboard.press("KeyA")
      await page.keyboard.up(modifier)
      await page.keyboard.press("Backspace")
      if (value) await element.type(value, { delay: clampNumber(input.delayMs, 0, 500, 15) })
      if (input.submit === true) await page.keyboard.press("Enter")
    }

    await sleep(clampNumber(input.settleMs, 0, 10000, 400))
    const suffix =
      action === "type" || action === "fill"
        ? ` voi gia tri "${shorten(input.value, 100)}"`
        : ""
    return `Da ${action} tren ${selector}${suffix}.`
  }

  throw new Error(
    `Action khong ho tro: ${input.action}. Dung: goto, back, forward, reload, click, type, fill, press, hover, select, check, uncheck, scroll, wait, waitForSelector.`,
  )
}

export default Plugin.define({
  id: "system-ai.tools",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "handoff_write",
        description:
          "Ghi mot ban handoff vao %USERPROFILE%\\handoff theo dung dinh dang ten handoff_<job>_YYYY-MM-DD_HH-mm-ss.txt. Mac dinh chi xoa cac ban cu cung job sau khi luu thanh cong. Khong ghi bi mat vao noi dung.",
        input: {
          type: "object",
          properties: {
            job: { type: "string", description: "Ten cong viec, se duoc chuan hoa thanh slug." },
            content: { type: "string", description: "Toan bo noi dung ban handoff." },
            replaceSameJob: {
              type: "boolean",
              description: "Xoa cac ban handoff cu cung job sau khi luu. Mac dinh true.",
            },
          },
          required: ["job", "content"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input) => {
          const job = slug(input.job)
          await ensureDir(HANDOFF_DIR)
          const name = `handoff_${job}_${stamp()}.txt`
          const file = path.join(HANDOFF_DIR, name)
          await atomicWrite(file, String(input.content ?? ""))

          const removed = []
          if (input.replaceSameJob !== false) {
            const prefix = `handoff_${job}_`
            for (const entry of await listHandoffs()) {
              if (entry === name) continue
              if (!HANDOFF_NAME_RE.test(entry)) continue
              if (!entry.startsWith(prefix)) continue
              try {
                await fs.unlink(path.join(HANDOFF_DIR, entry))
                removed.push(entry)
              } catch {}
            }
          }

          return {
            content: `Da luu handoff: ${file}\nSo ban cu cung job da xoa: ${removed.length}`,
          }
        },
      })

      editor.add({
        name: "handoff_latest",
        description:
          "Doc ban handoff moi nhat trong %USERPROFILE%\\handoff. Uu tien dau thoi gian trong ten tep; co the loc theo job hoac chi dinh file. Tra ve duong dan, do tuoi va noi dung.",
        input: {
          type: "object",
          properties: {
            job: { type: "string", description: "Chi lay handoff cua job nay (tuy chon)." },
            file: { type: "string", description: "Doc dung mot ten tep handoff_*.txt (tuy chon)." },
            maxAgeMinutes: { type: "number", description: "Nguong tuoi toi da tinh bang phut. Mac dinh 120." },
            includeContent: { type: "boolean", description: "Tra ve ca noi dung. Mac dinh true." },
          },
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input) => {
          await ensureDir(HANDOFF_DIR)

          if (input.file) {
            const name = path.basename(String(input.file))
            if (!HANDOFF_NAME_RE.test(name)) {
              throw new Error("Ten tep khong khop mau handoff_*_YYYY-MM-DD_HH-mm-ss.txt.")
            }
            const file = path.join(HANDOFF_DIR, name)
            const content = await fs.readFile(file, "utf8")
            return { content: `File: ${file}\n\n${content.slice(0, 500000)}` }
          }

          let entries = (await listHandoffs()).filter((f) => HANDOFF_NAME_RE.test(f))
          if (input.job) {
            const prefix = `handoff_${slug(input.job)}_`
            entries = entries.filter((f) => f.startsWith(prefix))
          }

          if (entries.length === 0) {
            return { content: `Khong tim thay ban handoff nao trong ${HANDOFF_DIR}` }
          }

          let best = null
          for (const entry of entries) {
            const date = parseStampFromName(entry)
            if (!date) continue
            if (!best || date.getTime() > best.date.getTime()) best = { entry, date }
          }

          if (!best) {
            for (const entry of entries) {
              try {
                const st = await fs.stat(path.join(HANDOFF_DIR, entry))
                if (!best || st.mtime.getTime() > best.date.getTime()) best = { entry, date: st.mtime }
              } catch {}
            }
          }

          if (!best) return { content: `Khong doc duoc ban handoff nao trong ${HANDOFF_DIR}` }

          const file = path.join(HANDOFF_DIR, best.entry)
          const ageMinutes = (Date.now() - best.date.getTime()) / 60000
          const maxAge = typeof input.maxAgeMinutes === "number" ? input.maxAgeMinutes : 120
          const stale = ageMinutes > maxAge

          let out = `File: ${file}\nTuoi: ${ageMinutes.toFixed(1)} phut${stale ? " (cu hon nguong)" : ""}`
          if (input.includeContent !== false) {
            const content = await fs.readFile(file, "utf8")
            out += `\n\n${content.slice(0, 500000)}`
          }
          return { content: out }
        },
      })

      editor.add({
        name: "backup_path",
        description:
          "Sao luu mot tep hoac thu muc vao %USERPROFILE%\\.opencode\\backups truoc khi sua/xoa. Tra ve duong dan ban sao. Khong thay doi tep goc.",
        input: {
          type: "object",
          properties: {
            target: { type: "string", description: "Duong dan tep/thu muc can sao luu (tuong doi hoac tuyet doi)." },
            label: { type: "string", description: "Nhan ngan de dat ten thu muc backup (tuy chon)." },
          },
          required: ["target"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input, context) => {
          const src = resolveInput(input.target, context)
          assertSafeTarget(src)
          const st = await fs.stat(src)
          const destDir = path.join(BACKUP_DIR, `${stamp()}_${slug(input.label || path.basename(src))}`)
          await ensureDir(destDir)
          const dest = path.join(destDir, path.basename(src))
          await copyPath(src, dest, st.isDirectory())
          return { content: `Da sao luu: ${src}\n -> ${dest}` }
        },
      })

      editor.add({
        name: "quarantine_path",
        description:
          "Di chuyen mot tep/thu muc vao vung cach ly %USERPROFILE%\\.opencode\\backups\\quarantine_* thay vi xoa vinh vien. Co the khoi phuc bang cach di chuyen nguoc lai.",
        input: {
          type: "object",
          properties: {
            target: { type: "string", description: "Duong dan tep/thu muc can cach ly." },
            label: { type: "string", description: "Nhan ngan (tuy chon)." },
          },
          required: ["target"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input, context) => {
          const src = resolveInput(input.target, context)
          assertSafeTarget(src)
          const st = await fs.stat(src)
          const destDir = path.join(BACKUP_DIR, `quarantine_${stamp()}`)
          await ensureDir(destDir)
          const dest = path.join(destDir, path.basename(src))
          try {
            await fs.rename(src, dest)
          } catch {
            await copyPath(src, dest, st.isDirectory())
            await fs.rm(src, { recursive: st.isDirectory(), force: true })
          }
          return { content: `Da cach ly: ${src}\n -> ${dest}\nKhoi phuc bang cach di chuyen nguoc lai.` }
        },
      })

      editor.add({
        name: "secret_scan",
        description:
          "Quet van ban hoac mot tep de tim dau hieu bi mat (token, API key, private key, JWT...). Chi doc, khong sua. Gia tri bi mat duoc che di.",
        input: {
          type: "object",
          properties: {
            text: { type: "string", description: "Van ban can quet (tuy chon)." },
            path: { type: "string", description: "Duong dan tep can quet (tuy chon)." },
          },
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input, context) => {
          let text = input.text
          if (typeof text !== "string" && input.path) {
            const file = resolveInput(input.path, context)
            const st = await fs.stat(file)
            if (!st.isFile()) throw new Error("Duong dan khong phai tep.")
            if (st.size > 2_000_000) throw new Error("Tep qua lon de quet (gioi han 2 MB).")
            text = await fs.readFile(file, "utf8")
          }
          if (typeof text !== "string") {
            throw new Error("Can cung cap 'text' hoac 'path'.")
          }
          const findings = scanText(text.slice(0, 2_000_000))
          if (findings.length === 0) {
            return { content: "Khong tim thay dau hieu bi mat." }
          }
          const body = findings
            .map((f) => `- dong ${f.line}: ${f.type} -> ${f.preview}`)
            .join("\n")
          return { content: `Phat hien ${findings.length} dau hieu:\n${body}` }
        },
      })

      editor.add({
        name: "env_info",
        description:
          "Tra ve thong tin moi truong: he dieu hanh, kien truc, phien ban Node, thu muc lam viec, ngay gio, va tom tat trang thai Git. Chi doc.",
        input: {
          type: "object",
          properties: {
            includeGit: { type: "boolean", description: "Bao gom tom tat Git. Mac dinh true." },
          },
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input, context) => {
          const cwd = context?.directory || process.cwd()
          const lines = [
            `platform: ${process.platform}`,
            `arch: ${process.arch}`,
            `node: ${process.version}`,
            `cwd: ${cwd}`,
            `home: ${os.homedir()}`,
            `date: ${new Date().toISOString()}`,
            `handoff_dir: ${HANDOFF_DIR}`,
            `backup_dir: ${BACKUP_DIR}`,
            `plugin_dir: ${pluginDirectory()}`,
          ]

          if (input.includeGit !== false) {
            try {
              const { stdout: branch } = await execFileAsync(
                "git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeout: 5000 },
              )
              const { stdout: status } = await execFileAsync(
                "git", ["status", "--porcelain"], { cwd, timeout: 5000 },
              )
              const changes = status.trim() ? status.trim().split(/\r?\n/).length : 0
              lines.push(`git_branch: ${branch.trim()}`)
              lines.push(`git_changes: ${changes}`)
            } catch {
              lines.push("git: khong phai repo hoac khong kha dung")
            }
          }

          return { content: lines.join("\n") }
        },
      })

      editor.add({
        name: "browser_open",
        description:
          "Mo trinh duyet that (Chrome/Edge) de AI va nguoi dung cung thao tac. Neu co 'url' thi tai trang ngay. Tra ve URL, tieu de, cac phan tu tuong tac, noi dung ngan va TU DONG kem moi loi console/network/pageerror phat hien duoc. Mac dinh hien cua so de nguoi dung test.",
        input: {
          type: "object",
          properties: {
            url: { type: "string", description: "Dia chi can mo (tuy chon)." },
            headless: {
              type: "boolean",
              description: "Chay an khong hien cua so. Mac dinh false de nguoi dung xem va test.",
            },
            width: { type: "number", description: "Chieu rong cua so, mac dinh 1280." },
            height: { type: "number", description: "Chieu cao cua so, mac dinh 800." },
            waitUntil: {
              type: "string",
              enum: ["load", "domcontentloaded", "networkidle0", "networkidle2"],
              description: "Dieu kien cho tai trang.",
            },
            timeoutMs: { type: "number", description: "Thoi gian cho toi da khi tai trang (ms)." },
            settleMs: { type: "number", description: "Cho them sau khi tai xong de bat loi (ms)." },
            maxText: { type: "number", description: "So ky tu noi dung trang toi da, mac dinh 4000." },
          },
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input) =>
          withBrowserLock(async () => {
            const session = await ensureBrowser(input)
            let status = null
            let navError = null
            if (input.url) {
              try {
                const result = await navigatePage(session.page, input.url, input)
                status = result.status
              } catch (error) {
                navError = error?.message || String(error)
                recordBrowserError("navigation.failed", navError)
              }
            } else {
              await sleep(300)
            }

            const state = await readPageState(session.page, { maxText: input.maxText ?? 4000 })
            const errors = drainBrowserErrors()
            const parts = []
            parts.push(`Da mo trinh duyet${input.headless === true ? " (an)" : " (hien thi de test)"}.`)
            if (status !== null) parts.push(`HTTP: ${status}`)
            if (navError) parts.push(`LOI TAI TRANG: ${navError}`)
            parts.push(formatPageState(state, { includeElements: true, includeText: true }))
            parts.push(formatBrowserErrors(errors))
            parts.push(sessionStatus(session))
            return { content: parts.join("\n\n") }
          }),
      })

      editor.add({
        name: "browser_act",
        description:
          "Thao tac tren trang dang mo: goto, back, forward, reload, click, type/fill, press, hover, select, check/uncheck, scroll, wait, waitForSelector. Moi lan goi TU DONG tra ve loi console/network/pageerror moi phat sinh de AI sua. Dung 'selector' (CSS) hoac 'text' de chi phan tu.",
        input: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: [
                "goto",
                "navigate",
                "back",
                "forward",
                "reload",
                "click",
                "type",
                "fill",
                "press",
                "hover",
                "select",
                "check",
                "uncheck",
                "scroll",
                "wait",
                "waitForSelector",
              ],
              description: "Hanh dong can thuc hien.",
            },
            selector: { type: "string", description: "CSS selector cua phan tu (tuy chon)." },
            text: { type: "string", description: "Tim phan tu theo noi dung chu (tuy chon)." },
            url: { type: "string", description: "Dia chi cho action goto/navigate." },
            value: {
              type: "string",
              description: "Gia tri cho type/fill/select, hoac ten phim cho press.",
            },
            key: { type: "string", description: "Ten phim cho action press, vi du Enter, Tab, Escape." },
            amount: { type: "number", description: "So pixel cuon cho action scroll (am = len)." },
            waitMs: { type: "number", description: "Thoi gian cho cho action wait khi khong co selector." },
            timeoutMs: { type: "number", description: "Thoi gian cho toi da (ms), mac dinh 15000." },
            settleMs: { type: "number", description: "Cho them sau thao tac de bat loi (ms)." },
            delayMs: { type: "number", description: "Do tre giua cac ky tu khi type (ms)." },
            submit: { type: "boolean", description: "Nhan Enter sau khi type/fill." },
            includeText: { type: "boolean", description: "Tra kem noi dung trang sau thao tac." },
            includeElements: {
              type: "boolean",
              description: "Tra kem danh sach phan tu tuong tac sau thao tac.",
            },
            screenshot: { type: "boolean", description: "Chup anh PNG sau thao tac." },
            fullPage: { type: "boolean", description: "Chup toan trang khi screenshot=true." },
            maxText: { type: "number", description: "So ky tu noi dung toi da khi includeText=true." },
          },
          required: ["action"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input) =>
          withBrowserLock(async () => {
            const session = requireBrowserSession()
            let note = null
            let actionError = null
            try {
              note = await performBrowserAction(session, input)
            } catch (error) {
              actionError = error?.message || String(error)
              recordBrowserError("action.failed", actionError)
            }

            const state = await readPageState(session.page, { maxText: input.maxText ?? 3000 })
            const errors = drainBrowserErrors()
            const parts = []
            if (actionError) parts.push(`LOI THAO TAC: ${actionError}`)
            else parts.push(note)

            const includeElements = input.includeElements === true || Boolean(actionError)
            const includeText = input.includeText === true
            if (includeElements || includeText) {
              parts.push(
                formatPageState(state, {
                  includeMeta: true,
                  includeElements,
                  includeText,
                }),
              )
            } else {
              parts.push(`URL: ${state.url}`)
              parts.push(`Title: ${state.title || "(khong co)"}`)
            }

            if (input.screenshot === true) {
              const file = await takeScreenshot(session.page, input.fullPage === true)
              parts.push(`Anh chup: ${file}\nDoc anh bang tool read (read ho tro PNG).`)
            }

            if (errors.length > 0) {
              parts.unshift(`CANH BAO: phat hien ${errors.length} loi trong khi thao tac.`)
            }
            parts.push(formatBrowserErrors(errors))
            return { content: parts.join("\n\n") }
          }),
      })

      editor.add({
        name: "browser_state",
        description:
          "Doc trang hien tai: URL, tieu de, phan tu tuong tac, noi dung van ban, loi moi va tuy chon chup anh. Dung de AI 'nhin' trang truoc/sau khi nguoi dung test.",
        input: {
          type: "object",
          properties: {
            includeText: { type: "boolean", description: "Kem noi dung van ban. Mac dinh true." },
            includeElements: {
              type: "boolean",
              description: "Kem danh sach phan tu tuong tac. Mac dinh true.",
            },
            maxText: { type: "number", description: "So ky tu noi dung toi da, mac dinh 6000." },
            screenshot: { type: "boolean", description: "Chup anh PNG va tra ve duong dan." },
            fullPage: { type: "boolean", description: "Chup toan trang khi screenshot=true." },
          },
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input) =>
          withBrowserLock(async () => {
            const session = requireBrowserSession()
            const state = await readPageState(session.page, { maxText: input.maxText ?? 6000 })
            const errors = drainBrowserErrors()
            const parts = [
              formatPageState(state, {
                includeElements: input.includeElements !== false,
                includeText: input.includeText !== false,
              }),
            ]
            if (input.screenshot === true) {
              const file = await takeScreenshot(session.page, input.fullPage === true)
              parts.push(`Anh chup: ${file}\nDoc anh bang tool read (read ho tro PNG).`)
            }
            parts.push(formatBrowserErrors(errors))
            parts.push(sessionStatus(session))
            return { content: parts.join("\n\n") }
          }),
      })

      editor.add({
        name: "browser_errors",
        description:
          "Lay loi trinh duyet da thu thap (console, pageerror, network, HTTP >= 400, dialog). Mac dinh chi lay loi moi; co the lay tat ca hoac xoa log.",
        input: {
          type: "object",
          properties: {
            mode: {
              type: "string",
              enum: ["new", "all"],
              description: "new = loi chua gui, all = toan bo. Mac dinh new.",
            },
            limit: { type: "number", description: "So loi toi da tra ve, mac dinh 50." },
            clear: { type: "boolean", description: "Xoa log sau khi doc. Mac dinh false." },
          },
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input) =>
          withBrowserLock(async () => {
            const session = browserSession
            if (!session) return { content: "Chua mo trinh duyet." }

            const mode = input.mode === "all" ? "all" : "new"
            const list = mode === "all" ? session.errors.slice() : drainBrowserErrors()
            const limit = clampNumber(input.limit, 1, 500, 50)
            let body
            if (list.length === 0) {
              body = "Khong co loi nao."
            } else {
              const shown = list.slice(-limit)
              body = shown.map((entry) => `- [${entry.at}] [${entry.kind}] ${entry.message}`).join("\n")
              if (list.length > shown.length) {
                body += `\n- ... con ${list.length - shown.length} loi khac`
              }
            }

            if (input.clear === true) {
              session.errors = []
              session.drained = 0
            }
            return {
              content: `Che do: ${mode} | Tong: ${list.length}\n${body}\nLog: ${session.logFile}`,
            }
          }),
      })

      editor.add({
        name: "browser_close",
        description:
          "Dong trinh duyet va tra ve tong ket loi da thu thap. Ho so/cookie duoc giu lai trong %USERPROFILE%\\.opencode\\browser-profile.",
        input: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async () =>
          withBrowserLock(async () => {
            const session = browserSession
            if (!session) return { content: "Khong co phien trinh duyet nao dang mo." }

            const total = session.errors.length
            const logFile = session.logFile
            const recent = session.errors.slice(-10)
            try {
              await session.browser.close()
            } catch {}
            browserSession = null

            const lines = [
              `Da dong trinh duyet. Tong loi da ghi: ${total}.`,
              `Log: ${logFile}`,
              `Ho so: ${BROWSER_PROFILE_DIR}`,
            ]
            if (recent.length > 0) {
              lines.push("Loi gan nhat:")
              for (const entry of recent) lines.push(`- [${entry.kind}] ${entry.message}`)
            }
            return { content: lines.join("\n") }
          }),
      })

      editor.add({
        name: "server_start",
        description:
          "Khoi dong dev server local bang lenh shell (npm run dev, python -m ..., ...). Tu thu stdout/stderr, phat hien URL localhost, luu log va tra ve log/loi ban dau. Chi chay khi nguoi dung yeu cau kiem tra ung dung hoac da dong y ro rang.",
        input: {
          type: "object",
          properties: {
            command: { type: "string", description: "Lenh khoi dong server." },
            id: {
              type: "string",
              description: "Ten phien server, mac dinh 'default'. Dung khi chay nhieu server.",
            },
            cwd: { type: "string", description: "Thu muc chay lenh, mac dinh thu muc du an." },
            env: {
              type: "object",
              additionalProperties: { type: "string" },
              description: "Bien moi truong bo sung.",
            },
            startupMs: {
              type: "number",
              description: "Thoi gian cho thu log ban dau (ms), mac dinh 1200.",
            },
          },
          required: ["command"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input, context) => {
          const session = await startServerProcess(input, context)
          const headline = session.running
            ? `Da khoi dong server '${session.id}'.`
            : `Server '${session.id}' da dung ngay sau khi khoi dong. Xem loi ben duoi.`
          const parts = [
            headline,
            formatServerLogs(session, { tail: 80, sinceLastRead: true }),
            session.running
              ? "Goi wait_for_url de cho server san sang, server_logs de doc log moi, server_stop de dung."
              : "Sua loi roi goi server_start lai.",
          ]
          return { content: parts.join("\n\n") }
        },
      })

      editor.add({
        name: "server_logs",
        description:
          "Doc log dev server (stdout/stderr) va tu dong danh dau loi. Mac dinh chi lay log moi ke tu lan doc truoc; co the lay theo tail hoac loc chuoi.",
        input: {
          type: "object",
          properties: {
            id: {
              type: "string",
              description: "Ten phien server (tuy chon neu chi co mot server).",
            },
            tail: { type: "number", description: "So dong toi da tra ve, mac dinh 200." },
            sinceLastRead: {
              type: "boolean",
              description: "Chi lay log moi. Mac dinh true.",
            },
            grep: {
              type: "string",
              description: "Chi hien dong chua chuoi nay (khong phan biet hoa thuong).",
            },
          },
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input) => {
          const session = resolveServerSession(input.id)
          const output = formatServerLogs(session, {
            tail: input.tail ?? 200,
            sinceLastRead: input.sinceLastRead !== false,
            grep: input.grep,
          })
          const suffix = session.running
            ? ""
            : "\n\nServer da dung. Goi server_start de chay lai."
          return { content: `${output}${suffix}` }
        },
      })

      editor.add({
        name: "server_stop",
        description:
          "Dung dev server da khoi dong boi server_start (ket thuc ca cay tien trinh) va tra ve log/loi cuoi.",
        input: {
          type: "object",
          properties: {
            id: {
              type: "string",
              description: "Ten phien server (tuy chon neu chi co mot server).",
            },
          },
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input) => {
          const session = resolveServerSession(input.id)
          const wasRunning = session.running
          await stopServerProcess(session)
          const output = formatServerLogs(session, { tail: 80, sinceLastRead: true })
          return {
            content: `Da dung server '${session.id}'${
              wasRunning ? "" : " (truoc do da dung)"
            }.\n\n${output}`,
          }
        },
      })

      editor.add({
        name: "wait_for_url",
        description:
          "Cho mot URL http/https san sang bang cach lap lai GET. Khong can trinh duyet. Ho tro kiem tra ma trang thai va noi dung tra ve. Dung sau server_start.",
        input: {
          type: "object",
          properties: {
            url: {
              type: "string",
              description: "URL can cho, vi du http://localhost:5173.",
            },
            timeoutMs: {
              type: "number",
              description: "Tong thoi gian cho toi da (ms), mac dinh 30000.",
            },
            intervalMs: {
              type: "number",
              description: "Khoang cach giua cac lan thu (ms), mac dinh 500.",
            },
            expectStatus: {
              type: "number",
              description: "Ma HTTP bat buoc. Mac dinh chap nhan moi ma < 500.",
            },
            expectText: {
              type: "string",
              description: "Chuoi phai co trong noi dung tra ve.",
            },
          },
          required: ["url"],
          additionalProperties: false,
        },
        options: { codemode: true },
        execute: async (input) => {
          const result = await waitForUrl(input)
          return { content: formatWaitResult(result) }
        },
      })
    })

    return async () => {
      await stopAllServers()
    }
  },
})

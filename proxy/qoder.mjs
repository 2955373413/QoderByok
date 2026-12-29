import { execFileSync } from "node:child_process"
import { X509Certificate } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

// Qoder CN IDE / Qoder 国际版的 settings.json 是 JSONC（可能带注释、尾逗号），这里做宽松解析
export function parseJsonc(text) {
  let stripped = ""
  let inString = false
  let escape = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString) {
      stripped += ch
      if (escape) escape = false
      else if (ch === "\\") escape = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      stripped += ch
      continue
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++
      stripped += "\n"
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++
      i++
      continue
    }
    stripped += ch
  }

  let noTrailing = ""
  inString = false
  escape = false
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i]
    if (inString) {
      noTrailing += ch
      if (escape) escape = false
      else if (ch === "\\") escape = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      noTrailing += ch
      continue
    }
    if (ch === ",") {
      let j = i + 1
      while (j < stripped.length && /\s/.test(stripped[j])) j++
      if (stripped[j] === "}" || stripped[j] === "]") continue
    }
    noTrailing += ch
  }
  return JSON.parse(noTrailing)
}

// 把 Qoder 的高级代理设置改成手动代理，并返回原始值用于暂停时恢复
export function applyProxyToSettings(text, proxyUrl) {
  const root = parseJsonc(text)
  if (!root || typeof root !== "object" || Array.isArray(root)) throw new Error("settings.json 顶层不是对象")
  const hadApp = Object.prototype.hasOwnProperty.call(root, "app")
  const app = root.app && typeof root.app === "object" && !Array.isArray(root.app) ? root.app : {}
  const backup = {
    hadApp,
    hadMode: Object.prototype.hasOwnProperty.call(app, "configAdvancedProxyMode"),
    mode: app.configAdvancedProxyMode,
    hadUrl: Object.prototype.hasOwnProperty.call(app, "configAdvancedProxyURL"),
    url: app.configAdvancedProxyURL,
  }
  app.configAdvancedProxyMode = "manual"
  app.configAdvancedProxyURL = proxyUrl
  root.app = app
  return { text: JSON.stringify(root, null, 4) + "\n", backup }
}

export function restoreProxyInSettings(text, backup) {
  const root = parseJsonc(text)
  if (!root || typeof root !== "object" || Array.isArray(root)) throw new Error("settings.json 顶层不是对象")
  const app = root.app && typeof root.app === "object" && !Array.isArray(root.app) ? root.app : {}
  if (backup.hadMode) app.configAdvancedProxyMode = backup.mode
  else delete app.configAdvancedProxyMode
  if (backup.hadUrl) app.configAdvancedProxyURL = backup.url
  else delete app.configAdvancedProxyURL
  if (backup.hadApp || Object.keys(app).length > 0) root.app = app
  else delete root.app
  return JSON.stringify(root, null, 4) + "\n"
}

export function qoderSettingsFiles({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (env.QODERBYOK_QODER_SETTINGS) return [{ id: "custom", file: env.QODERBYOK_QODER_SETTINGS }]
  if (platform === "win32") {
    const appData = env.APPDATA || join(home, "AppData", "Roaming")
    return [
      { id: "qoder-cn", file: join(appData, "QoderCN", "User", "settings.json") },
      { id: "qoder", file: join(appData, "Qoder", "User", "settings.json") },
    ]
  }
  if (platform === "darwin") {
    return [
      { id: "qoder-cn", file: join(home, "Library", "Application Support", "QoderCN", "User", "settings.json") },
      { id: "qoder", file: join(home, "Library", "Application Support", "Qoder", "User", "settings.json") },
    ]
  }
  const configHome = env.XDG_CONFIG_HOME || join(home, ".config")
  return [
    { id: "qoder-cn", file: join(configHome, "QoderCN", "User", "settings.json") },
    { id: "qoder", file: join(configHome, "Qoder", "User", "settings.json") },
  ]
}

export function qoderLabel(id) {
  return id === "qoder" ? "Qoder 国际版" : id === "qoder-cn" ? "Qoder CN IDE" : "Qoder"
}

export function backupPath(dataDir) {
  return join(dataDir, "backup.json")
}

export function readBackup(dataDir) {
  const file = backupPath(dataDir)
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

export function writeBackup(dataDir, backup) {
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(backupPath(dataDir), JSON.stringify(backup, null, 2) + "\n")
}

export function clearBackup(dataDir) {
  try {
    rmSync(backupPath(dataDir), { force: true })
  } catch {}
}

// 一键启用：备份原始代理设置并改为本地代理；重复调用不会覆盖最早的原始值
export function enableQoderProxy({ proxyUrl, files = qoderSettingsFiles(), dataDir }) {
  const backup = readBackup(dataDir) || { createdAt: new Date().toISOString(), proxyUrl, ideSettings: [] }
  backup.proxyUrl = proxyUrl
  if (!Array.isArray(backup.ideSettings)) backup.ideSettings = []
  const changed = []
  for (const entry of files) {
    if (!existsSync(entry.file)) continue
    try {
      const result = applyProxyToSettings(readFileSync(entry.file, "utf8"), proxyUrl)
      writeFileSync(entry.file, result.text)
      if (!backup.ideSettings.some((item) => item.file === entry.file)) {
        backup.ideSettings.push({ file: entry.file, id: entry.id, ...result.backup })
      }
      changed.push({ ...entry, ok: true })
    } catch (err) {
      changed.push({ ...entry, ok: false, error: err?.message ?? String(err) })
    }
  }
  writeBackup(dataDir, backup)
  return { backup, changed }
}

// 暂停恢复：按备份还原 Qoder 设置并清掉备份
export function disableQoderProxy({ dataDir }) {
  const backup = readBackup(dataDir)
  if (!backup) return { restored: [], missingBackup: true }
  const restored = []
  for (const entry of backup.ideSettings || []) {
    if (!existsSync(entry.file)) {
      restored.push({ file: entry.file, id: entry.id, ok: false, error: "文件不存在" })
      continue
    }
    try {
      writeFileSync(entry.file, restoreProxyInSettings(readFileSync(entry.file, "utf8"), entry))
      restored.push({ file: entry.file, id: entry.id, ok: true })
    } catch (err) {
      restored.push({ file: entry.file, id: entry.id, ok: false, error: err?.message ?? String(err) })
    }
  }
  clearBackup(dataDir)
  return { restored, missingBackup: false }
}

export function caThumbprint(caPath) {
  return new X509Certificate(readFileSync(caPath)).fingerprint.replace(/:/g, "")
}

function runCertutil(args) {
  execFileSync("certutil", args, { stdio: "ignore", windowsHide: true })
}

export function manualTrustHint(caPath, platform = process.platform) {
  if (platform === "darwin") {
    return `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "${caPath}"`
  }
  return `sudo cp "${caPath}" /usr/local/share/ca-certificates/qoderbyok-ca.crt && sudo update-ca-certificates`
}

export function isCaTrusted(caPath, { platform = process.platform, run = runCertutil } = {}) {
  if (platform !== "win32" || !existsSync(caPath)) return false
  try {
    run(["-user", "-verifystore", "Root", caThumbprint(caPath)])
    return true
  } catch {
    return false
  }
}

export function trustCa(caPath, opts = {}) {
  const platform = opts.platform ?? process.platform
  if (platform !== "win32") {
    return { ok: false, reason: "unsupported", message: manualTrustHint(caPath, platform) }
  }
  if (!existsSync(caPath)) return { ok: false, reason: "missing", message: `找不到 CA 证书：${caPath}` }
  if (isCaTrusted(caPath, opts)) return { ok: true, added: false }
  try {
    ;(opts.run ?? runCertutil)(["-user", "-addstore", "Root", caPath])
    return { ok: true, added: true }
  } catch (err) {
    return { ok: false, reason: "error", message: err?.message ?? String(err) }
  }
}

export function untrustCa(caPath, opts = {}) {
  const platform = opts.platform ?? process.platform
  if (platform !== "win32") return { ok: true, removed: false, skipped: true }
  if (!existsSync(caPath)) return { ok: true, removed: false }
  if (!isCaTrusted(caPath, opts)) return { ok: true, removed: false }
  try {
    ;(opts.run ?? runCertutil)(["-user", "-delstore", "Root", caThumbprint(caPath)])
    return { ok: true, removed: true }
  } catch (err) {
    return { ok: false, removed: false, message: err?.message ?? String(err) }
  }
}
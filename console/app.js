const API = "/__qoderbyok/api"
const $ = (selector) => document.querySelector(selector)

// Qoder 自己的服务域名与遥测域名：拦截会破坏登录和添加模型，一律不允许加入拦截
const KNOWN_QODER_DOMAINS = [
  "gateway.qoder.com.cn",
  "lingma-api.tongyi.aliyun.com",
  "openapi.qoder.com.cn",
  "qoder.com.cn",
  "marketplace.lingma.aliyun.com",
]

function isBlocklisted(host) {
  return (
    KNOWN_QODER_DOMAINS.includes(host) ||
    host.endsWith(".qoder.com.cn") ||
    host.endsWith(".qoder.cn") ||
    host.endsWith(".lingma.aliyun.com") ||
    host.endsWith(".tongyi.aliyun.com") ||
    (host.includes(".oss-") && host.endsWith(".aliyuncs.com")) ||
    host.endsWith(".exp-tas.com") ||
    host.endsWith(".data.microsoft.com")
  )
}

const ui = { state: null, lastSeq: 0, formFilled: false }

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue
    if (key === "class") node.className = value
    else if (key === "text") node.textContent = value
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value)
    else node.setAttribute(key, value)
  }
  for (const child of [].concat(children)) {
    if (child === undefined || child === null) continue
    node.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
  return node
}

async function api(path, options = {}) {
  const res = await fetch(API + path, options)
  return res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))
}

function formatTime(iso) {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString("zh-CN", { hour12: false })
}

function formatUptime(startedAt) {
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(startedAt).getTime()) / 1000))
  if (seconds < 60) return `${seconds} 秒`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟`
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor((seconds % 3600) / 60)} 分钟`
}

function setSaveResult(text) {
  $("#save-result").textContent = text
}

function render() {
  const s = ui.state
  if (!s) return
  $("#status-dot").classList.remove("off")
  $("#version").textContent = `v${s.version} · pid ${s.pid}`
  const runState = $("#run-state")
  runState.classList.remove("off")
  runState.textContent = `服务运行中 · ${formatUptime(s.startedAt)}`
  const caState = $("#ca-state")
  caState.classList.toggle("ok", Boolean(s.caTrusted))
  caState.textContent = s.caTrusted ? "CA：已信任（on 时自动安装）" : s.caExists ? "CA：未信任" : "CA：未生成"
  $("#c-upstream").textContent = s.upstream
  $("#c-key").textContent = s.apiKey.set ? s.apiKey.masked : "未设置"
  $("#c-key-state").textContent = s.apiKey.set ? "代理会用它替换 Qoder 里填的占位 Key" : "请先在下方配置里填写 API Key"
  $("#c-model").textContent = s.defaultModel || "（不指定，原样透传）"
  $("#c-mapping-count").textContent = `模型映射 ${Object.keys(s.models || {}).length} 条`
  $("#c-listen").textContent = `http://${s.relay.host}:${s.relay.port}/`
  $("#c-config-file").textContent = s.configFile ? `配置文件：${s.configFile}` : `配置文件：尚未保存（保存时写入 ${s.dataDir}/config.json）`
  renderHosts(s)
  renderGuide(s)
  if (!ui.formFilled) fillForm(s)
  else updateCatalog(s.catalog)
}

function renderHosts(s) {
  const mitmStats = s.stats?.mitm || {}
  const tunnelStats = s.stats?.tunnel || {}

  const mitmList = $("#mitm-list")
  mitmList.textContent = ""
  for (const host of s.mitm.hosts) {
    mitmList.append(
      el("div", { class: "host-row" }, [
        el("span", { class: "host-name mono", text: host, title: host }),
        el("span", { class: "badge ok", text: `拦截 ${mitmStats[host] || 0}` }),
        el("button", { type: "button", class: "secondary", text: "移除", onclick: () => saveHosts(s.mitm.hosts.filter((h) => h !== host)) }),
      ]),
    )
  }
  if (s.mitm.hosts.length === 0) mitmList.append(el("div", { class: "muted small", text: "拦截名单为空" }))
  $("#mitm-total").textContent = ` · ${s.mitm.hosts.length} 个`

  const tunnelList = $("#tunnel-list")
  tunnelList.textContent = ""
  const tunnelHosts = Object.keys(tunnelStats)
    .filter((host) => !s.mitm.hosts.includes(host))
    .sort((a, b) => tunnelStats[b] - tunnelStats[a])
  for (const host of tunnelHosts) {
    const blocked = isBlocklisted(host)
    tunnelList.append(
      el("div", { class: "host-row" }, [
        el("span", { class: "host-name mono", text: host, title: host }),
        el("span", { class: "badge", text: `透传 ${tunnelStats[host]}` }),
        blocked
          ? el("button", { type: "button", class: "secondary", disabled: true, text: "不应拦截", title: "这是 Qoder 自己的服务或遥测域名，拦截会导致 Qoder 异常" })
          : el("button", { type: "button", class: "primary", text: "加入拦截", onclick: () => saveHosts([...s.mitm.hosts, host]) }),
      ]),
    )
  }
  if (tunnelHosts.length === 0) tunnelList.append(el("div", { class: "muted small", text: "还没有透传记录" }))
  $("#tunnel-total").textContent = ` · ${tunnelHosts.length} 个`
}

function renderGuide(s) {
  const shownHost = s.relay.host === "0.0.0.0" || s.relay.host === "::" ? "127.0.0.1" : s.relay.host
  $("#trust-cmd").textContent = s.trustCommand
  $("#proxy-url").textContent = `http://${shownHost}:${s.relay.port}`
  $("#relay-url").textContent = `http://${shownHost}:${s.relay.port}/v1`
  $("#hosts-lines").textContent = s.mitm.hosts.map((host) => `127.0.0.1 ${host}`).join("\n")
}

function updateCatalog(catalog) {
  const list = $("#catalog-list")
  list.textContent = ""
  for (const model of catalog || []) {
    list.append(el("option", { value: model.id, label: `${model.name} · 上下文 ${model.context}` }))
  }
}

function addAliasRow(alias = "", target = "") {
  const row = el("div", { class: "alias-row" }, [
    el("input", { class: "alias-key", type: "text", placeholder: "Qoder 请求的模型名，如 deepseek-chat", value: alias, spellcheck: "false" }),
    el("span", { class: "arrow", text: "→" }),
    el("input", { class: "alias-value", type: "text", list: "catalog-list", placeholder: "TokenRhythm 模型 ID，如 glm-5.1", value: target, spellcheck: "false" }),
    el("button", { type: "button", class: "secondary", text: "删除", onclick: () => row.remove() }),
  ])
  $("#alias-rows").append(row)
}

function fillForm(s) {
  $("#upstream-input").value = s.upstream
  $("#apikey-input").value = ""
  $("#apikey-input").placeholder = s.apiKey.set ? `留空表示不修改（当前 ${s.apiKey.masked}）` : "粘贴 TokenRhythm API Key（sk_…）"
  $("#default-model-input").value = s.defaultModel || ""
  $("#hosts-input").value = (s.mitm.hosts || []).join("\n")
  const rows = $("#alias-rows")
  rows.textContent = ""
  for (const [alias, target] of Object.entries(s.models || {})) addAliasRow(alias, target)
  updateCatalog(s.catalog)
  ui.formFilled = true
}

async function refreshState() {
  const data = await api("/state")
  if (!data.ok) throw new Error(data.error || "state failed")
  ui.state = data
  render()
}

async function saveHosts(hosts) {
  const added = hosts.filter((host) => !ui.state.mitm.hosts.includes(host))
  const blocked = added.filter(isBlocklisted)
  const rest = added.filter((host) => !isBlocklisted(host))
  if (blocked.length > 0) setSaveResult(`已忽略：${blocked.join(", ")} 是 Qoder 自己的服务或遥测域名，不能拦截`)
  if (rest.length === 0 && blocked.length > 0) return
  const result = await api("/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mitm: { hosts } }),
  })
  if (!result.ok) {
    setSaveResult(result.errors?.join("；") || result.error || "保存失败")
    return
  }
  ui.state = result.state
  $("#hosts-input").value = result.state.mitm.hosts.join("\n")
  render()
  setSaveResult(result.changedHosts ? "已更新拦截域名：CONNECT 代理立即生效；--mitm 的 443 服务需重启" : "拦截域名没有变化")
}

async function onSave(event) {
  event.preventDefault()
  const models = {}
  for (const row of document.querySelectorAll("#alias-rows .alias-row")) {
    const alias = row.querySelector(".alias-key").value.trim()
    const target = row.querySelector(".alias-value").value.trim()
    if (alias && target) models[alias] = target
  }
  const hosts = $("#hosts-input")
    .value.split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const patch = {
    upstream: $("#upstream-input").value.trim(),
    defaultModel: $("#default-model-input").value.trim(),
    models,
    mitm: { hosts },
  }
  const key = $("#apikey-input").value.trim()
  if (key) patch.apiKey = key

  setSaveResult("保存中…")
  const result = await api("/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  })
  if (!result.ok) {
    setSaveResult(result.errors?.join("；") || result.error || "保存失败")
    return
  }
  ui.state = result.state
  fillForm(result.state)
  render()
  setSaveResult(`已保存到 ${result.savedTo}${result.changedHosts ? "（CONNECT 代理立即生效；--mitm 的 443 服务需重启）" : ""}`)
}

async function onTest() {
  const out = $("#test-result")
  out.textContent = "测试中…"
  const result = await api("/test", { method: "POST" })
  out.textContent = result.ok
    ? `${result.message} · ${result.latencyMs}ms${result.models != null ? ` · ${result.models} 个模型` : ""}`
    : `${result.message}（${result.latencyMs}ms）`
}

async function pollLogs() {
  const result = await api(`/logs?since=${ui.lastSeq}`)
  if (!result.ok) return
  if (result.entries?.length) {
    const logs = $("#logs")
    for (const entry of result.entries) {
      logs.append(
        el("div", { class: `log-line ${entry.level || "info"}` }, [
          el("span", { class: "log-time", text: formatTime(entry.time) }),
          el("span", { class: "log-msg", text: entry.message }),
        ]),
      )
    }
    while (logs.childElementCount > 300) logs.firstElementChild.remove()
    if ($("#log-follow").checked) logs.scrollTop = logs.scrollHeight
  }
  if (typeof result.lastSeq === "number") ui.lastSeq = Math.max(ui.lastSeq, result.lastSeq)
}

async function onCopyClick(event) {
  const btn = event.target.closest(".copy-btn")
  if (!btn) return
  const target = document.getElementById(btn.dataset.copyTarget)
  const text = target?.textContent || ""
  try {
    await navigator.clipboard.writeText(text)
    btn.textContent = "已复制"
  } catch {
    const range = document.createRange()
    range.selectNodeContents(target)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    btn.textContent = "请按 Ctrl+C"
  }
  setTimeout(() => {
    btn.textContent = "复制"
  }, 1500)
}

async function onAction(type, confirmText) {
  if (confirmText && !confirm(confirmText)) return
  setSaveResult("执行中…")
  const result = await api("/action", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type }),
  })
  if (!result.ok) {
    setSaveResult(result.error || "操作失败")
    return
  }
  if (type === "restart") {
    setSaveResult(`${result.message}，页面即将自动重连`)
    setTimeout(() => location.reload(), 1500)
    return
  }
  const parts = []
  for (const entry of result.restored || []) {
    parts.push(entry.ok ? `${entry.id} 已恢复` : `${entry.id} 恢复失败：${entry.error}`)
  }
  if (result.missingBackup) parts.push("没有找到备份，Qoder 设置保持原样")
  if (result.caRemoved) parts.push("本地 CA 已移除")
  setSaveResult(parts.length ? `一键恢复完成：${parts.join("；")}` : "已停止服务")
  setTimeout(() => location.reload(), 2000)
}

async function init() {
  $("#btn-add-alias").addEventListener("click", () => addAliasRow())
  $("#config-form").addEventListener("submit", onSave)
  $("#btn-test").addEventListener("click", onTest)
  $("#btn-restart").addEventListener("click", () =>
    onAction("restart", "重启 QoderByok 服务？Qoder 的代理设置保持不变，本页面会自动重连。"),
  )
  $("#btn-pause").addEventListener("click", () =>
    onAction("pause", "一键恢复：把 Qoder 代理设置还原为官方配置、停止本地服务并移除 CA。确定继续？"),
  )
  $("#btn-clear-logs").addEventListener("click", async () => {
    await api("/logs/clear", { method: "POST" })
    $("#logs").textContent = ""
  })
  document.addEventListener("click", onCopyClick)

  try {
    await refreshState()
    await pollLogs()
  } catch {
    $("#status-dot").classList.add("off")
    const runState = $("#run-state")
    runState.classList.add("off")
    runState.textContent = "服务未运行（qoderbyok start / on）"
  }
  setInterval(() => {
    if (!document.hidden) refreshState().catch(() => {})
  }, 3000)
  setInterval(() => {
    if (!document.hidden) pollLogs().catch(() => {})
  }, 1500)
}

init()

const DEFAULT_CONSOLE_URL = "http://127.0.0.1:8787/"
const $ = (selector) => document.querySelector(selector)

function normalizeUrl(value) {
  const text = String(value || "").trim()
  if (!text) return DEFAULT_CONSOLE_URL
  try {
    const url = new URL(text)
    if (url.protocol !== "http:" && url.protocol !== "https:") return DEFAULT_CONSOLE_URL
    return url.toString()
  } catch {
    return DEFAULT_CONSOLE_URL
  }
}

function describeUsage(usage) {
  if (!usage || typeof usage !== "object") return ""
  const parts = []
  if (usage.calls != null) parts.push(`调用 ${usage.calls}`)
  if (usage.errors != null) parts.push(`错误 ${usage.errors}`)
  const tokens = usage.tokens ?? usage.totalTokens ?? usage.total_tokens
  if (tokens != null && typeof tokens !== "object") parts.push(`Token ${tokens}`)
  if (usage.cost != null && typeof usage.cost !== "object") parts.push(`费用 ${usage.cost}`)
  return parts.length ? `今日调用（全部供应商）：${parts.join(" · ")}` : ""
}

async function main() {
  await magpie.ready

  let options = {}
  try {
    options = (await magpie.options.get()) || {}
  } catch {}
  let consoleUrl = normalizeUrl(options.consoleUrl)
  const input = $("#console-input")
  const urlText = $("#console-url")
  const applyUrl = (url) => {
    consoleUrl = url
    urlText.textContent = url
    input.value = url
  }
  applyUrl(consoleUrl)

  $("#save-url").addEventListener("click", async () => {
    const next = normalizeUrl(input.value)
    applyUrl(next)
    try {
      await magpie.options.set({ ...options, consoleUrl: next })
      $("#open-hint").textContent = "地址已保存"
    } catch {
      $("#open-hint").textContent = "保存失败"
    }
  })

  $("#open-console").addEventListener("click", () => {
    window.location.href = consoleUrl
  })

  try {
    const providers = await magpie.read("providers:list")
    const list = Array.isArray(providers) ? providers : (providers?.providers ?? [])
    const found = list.find((item) => item && String(item.id || "").startsWith("tokenrhythm"))
    $("#provider-state").textContent = found
      ? `已发现供应商：${found.name || found.id}（${found.id}）`
      : "还没有登录 TokenRhythm 供应商：在 Magpie 的插件页里登录 tokenrhythm 即可。"
  } catch (err) {
    $("#provider-state").textContent = `读取供应商列表失败：${err?.message ?? err}`
  }

  try {
    const usage = await magpie.read("usage:summary", { period: "today" })
    $("#usage-state").textContent = describeUsage(usage)
  } catch {
    $("#usage-state").textContent = ""
  }
}

main()
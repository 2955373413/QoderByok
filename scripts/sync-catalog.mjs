#!/usr/bin/env node
// 从 TokenRhythm 公开的模型页（https://tokenrhythm.studio/models）重新生成 catalog.mjs。
// 用法：node scripts/sync-catalog.mjs
import { writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const MODELS_PAGE = "https://tokenrhythm.studio/models"
const OUT_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "catalog.mjs")
const INPUT_MODALITIES = new Set(["text", "image", "audio", "video"])
const DEFAULT_OUTPUT = 65536

// 模型页把数据以 {"mutations":[],"queries":[...]} 的 JSON 内嵌在 <script> 里，模型目录在其中一个数组里
export function extractCatalog(html) {
  const match = html.match(/<script[^>]*>(\{"mutations".*?)<\/script>/s)
  if (!match) throw new Error("模型页里找不到内嵌数据，页面结构可能已变化")
  const state = JSON.parse(match[1])
  for (const query of state.queries ?? []) {
    const data = query?.state?.data
    if (Array.isArray(data) && data.some((item) => item && typeof item === "object" && "contextWindow" in item && "capabilities" in item)) {
      return data.filter((item) => item && item.type === "chat")
    }
  }
  throw new Error("模型页数据里没有模型目录")
}

export function toModelConfig(model) {
  const context = Number(model.contextWindow) || 0
  const output = Number(model.maxOutputTokens) || Math.min(context || DEFAULT_OUTPUT, DEFAULT_OUTPUT)
  const input = (model.modalities ?? []).filter((m) => INPUT_MODALITIES.has(m))
  if (!input.includes("text")) input.unshift("text")
  const config = {
    name: model.name || model.id,
    limit: { context, output },
    reasoning: Boolean(model.capabilities?.reasoning ?? model.supportsReasoning),
    tool_call: Boolean(model.capabilities?.tools ?? model.supportsTools),
    modalities: { input, output: ["text"] },
  }
  const efforts = model.reasoningSupportedEfforts ?? []
  if (efforts.length > 0) config.variants = Object.fromEntries(efforts.map((effort) => [effort, {}]))
  // 只按厂商展示的实付价判断：两项都是 0 才当作免费
  const inputPrice = Number(model.effectiveInputPrice ?? model.inputPrice)
  const outputPrice = Number(model.effectiveOutputPrice ?? model.outputPrice)
  if (inputPrice === 0 && outputPrice === 0) config.free = true
  return config
}

export function buildCatalog(models) {
  return Object.fromEntries(models.map((model) => [model.id, toModelConfig(model)]))
}

async function main() {
  const res = await fetch(MODELS_PAGE, { headers: { accept: "text/html" } })
  if (!res.ok) throw new Error(`GET ${MODELS_PAGE} 返回 HTTP ${res.status}`)
  const catalog = buildCatalog(extractCatalog(await res.text()))
  const count = Object.keys(catalog).length
  if (count === 0) throw new Error("模型页没有返回任何对话模型")
  const today = new Date().toISOString().slice(0, 10)
  const lines = [
    "// 由 scripts/sync-catalog.mjs 自动生成，请勿手工编辑。",
    `// 来源：${MODELS_PAGE}（生成于 ${today}）`,
    "// 只收录 TokenRhythm 的对话模型；账号实际可用的模型由 provider.models 钩子按 GET /v1/models 过滤。",
    "",
    "export const CATALOG = {",
    ...Object.entries(catalog).map(([id, config]) => `  ${JSON.stringify(id)}: ${JSON.stringify(config)},`),
    "}",
    "",
  ]
  await writeFile(OUT_FILE, lines.join("\n"), "utf8")
  console.log(`已写入 ${OUT_FILE}：${count} 个对话模型`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}

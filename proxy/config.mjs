import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

export const DEFAULT_UPSTREAM = "https://tokenrhythm.studio/v1"
export const DEFAULT_MODEL = "deepseek-v4.1-flash-1214"

// Qoder CN IDE 预置服务商（bailian / qwencloud-cn / zhipu / kimi / minimax / deepseek / xiaomi-china）的接口域名
// 实际 Base URL 由 Qoder 服务端下发，没列到的域名会在代理日志里以 tunnel 开头显示，按日志补进来即可
export const DEFAULT_MITM_HOSTS = [
  "api.deepseek.com",
  "api.moonshot.cn",
  "api.kimi.com",
  "open.bigmodel.cn",
  "api.minimaxi.com",
  "api.minimax.chat",
  "dashscope.aliyuncs.com",
  "coding.dashscope.aliyuncs.com",
  "cn-beijing.maas.qwencloudapi.com",
  "maas.qwencloudapi.com",
  "api.xiaomimimo.com",
  "token-plan-cn.xiaomimimo.com",
]

export function defaultConfig() {
  return {
    upstream: DEFAULT_UPSTREAM,
    apiKey: "",
    host: "127.0.0.1",
    port: 8787,
    defaultModel: DEFAULT_MODEL,
    models: {},
    mitm: {
      enabled: false,
      port: 443,
      hosts: [...DEFAULT_MITM_HOSTS],
    },
    dataDir: "~/.qoderbyok",
    console: true,
  }
}

export function expandHome(value, home = homedir()) {
  if (typeof value !== "string") return value
  if (value === "~") return home
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(home, value.slice(2))
  return value
}

// 配置查找顺序：--config 指定的文件 > ./qoderbyok.config.json > ~/.qoderbyok/config.json
export function findConfigFile(cwd = process.cwd(), home = homedir()) {
  const local = join(cwd, "qoderbyok.config.json")
  if (existsSync(local)) return local
  const user = join(home, ".qoderbyok", "config.json")
  if (existsSync(user)) return user
  return null
}

export function loadConfig({ cwd = process.cwd(), home = homedir(), file, env = process.env } = {}) {
  const base = defaultConfig()
  const path = file ? resolve(cwd, expandHome(file, home)) : findConfigFile(cwd, home)
  let fromFile = {}
  if (path) {
    if (!existsSync(path)) throw new Error(`配置文件不存在：${path}`)
    fromFile = JSON.parse(readFileSync(path, "utf8"))
  }
  const merged = {
    ...base,
    ...fromFile,
    mitm: { ...base.mitm, ...(fromFile.mitm ?? {}) },
  }
  if (env.QODERBYOK_API_KEY) merged.apiKey = env.QODERBYOK_API_KEY
  if (env.TOKENRHYTHM_API_KEY) merged.apiKey = env.TOKENRHYTHM_API_KEY
  if (env.QODERBYOK_UPSTREAM) merged.upstream = env.QODERBYOK_UPSTREAM
  if (env.QODERBYOK_PORT) merged.port = Number(env.QODERBYOK_PORT)
  if (env.QODERBYOK_DEFAULT_MODEL) merged.defaultModel = env.QODERBYOK_DEFAULT_MODEL

  merged.upstream = String(merged.upstream || DEFAULT_UPSTREAM).replace(/\/+$/, "")
  merged.apiKey = typeof merged.apiKey === "string" ? merged.apiKey.trim() : ""
  merged.host = merged.host || "127.0.0.1"
  merged.port = Number(merged.port) || 8787
  merged.models = merged.models && typeof merged.models === "object" && !Array.isArray(merged.models) ? merged.models : {}
  merged.defaultModel = typeof merged.defaultModel === "string" ? merged.defaultModel.trim() : ""
  merged.dataDir = resolve(cwd, expandHome(String(merged.dataDir || "~/.qoderbyok"), home))
  merged.mitm.port = Number(merged.mitm.port) || 443
  merged.mitm.hosts = Array.isArray(merged.mitm.hosts)
    ? merged.mitm.hosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean)
    : [...DEFAULT_MITM_HOSTS]
  merged.console = merged.console !== false
  merged.configFile = path
  return merged
}

#!/usr/bin/env node
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CATALOG } from "../catalog.mjs"
import { ensureCertificates } from "../proxy/certs.mjs"
import { defaultConfig, loadConfig } from "../proxy/config.mjs"
import { createHttpsMitmServer, createRelayServer } from "../proxy/relay.mjs"

const HELP = `QoderByok — 让 Qoder CN / Qoder 国际版通过本地代理使用 TokenRhythm（或任意 OpenAI 兼容上游）

用法：
  qoderbyok init [--force]            在当前目录生成 qoderbyok.config.json
  qoderbyok start [--mitm]            启动本地中转（默认 127.0.0.1:8787）；--mitm 同时启动 443 拦截服务
  qoderbyok ca                        生成并显示本地 CA 证书路径与信任命令
  qoderbyok hosts                     打印 Qoder CN 需要加入系统 hosts 的行
  qoderbyok models                    列出 TokenRhythm 对话模型
  qoderbyok help

通用选项：
  --config <file>                     指定配置文件（默认 ./qoderbyok.config.json，其次 ~/.qoderbyok/config.json）
  --port <port>                       覆盖中转端口（start）
  --host <host>                       覆盖监听地址（start）

环境变量：
  TOKENRHYTHM_API_KEY / QODERBYOK_API_KEY   TokenRhythm API Key（覆盖配置文件）
  QODERBYOK_UPSTREAM                        上游 Base URL（默认 https://tokenrhythm.studio/v1）
  QODERBYOK_PORT                            本地中转端口
  QODERBYOK_DEFAULT_MODEL                   未匹配到模型时使用的 TokenRhythm 模型

Qoder 国际版（个人版）：设置 → 模型 → + 添加 → 自定义服务商 → Custom → OpenAI Compatible，
  Base URL 填 http://127.0.0.1:8787/v1，API Key 任意，Model ID 填 TokenRhythm 模型名。

Qoder CN IDE（1.46.x 预置服务商不可改 Base URL）：先 qoderbyok ca 信任本地 CA，再把 Qoder CN IDE
  设置 → 高级设置 → 代理设置模式 选「手动」、代理服务器地址填 http://127.0.0.1:8787；
  或 qoderbyok start --mitm 后把 qoderbyok hosts 的输出加入 hosts 文件。
  代理日志里以 tunnel 开头的行是未拦截的域名，如确认是模型接口域名，加入 mitm.hosts 后重启。
`

function log(message) {
  process.stderr.write(`[${new Date().toLocaleTimeString("zh-CN", { hour12: false })}] ${message}\n`)
}

function parseArgs(argv) {
  const args = { _: [], flags: new Set(), options: {} }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--mitm" || arg === "--force") args.flags.add(arg)
    else if (arg === "--help" || arg === "-h") args.flags.add("--help")
    else if (arg === "--config" || arg === "--port" || arg === "--host") args.options[arg.slice(2)] = argv[++i]
    else args._.push(arg)
  }
  return args
}

function cmdInit(args) {
  const target = join(process.cwd(), "qoderbyok.config.json")
  if (existsSync(target) && !args.flags.has("--force")) {
    console.error(`${target} 已存在，加 --force 覆盖`)
    process.exitCode = 1
    return
  }
  writeFileSync(target, JSON.stringify(defaultConfig(), null, 2) + "\n")
  console.log(`已生成 ${target}`)
  console.log("下一步：")
  console.log("  1. 在 qoderbyok.config.json 的 apiKey 填写 TokenRhythm API Key（或设置环境变量 TOKENRHYTHM_API_KEY）")
  console.log("  2. 运行 qoderbyok start（Qoder CN 用 qoderbyok start --mitm）")
  console.log("  3. Qoder 国际版：自定义模型 → OpenAI Compatible，Base URL 填 http://127.0.0.1:8787/v1，API Key 任意，Model ID 填 TokenRhythm 模型名")
  console.log("     Qoder CN：按 qoderbyok ca 与 qoderbyok hosts 的输出配置代理或 hosts")
}

function cmdStart(args) {
  const config = loadConfig({ file: args.options.config })
  if (args.options.port) config.port = Number(args.options.port) || config.port
  if (args.options.host) config.host = args.options.host
  if (!config.apiKey) {
    console.error("缺少 TokenRhythm API Key：在 qoderbyok.config.json 里填写 apiKey，或设置环境变量 TOKENRHYTHM_API_KEY")
    process.exitCode = 1
    return
  }

  const servers = []
  const relay = createRelayServer(config, {
    log,
    getCerts: () => ensureCertificates(config.dataDir, config.mitm.hosts),
  })
  servers.push(relay)
  relay.on("error", (err) => {
    console.error(`中转服务（${config.host}:${config.port}）启动失败：${err.code === "EADDRINUSE" ? "端口被占用" : err.message}`)
    process.exit(1)
  })
  relay.listen(config.port, config.host, () => {
    console.log("QoderByok 已启动")
    console.log(`  中转地址（Qoder 国际版 / CLI）：http://${config.host}:${config.port}/v1`)
    console.log(`  上游：${config.upstream}（默认模型：${config.defaultModel || "不指定"}）`)
    if (config.configFile) console.log(`  配置文件：${config.configFile}`)
    console.log("")
    console.log("Qoder 国际版（个人版）：设置 → 模型 → + 添加 → 自定义服务商 → Custom → OpenAI Compatible")
    console.log(`  Base URL：http://${config.host}:${config.port}/v1`)
    console.log("  API Key：任意占位值（如 sk-qoderbyok），代理会替换成配置里的 TokenRhythm Key")
    console.log(`  Model ID：TokenRhythm 模型名（如 ${config.defaultModel || "deepseek-v4.1-flash-1214"}），其他名字按映射规则转换`)
    console.log("")
    console.log("Qoder CN IDE：设置 → 高级设置 → 代理设置模式 选「手动」，代理服务器地址填 http://127.0.0.1:" + config.port)
    console.log("  本地 Go 后端的模型请求会走这个代理：mitm.hosts 里的域名解密后改写到 TokenRhythm，其他域名透明透传")
    console.log("  首次使用先运行 qoderbyok ca 信任本地 CA；日志里 tunnel 开头的域名如确认是模型接口，加入 mitm.hosts 后重启")
    console.log("  备选（hosts 方案）：qoderbyok start --mitm，并把 qoderbyok hosts 的输出加入 hosts 文件")
  })

  if (args.flags.has("--mitm") || config.mitm.enabled) {
    let certs
    try {
      certs = ensureCertificates(config.dataDir, config.mitm.hosts)
    } catch (err) {
      console.error(`生成 CA 证书失败：${err?.message ?? err}`)
    }
    if (certs) {
      const mitm = createHttpsMitmServer(config, certs, { log })
      servers.push(mitm)
      mitm.on("error", (err) => {
        const why = err.code === "EADDRINUSE" ? "端口被占用" : err.code === "EACCES" ? "没有权限" : err.message
        console.error(`MITM 服务（${config.host}:${config.mitm.port}）启动失败：${why}`)
      })
      mitm.listen(config.mitm.port, config.host, () => {
        console.log("")
        console.log(`  MITM 已监听 https://${config.host}:${config.mitm.port}`)
        console.log(`  拦截域名：${config.mitm.hosts.join(", ")}`)
        console.log(`  CA 证书：${certs.caPath}（信任方法见 qoderbyok ca）`)
      })
    }
  }

  const shutdown = () => {
    for (const server of servers) {
      try {
        server.close()
        server.closeAllConnections?.()
      } catch {}
    }
    process.exit(0)
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
}

function cmdCa(args) {
  const config = loadConfig({ file: args.options.config })
  const certs = ensureCertificates(config.dataDir, config.mitm.hosts)
  console.log(`CA 证书：${certs.caPath}`)
  console.log(`覆盖域名：${certs.hosts.join(", ")}`)
  console.log("")
  console.log("信任 CA（选对应系统的一条执行）：")
  console.log(`  Windows：certutil -user -addstore Root "${certs.caPath}"`)
  console.log(`  macOS：  sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "${certs.caPath}"`)
  console.log("  Linux：  sudo cp ca.pem /usr/local/share/ca-certificates/qoderbyok-ca.crt && sudo update-ca-certificates")
  console.log("")
  console.log('取消信任：Windows 用 certutil -user -delstore Root "QoderByok Local CA"')
  console.log("提醒：CA 私钥保存在同目录的 ca-key.pem，不要发给别人")
}

function cmdHosts(args) {
  const config = loadConfig({ file: args.options.config })
  console.log("# 把下面的行加入系统 hosts 文件（Windows：C:\\Windows\\System32\\drivers\\etc\\hosts；macOS/Linux：/etc/hosts）")
  console.log("# 仅 Qoder CN 预置服务商方案需要；不用时删掉这些行即可恢复")
  for (const host of config.mitm.hosts) console.log(`127.0.0.1 ${host}`)
}

function cmdModels() {
  for (const [id, model] of Object.entries(CATALOG)) {
    const vision = model.modalities.input.includes("image") ? "视觉" : "纯文本"
    console.log(`${id.padEnd(32)} ${String(model.name).padEnd(26)} 上下文 ${model.limit.context} · 输出 ${model.limit.output} · ${vision}`)
  }
}

const args = parseArgs(process.argv.slice(2))
const command = args._[0] || "help"

if (args.flags.has("--help") || command === "help") {
  console.log(HELP)
} else if (command === "init") {
  cmdInit(args)
} else if (command === "start") {
  cmdStart(args)
} else if (command === "ca") {
  cmdCa(args)
} else if (command === "hosts") {
  cmdHosts(args)
} else if (command === "models") {
  cmdModels()
} else {
  console.error(`未知命令：${command}\n`)
  console.log(HELP)
  process.exitCode = 1
}

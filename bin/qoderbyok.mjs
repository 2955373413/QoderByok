#!/usr/bin/env node
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CATALOG } from "../catalog.mjs"
import { ensureCertificates } from "../proxy/certs.mjs"
import { defaultConfig, loadConfig } from "../proxy/config.mjs"
import { createConsole } from "../proxy/console.mjs"
import { createLogBus } from "../proxy/logbus.mjs"
import {
  disableQoderProxy,
  enableQoderProxy,
  isCaTrusted,
  qoderLabel,
  qoderSettingsFiles,
  readBackup,
  trustCa,
  untrustCa,
} from "../proxy/qoder.mjs"
import { createHttpsMitmServer, createRelayServer } from "../proxy/relay.mjs"

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version

const HELP = `QoderByok — 让 Qoder CN / Qoder 国际版通过本地代理使用 TokenRhythm（或任意 OpenAI 兼容上游）

用法：
  qoderbyok init [--force]            在当前目录生成 qoderbyok.config.json
  qoderbyok on                        一键启用：信任 CA、把 Qoder 代理设置切到本地代理，并启动服务（推荐入口）
  qoderbyok pause                     一键暂停：停掉服务并把 Qoder 代理设置恢复为原来的官方配置
  qoderbyok status                    查看启用状态、备份与 CA 是否已信任
  qoderbyok start [--mitm]            只启动本地中转与 Web 控制台（http://127.0.0.1:8787/），不改 Qoder 设置；--mitm 同时启动 443 拦截服务
  qoderbyok ca                        生成并显示本地 CA 证书路径与信任命令
  qoderbyok hosts                     打印 Qoder CN 需要加入系统 hosts 的行
  qoderbyok models                    列出 TokenRhythm 对话模型
  qoderbyok help

一键脚本：
  on.cmd / pause.cmd（Windows）或 bash on.sh / pause.sh（macOS/Linux）效果相同，双击或运行即可。

Web 控制台（随 start / on 启动，只在 127.0.0.1 可访问）：
  查看状态、域名拦截/透传统计、实时日志，在线修改 apiKey / 默认模型 / 模型映射 / mitm.hosts，
  并可直接测试上游连通性；配置里 "console": false 可关闭。

通用选项：
  --config <file>                     指定配置文件（默认 ./qoderbyok.config.json，其次 ~/.qoderbyok/config.json）
  --port <port>                       覆盖中转端口（start / on）
  --host <host>                       覆盖监听地址（start / on）
  --no-qoder                         on 时只启动服务，不修改 Qoder 的代理设置
  --no-ca                            on 时不自动信任 CA

环境变量：
  TOKENRHYTHM_API_KEY / QODERBYOK_API_KEY   TokenRhythm API Key（覆盖配置文件）
  QODERBYOK_UPSTREAM                        上游 Base URL（默认 https://tokenrhythm.studio/v1）
  QODERBYOK_PORT                            本地中转端口
  QODERBYOK_DEFAULT_MODEL                   未匹配到模型时使用的 TokenRhythm 模型

Qoder 国际版（个人版）：设置 → 模型 → + 添加 → 自定义服务商 → Custom → OpenAI Compatible，
  Base URL 填 http://127.0.0.1:8787/v1，API Key 任意，Model ID 填 TokenRhythm 模型名。

Qoder CN IDE（1.46.x 预置服务商不可改 Base URL）：on 会自动把「高级设置 → 代理设置模式」
  改为「手动」并填入本地代理地址，模型请求经代理改写；pause 恢复原设置。
  或手动：qoderbyok start --mitm 后把 qoderbyok hosts 的输出加入 hosts 文件。
  代理日志里以 tunnel 开头的行是未拦截的域名，如确认是模型接口域名，加入 mitm.hosts 后重启。
`

function parseArgs(argv) {
  const args = { _: [], flags: new Set(), options: {} }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--mitm" || arg === "--force" || arg === "--no-qoder" || arg === "--no-ca") args.flags.add(arg)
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
  console.log("  2. 双击 on.cmd（或运行 npx qoderbyok on）一键启用：信任 CA、切 Qoder 代理、启动控制台 http://127.0.0.1:8787/")
  console.log("  3. Qoder 国际版：自定义模型 → OpenAI Compatible，Base URL 填 http://127.0.0.1:8787/v1，API Key 任意，Model ID 填 TokenRhythm 模型名")
}

// 启动中转 + 控制台 + 可选 443 拦截；on 与 start 共用
function startServer(config, { mitmFlag = false } = {}) {
  // 控制台的「重启」按钮靠这份运行信息重新拉起自己
  config.__runtime = { command: "start", configFile: config.configFile, mitm: Boolean(mitmFlag || config.mitm.enabled) }
  const logBus = createLogBus()
  const log = (message) => {
    logBus.push(message)
    process.stderr.write(`[${new Date().toLocaleTimeString("zh-CN", { hour12: false })}] ${message}\n`)
  }
  const stats = { mitm: {}, tunnel: {} }
  const onHost = (type, host) => {
    stats[type][host] = (stats[type][host] ?? 0) + 1
  }
  const consoleHandler = config.console === false ? undefined : createConsole({ config, version: VERSION, logBus, stats })

  const servers = []
  const relay = createRelayServer(config, {
    log,
    getCerts: () => ensureCertificates(config.dataDir, config.mitm.hosts),
    onHost,
    console: consoleHandler,
  })
  servers.push(relay)
  relay.on("error", (err) => {
    console.error(`中转服务（${config.host}:${config.port}）启动失败：${err.code === "EADDRINUSE" ? "端口被占用" : err.message}`)
    process.exit(1)
  })
  relay.listen(config.port, config.host, () => {
    const shownHost = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host
    console.log("QoderByok 已启动")
    console.log(`  中转地址（Qoder 国际版 / CLI）：http://${config.host}:${config.port}/v1`)
    if (config.console !== false) console.log(`  Web 控制台：http://${shownHost}:${config.port}/`)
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
    console.log("  日志里 tunnel 开头的域名如确认是模型接口，加入 mitm.hosts 后重启")
    console.log("  备选（hosts 方案）：qoderbyok start --mitm，并把 qoderbyok hosts 的输出加入 hosts 文件")
  })

  if (mitmFlag || config.mitm.enabled) {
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

  const pidFile = join(config.dataDir, "server.pid")
  const shutdown = () => {
    try {
      rmSync(pidFile, { force: true })
    } catch {}
    for (const server of servers) {
      try {
        server.close()
        server.closeAllConnections?.()
      } catch {}
    }
    process.exit(0)
  }
  writeFileSync(pidFile, `${process.pid}\n`)
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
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
  startServer(config, { mitmFlag: args.flags.has("--mitm") })
}

// 一键启用：CA 信任 + Qoder 代理切换 + 启动服务
function cmdOn(args) {
  const config = loadConfig({ file: args.options.config })
  if (args.options.port) config.port = Number(args.options.port) || config.port
  if (args.options.host) config.host = args.options.host
  if (!config.apiKey) {
    console.error("缺少 TokenRhythm API Key：在 qoderbyok.config.json 里填写 apiKey，或设置环境变量 TOKENRHYTHM_API_KEY")
    process.exitCode = 1
    return
  }

  // 1) CA 证书：生成并信任（Windows 自动 certutil，macOS/Linux 打印命令）
  let certs = null
  try {
    certs = ensureCertificates(config.dataDir, config.mitm.hosts)
  } catch (err) {
    console.error(`生成 CA 证书失败：${err?.message ?? err}`)
  }
  if (!args.flags.has("--no-ca") && certs) {
    const trusted = isCaTrusted(certs.caPath)
    if (!trusted) {
      const result = trustCa(certs.caPath)
      if (result.ok && result.added) console.log(`✓ 已信任本地 CA：${certs.caPath}`)
      else if (result.ok) console.log(`CA 已在信任列表中：${certs.caPath}`)
      else console.error(`信任 CA 失败，请手动执行：${result.message}`)
    } else {
      console.log(`CA 已在信任列表中：${certs.caPath}`)
    }
  }

  // 2) 把 Qoder 的代理设置切到本地代理（备份原始值，pause 时恢复）
  if (!args.flags.has("--no-qoder")) {
    const proxyUrl = `http://${config.host}:${config.port}`
    const files = qoderSettingsFiles()
    const found = files.filter((entry) => existsSync(entry.file))
    if (found.length === 0) {
      console.error("没有找到 Qoder 的 settings.json，用 --no-qoder 跳过这一步，或手动在 Qoder 里设置代理")
      process.exitCode = 1
      return
    }
    const { backup, changed } = enableQoderProxy({ proxyUrl, files: found, dataDir: config.dataDir })
    for (const entry of changed) {
      const label = qoderLabel(entry.id)
      console.log(entry.ok ? `✓ ${label}（${entry.file}）代理已切换` : `✗ ${label}（${entry.file}）失败：${entry.error}`)
    }
    console.log(`已备份原始代理设置到 ${join(config.dataDir, "backup.json")}（qoderbyok pause 会恢复）`)
  }

  // 3) 启动服务
  startServer(config, { mitmFlag: args.flags.has("--mitm") || config.mitm.enabled })
}

// 一键暂停：停掉 on 启动的服务、恢复 Qoder 原设置、移除 CA
function cmdPause(args) {
  const config = loadConfig({ file: args.options.config })
  const pidFile = join(config.dataDir, "server.pid")
  if (existsSync(pidFile)) {
    let pid = null
    try {
      pid = Number(readFileSync(pidFile, "utf8").trim())
    } catch {}
    if (Number.isInteger(pid) && pid > 0) {
      try {
        if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" })
        else process.kill(pid, "SIGTERM")
        console.log(`✓ 已停止本地服务进程 ${pid}`)
      } catch (err) {
        console.log(`本地服务进程 ${pid} 已不在运行（${err?.message ?? err}）`)
      }
    }
    try {
      rmSync(pidFile, { force: true })
    } catch {}
  }

  let restoredAny = false
  let failedAny = false
  const result = disableQoderProxy({ dataDir: config.dataDir })
  if (result.missingBackup) {
    console.log("没有找到备份：Qoder 代理设置保持原样")
  } else {
    for (const entry of result.restored) {
      const label = qoderLabel(entry.id)
      if (entry.ok) {
        restoredAny = true
        console.log(`✓ ${label}（${entry.file}）代理设置已恢复`)
      } else {
        failedAny = true
        console.log(`✗ ${label}（${entry.file}）恢复失败：${entry.error}`)
      }
    }
  }
  if (!restoredAny && !failedAny) console.log("没有需要恢复的 Qoder 设置")

  const caPath = join(config.dataDir, "ca.pem")
  if (existsSync(caPath)) {
    const removed = untrustCa(caPath)
    if (removed.ok && removed.removed) console.log(`✓ 已移除本地 CA：${caPath}`)
    else if (removed.ok) console.log(`本地 CA 不在信任列表中，无需移除：${caPath}`)
    else console.log(`移除 CA 失败：${removed.message}`)
  }
  console.log("")
  console.log("Qoder 代理设置已恢复为原来的官方配置；服务已停止（Ctrl+C 若仍开着）。")
  if (failedAny) process.exitCode = 1
}

function cmdStatus(args) {
  const config = loadConfig({ file: args.options.config })
  const backup = readBackup(config.dataDir)
  const caPath = join(config.dataDir, "ca.pem")
  if (backup) {
    console.log("状态：已启用（Qoder 代理指向本地）")
    console.log(`  本地代理：http://${config.host}:${config.port}`)
    console.log(`  备份文件：${join(config.dataDir, "backup.json")}`)
    for (const entry of backup.ideSettings || []) {
      console.log(`  · ${qoderLabel(entry.id)}（${entry.file}）原值：mode=${entry.mode ?? "无"} url=${entry.url ?? "无"}`)
    }
    console.log("  停止并恢复：qoderbyok pause")
  } else {
    console.log("状态：未启用（没有备份记录）")
    console.log("  一键启用：qoderbyok on")
  }
  console.log(`CA 证书：${existsSync(caPath) ? caPath : "未生成"}，已信任：${existsSync(caPath) ? String(isCaTrusted(caPath)) : "否"}`)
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
} else if (command === "on") {
  cmdOn(args)
} else if (command === "pause") {
  cmdPause(args)
} else if (command === "status") {
  cmdStatus(args)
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
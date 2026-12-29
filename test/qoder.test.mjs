import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  applyProxyToSettings,
  disableQoderProxy,
  enableQoderProxy,
  parseJsonc,
  qoderSettingsFiles,
  restoreProxyInSettings,
} from "../proxy/qoder.mjs"

const tmp = mkdtempSync(join(tmpdir(), "qoderbyok-qoder-"))
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }))

const ORIGINAL = `{
    // Qoder CN IDE 的 settings.json（JSONC）
    "app": {
        "configAdvancedAutoUpdate": true,
        "configAdvancedProxyMode": "system",
        "configAdvancedProxyURL": "",
        "workbench.iconTheme": "vscode-icons"
    },
    "workbench.iconTheme": "vscode-icons"
}
`

test("parseJsonc：去掉注释与尾逗号，字符串里的注释保持原样", () => {
  const parsed = parseJsonc(`{ "a": 1, // 注释\n "b": "http://x//y", /* 块注释 */ "c": [1,2,], }`)
  assert.deepEqual(parsed, { a: 1, b: "http://x//y", c: [1, 2] })
})

test("applyProxyToSettings：切换为手动代理并备份原值；restore 原样恢复", () => {
  const applied = applyProxyToSettings(ORIGINAL, "http://127.0.0.1:8787")
  const root = JSON.parse(applied.text)
  assert.equal(root.app.configAdvancedProxyMode, "manual")
  assert.equal(root.app.configAdvancedProxyURL, "http://127.0.0.1:8787")
  assert.equal(root.app.configAdvancedAutoUpdate, true)

  // 注释无法从 JSON.stringify 的结果里保留，比较解析后的结构（ORIGINAL 是 JSONC，用 parseJsonc）
  const restored = restoreProxyInSettings(applied.text, applied.backup)
  assert.deepEqual(JSON.parse(restored), parseJsonc(ORIGINAL))

  // 原本没有 app 节点时，恢复后不应留下空 app
  const noApp = `{ "workbench.iconTheme": "x" }`
  const appliedNoApp = applyProxyToSettings(noApp, "http://127.0.0.1:8787")
  const restoredNoApp = restoreProxyInSettings(appliedNoApp.text, appliedNoApp.backup)
  assert.deepEqual(JSON.parse(restoredNoApp), { "workbench.iconTheme": "x" })
})

test("enableQoderProxy：写入本地代理并保存原始值；重复调用不覆盖最早的原始值", () => {
  const settingsFile = join(tmp, "settings.json")
  writeFileSync(settingsFile, ORIGINAL)
  const dataDir = join(tmp, "data")
  const files = [{ id: "qoder-cn", file: settingsFile }]

  const first = enableQoderProxy({ proxyUrl: "http://127.0.0.1:8787", files, dataDir })
  assert.equal(first.changed.length, 1)
  assert.equal(first.changed[0].ok, true)
  const afterFirst = JSON.parse(readFileSync(settingsFile, "utf8"))
  assert.equal(afterFirst.app.configAdvancedProxyMode, "manual")
  assert.equal(afterFirst.app.configAdvancedProxyURL, "http://127.0.0.1:8787")

  // 第二次启用时把代理地址改了，但备份里保留第一次之前的原值
  const second = enableQoderProxy({ proxyUrl: "http://127.0.0.1:9999", files, dataDir })
  assert.equal(second.changed[0].ok, true)
  const afterSecond = JSON.parse(readFileSync(settingsFile, "utf8"))
  assert.equal(afterSecond.app.configAdvancedProxyURL, "http://127.0.0.1:9999")
  const backup = JSON.parse(readFileSync(join(dataDir, "backup.json"), "utf8"))
  assert.equal(backup.proxyUrl, "http://127.0.0.1:9999")
  assert.equal(backup.ideSettings[0].mode, "system")
  assert.equal(backup.ideSettings[0].url, "")
  assert.equal(backup.ideSettings.length, 1, "同一文件只备份一次")
})

test("disableQoderProxy：按备份恢复并删除备份；没有备份时报 missingBackup", () => {
  const settingsFile = join(tmp, "settings2.json")
  writeFileSync(settingsFile, ORIGINAL)
  const dataDir = join(tmp, "data2")
  enableQoderProxy({ proxyUrl: "http://127.0.0.1:8787", files: [{ id: "qoder-cn", file: settingsFile }], dataDir })

  const result = disableQoderProxy({ dataDir })
  assert.equal(result.missingBackup, false)
  assert.equal(result.restored[0].ok, true)
  assert.deepEqual(JSON.parse(readFileSync(settingsFile, "utf8")), parseJsonc(ORIGINAL))

  const again = disableQoderProxy({ dataDir })
  assert.equal(again.missingBackup, true)
})

test("qoderSettingsFiles：环境变量优先，Windows 指向 QoderCN 与 Qoder 的用户设置", () => {
  const custom = qoderSettingsFiles({ env: { QODERBYOK_QODER_SETTINGS: "C:/tmp/settings.json" } })
  assert.deepEqual(custom, [{ id: "custom", file: "C:/tmp/settings.json" }])

  const win = qoderSettingsFiles({ platform: "win32", env: { APPDATA: "C:/Users/u/AppData/Roaming" } })
  assert.equal(win[0].id, "qoder-cn")
  assert.match(win[0].file, /QoderCN[\\/]User[\\/]settings\.json$/)
  assert.equal(win[1].id, "qoder")
  assert.match(win[1].file, /[\\/]Qoder[\\/]User[\\/]settings\.json$/)
})
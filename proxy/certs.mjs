import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import forge from "node-forge"

const CA_DAYS = 3650
const LEAF_DAYS = 365

function randomSerial() {
  return "10" + forge.util.bytesToHex(forge.random.getBytesSync(15))
}

function createCa() {
  const keys = forge.pki.rsa.generateKeyPair(2048)
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey
  cert.serialNumber = randomSerial()
  cert.validity.notBefore = new Date(Date.now() - 24 * 3600 * 1000)
  cert.validity.notAfter = new Date(Date.now() + CA_DAYS * 24 * 3600 * 1000)
  const attrs = [
    { name: "commonName", value: "QoderByok Local CA" },
    { name: "organizationName", value: "QoderByok" },
  ]
  cert.setSubject(attrs)
  cert.setIssuer(attrs)
  cert.setExtensions([
    { name: "basicConstraints", cA: true, critical: true },
    { name: "keyUsage", keyCertSign: true, cRLSign: true, critical: true },
    { name: "subjectKeyIdentifier" },
  ])
  cert.sign(keys.privateKey, forge.md.sha256.create())
  return {
    certPem: forge.pki.certificateToPem(cert),
    keyPem: forge.pki.privateKeyToPem(keys.privateKey),
  }
}

function createLeaf(caCertPem, caKeyPem, hosts) {
  const caCert = forge.pki.certificateFromPem(caCertPem)
  const caKey = forge.pki.privateKeyFromPem(caKeyPem)
  const keys = forge.pki.rsa.generateKeyPair(2048)
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey
  cert.serialNumber = randomSerial()
  cert.validity.notBefore = new Date(Date.now() - 24 * 3600 * 1000)
  cert.validity.notAfter = new Date(Date.now() + LEAF_DAYS * 24 * 3600 * 1000)
  cert.setSubject([
    { name: "commonName", value: "QoderByok Proxy" },
    { name: "organizationName", value: "QoderByok" },
  ])
  cert.setIssuer(caCert.subject.attributes)
  cert.setExtensions([
    { name: "basicConstraints", cA: false },
    { name: "keyUsage", digitalSignature: true, keyEncipherment: true, critical: true },
    { name: "extKeyUsage", serverAuth: true },
    { name: "subjectAltName", altNames: hosts.map((host) => ({ type: 2, value: host })) },
  ])
  cert.sign(caKey, forge.md.sha256.create())
  return {
    certPem: forge.pki.certificateToPem(cert),
    keyPem: forge.pki.privateKeyToPem(keys.privateKey),
  }
}

export function hostsFingerprint(hosts) {
  return createHash("sha256").update([...hosts].map((h) => h.toLowerCase()).sort().join(",")).digest("hex").slice(0, 16)
}

// 生成本地 CA 与覆盖 mitm.hosts 的服务器证书，缓存在 dataDir 下；域名列表变化时只重签服务器证书
export function ensureCertificates(dataDir, hosts) {
  mkdirSync(dataDir, { recursive: true })
  const files = {
    ca: join(dataDir, "ca.pem"),
    caKey: join(dataDir, "ca-key.pem"),
    cert: join(dataDir, "server.pem"),
    key: join(dataDir, "server-key.pem"),
    meta: join(dataDir, "meta.json"),
  }
  const fp = hostsFingerprint(hosts)
  let meta = null
  if (existsSync(files.meta)) {
    try {
      meta = JSON.parse(readFileSync(files.meta, "utf8"))
    } catch {
      meta = null
    }
  }

  let caPem
  let caKeyPem
  if (existsSync(files.ca) && existsSync(files.caKey)) {
    caPem = readFileSync(files.ca, "utf8")
    caKeyPem = readFileSync(files.caKey, "utf8")
  } else {
    const ca = createCa()
    caPem = ca.certPem
    caKeyPem = ca.keyPem
    writeFileSync(files.ca, caPem)
    writeFileSync(files.caKey, caKeyPem)
    meta = null
  }

  if (!existsSync(files.cert) || !existsSync(files.key) || meta?.hostsFingerprint !== fp) {
    const leaf = createLeaf(caPem, caKeyPem, hosts)
    writeFileSync(files.cert, leaf.certPem)
    writeFileSync(files.key, leaf.keyPem)
    writeFileSync(files.meta, JSON.stringify({ hostsFingerprint: fp, hosts, updatedAt: new Date().toISOString() }, null, 2))
  }

  return {
    caPath: files.ca,
    caPem,
    certPem: readFileSync(files.cert, "utf8"),
    keyPem: readFileSync(files.key, "utf8"),
    hosts,
  }
}

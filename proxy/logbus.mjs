// 内存日志环形缓冲：终端照常打印，同时供控制台页面按序号增量拉取
export function createLogBus(limit = 500) {
  const entries = []
  let seq = 0

  return {
    push(message, level = "info") {
      seq += 1
      entries.push({ seq, time: new Date().toISOString(), level, message: String(message) })
      if (entries.length > limit) entries.splice(0, entries.length - limit)
      return seq
    },
    list(since = 0) {
      const from = Number(since) || 0
      return { entries: entries.filter((e) => e.seq > from), lastSeq: seq }
    },
    clear() {
      entries.length = 0
    },
  }
}

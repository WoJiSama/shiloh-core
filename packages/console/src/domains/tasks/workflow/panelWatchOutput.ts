import { ref } from 'vue'

type Frame = { epoch?: number | string; seq: number; text: string }
type TerminalLine = { key: string; text?: string; gap?: number }
const frameLimit = 4096
const lineLimit = 160
const textLimit = 32 * 1024

export function createWorkflowWatchOutput() {
  const lines = ref<TerminalLine[]>([])
  let epoch: number | string | undefined
  let last = -1
  let generation = 0
  const previousEpochs = new Set<string>()
  let chars = 0
  function push(line: TerminalLine) {
    lines.value.push(line)
    chars += line.text?.length ?? 0
    while (lines.value.length > lineLimit || chars > textLimit) {
      chars -= lines.value.shift()?.text?.length ?? 0
    }
  }
  function reconnect() { generation += 1; epoch = undefined; last = -1 }
  function reset() {
    epoch = undefined
    previousEpochs.clear()
    last = -1
    generation = 0
    chars = 0
    lines.value = []
  }
  function receive(data: string) {
    if (data.length > frameLimit * 6) return
    let event: Frame
    try { event = JSON.parse(data) } catch { return }
    if (!event || typeof event.text !== 'string' || !Number.isSafeInteger(event.seq) || event.seq < 0 ||
        (event.epoch !== undefined && (typeof event.epoch === 'string' ? !/^[\w.-]{1,128}$/u.test(event.epoch) : !Number.isSafeInteger(event.epoch) || event.epoch < 0))) return
    const nextEpoch = event.epoch ?? generation
    if ((typeof nextEpoch === 'number' && typeof epoch === 'number' && nextEpoch < epoch) ||
        (nextEpoch === epoch && event.seq <= last)) return
    if (nextEpoch !== epoch) {
      if (typeof nextEpoch === 'string' && previousEpochs.has(nextEpoch)) return
      if (typeof epoch === 'string') {
        if (previousEpochs.size === 32) previousEpochs.delete(previousEpochs.values().next().value!)
        previousEpochs.add(epoch)
      }
      epoch = nextEpoch
      last = -1
    }
    if (last >= 0 && event.seq > last + 1) push({ key: String(epoch) + ':gap:' + event.seq, gap: event.seq - last - 1 })
    last = event.seq
    const text = event.text.replace(/[\x00-\x08\x0b-\x1f\x7f]/gu, '').slice(0, frameLimit)
    if (text) push({ key: String(epoch) + ':' + last, text })
  }
  return { lines, receive, reset, reconnect }
}

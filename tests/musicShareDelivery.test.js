import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { test } from "node:test"
import { createMessageRecordPlugin } from "../dist/backend/modules/host/infrastructure/MessageRecordPlugin.js"
import { sendCompleteLocalFile } from "./helpers/runtime/deliveryGateway.js"

const MessageRecordPlugin = createMessageRecordPlugin(class {}, {
  sendCompleteLocalFile,
  getBot: () => ({ uin: 3094088525, nickname: "fixture bot" }),
  logger: { info() {}, warn() {}, error() {} },
  segment: { record: file => ({ type: "record", data: { file } }) },
})

test("complete music files use OneBot group-file upload with intact downloadable bytes", async () => {
  const filePath = path.join(os.tmpdir(), `music-upload-${Date.now()}.mp3`)
  await fs.writeFile(filePath, Buffer.from("complete-mp3"))
  const calls = []
  try {
    const result = await sendCompleteLocalFile({
      group_id: 9527,
      bot: {
        async sendApi(action, payload) {
          calls.push({ action, payload })
          return { status: "ok", retcode: 0, data: { file_id: "music-file" } }
        }
      }
    }, filePath, { fileName: "测试音乐.mp3", maxBytes: 1024 })

    assert.equal(result.channel, "upload_group_file")
    assert.equal(calls.length, 1)
    assert.equal(calls[0].action, "upload_group_file")
    assert.equal(calls[0].payload.group_id, 9527)
    assert.equal(calls[0].payload.name, "测试音乐.mp3")
    assert.match(calls[0].payload.file, /^base64:\/\//)
    assert.equal(
      Buffer.from(calls[0].payload.file.slice("base64://".length), "base64").toString(),
      "complete-mp3"
    )
  } finally {
    await fs.unlink(filePath).catch(() => {})
  }
})

test("complete music file delivery falls back to the adapter file API", async () => {
  const filePath = path.join(os.tmpdir(), `music-upload-fallback-${Date.now()}.mp3`)
  await fs.writeFile(filePath, Buffer.from("fallback-mp3"))
  const sent = []
  try {
    const result = await sendCompleteLocalFile({
      group_id: 9527,
      bot: { sendApi: async () => ({ status: "failed", wording: "group API unavailable" }) },
      group: {
        async sendFile(file, name) {
          sent.push({ file, name })
          return { retcode: 0 }
        }
      }
    }, filePath, { fileName: "后备音乐.mp3" })

    assert.equal(result.channel, "sendFile")
    assert.deepEqual(sent, [{ file: pathToFileURL(filePath).href, name: "后备音乐.mp3" }])
  } finally {
    await fs.unlink(filePath).catch(() => {})
  }
})

test("music delivery never treats a rejected file upload as success", async () => {
  const filePath = path.join(os.tmpdir(), `music-upload-failed-${Date.now()}.mp3`)
  await fs.writeFile(filePath, Buffer.from("failed-mp3"))
  try {
    await assert.rejects(
      sendCompleteLocalFile({
        group_id: 9527,
        bot: { sendApi: async () => ({ retcode: 1200, wording: "upload rejected" }) },
        group: { sendFile: async () => ({ status: "failed", wording: "fallback rejected" }) }
      }, filePath, { fileName: "失败音乐.mp3" }),
      /upload rejected.*fallback rejected/
    )
  } finally {
    await fs.unlink(filePath).catch(() => {})
  }
})

test("music share sends a real file before its merged metadata and playable record", async () => {
  const originalFetch = globalThis.fetch
  const order = []
  const replies = []
  const forwardNodes = []
  let uploadedFilePath = ""
  try {
    globalThis.fetch = async () => new Response(Buffer.from("generated-music"), {
      status: 200,
      headers: { "content-type": "audio/mpeg", "content-length": "15" }
    })
    const e = {
      group_id: 9527,
      user_id: 10001,
      self_id: 3094088525,
      bot: {
        async sendApi(action, payload) {
          order.push(action)
          assert.equal(action, "upload_group_file")
          assert.equal(Buffer.from(payload.file.slice("base64://".length), "base64").toString(), "generated-music")
          return { status: "ok", retcode: 0 }
        }
      },
      group: {
        async makeForwardMsg(nodes) {
          order.push("makeForwardMsg")
          forwardNodes.push(...nodes)
          return { type: "forward", data: { id: "music-forward" } }
        }
      },
      async reply(message) {
        order.push(message?.type === "record" ? "record" : "reply")
        if (message?.type === "record") uploadedFilePath = message.data.file
        replies.push(message)
        return { retcode: 0 }
      }
    }

    const instance = Object.create(MessageRecordPlugin.prototype)
    await instance.sendMusicShare(e, {
      title: "测试歌曲",
      artist: "测试歌手",
      sourceUrl: "https://music.163.com/song/media/outer/url?id=1"
    })

    assert.equal(order[0], "upload_group_file")
    assert.equal(order[1], "makeForwardMsg")
    assert.ok(replies.some(item => item?.type === "forward"))
    assert.ok(replies.some(item => item?.type === "record"))
    assert.equal(forwardNodes.length, 1)
    assert.match(forwardNodes[0].message, /可下载文件：测试歌曲-测试歌手-.+\.mp3/)
    assert.equal(JSON.stringify(forwardNodes).includes('"type":"file"'), false)
  } finally {
    globalThis.fetch = originalFetch
    if (uploadedFilePath) await fs.unlink(uploadedFilePath).catch(() => {})
  }
})

test("automatic music relay stays silent when the source has no audio", async () => {
  const originalFetch = globalThis.fetch
  const replies = []
  try {
    globalThis.fetch = async () => new Response("not audio", {
      status: 200,
      headers: { "content-type": "text/html" }
    })
    const e = {
      group_id: 9527,
      user_id: 10001,
      self_id: 3094088525,
      async reply(message) { replies.push(message) }
    }

    const instance = Object.create(MessageRecordPlugin.prototype)
    await instance.sendMusicShare(e, {
      title: "不可播放歌曲",
      artist: "测试歌手",
      sourceUrl: "https://music.163.com/song/media/outer/url?id=1"
    }, { notifyFailure: false })

    assert.deepEqual(replies, [])
  } finally {
    globalThis.fetch = originalFetch
  }
})


test('missing upload receipt is uncertain and cannot trigger duplicate fallback upload', async () => {
 const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'uncertain-file-'))
 const file = path.join(dir, 'file.bin')
 await fs.writeFile(file, 'content')
 let fallbacks = 0
 try {
  await assert.rejects(sendCompleteLocalFile({ group_id: 1, bot: { sendApi: async () => null }, group: { sendFile: async () => { fallbacks++; return { retcode: 0 } } } }, file), error => error.uncertain === true && error.retryable === false)
  assert.equal(fallbacks, 0)
 } finally { await fs.rm(dir, { recursive: true, force: true }) }
})

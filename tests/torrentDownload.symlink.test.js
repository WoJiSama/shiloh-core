import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { parseTorrentMetadata, verifyDownloadedFiles } from "../dist/backend/modules/media/infrastructure/torrentDownload.js"

test("refuses symbolic links in a completed payload", async () => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "torrent-tool-link-"))
  const outside = path.join(root, "outside.bin")
  const link = path.join(root, "safe.bin")
  try {
    await fs.promises.writeFile(outside, "test")
    await fs.promises.symlink(outside, link)
    await assert.rejects(
      verifyDownloadedFiles(root, parseTorrentMetadata(Buffer.from("d4:infod4:name8:safe.bin6:lengthi4eee"))),
      /符号链接/
    )
  } finally {
    await fs.promises.rm(root, { recursive: true, force: true })
  }
})

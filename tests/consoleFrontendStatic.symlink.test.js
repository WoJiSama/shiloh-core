import assert from "node:assert/strict"
import { test } from "node:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { serveFrontend } from "../console/lib/frontendStatic.js"

test("frontend static server rejects symlink escape", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "console-static-link-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dist = path.join(root, "dist")
  fs.mkdirSync(path.join(dist, "assets"), { recursive: true })
  const secret = path.join(root, "secret.txt")
  fs.writeFileSync(secret, "fixture-secret")
  fs.symlinkSync(secret, path.join(dist, "assets", "escape.txt"), "file")
  const result = {
    writeHead(status) { this.status = status },
    end(body) { this.body = body }
  }
  serveFrontend({ method: "GET" }, result, "/assets/escape.txt", dist)
  assert.equal(result.status, 404)
  assert.equal(String(result.body).includes("fixture-secret"), false)
})

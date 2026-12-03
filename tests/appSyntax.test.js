import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import path from "node:path"
import { filesUnder, root } from "../scripts/lib/build-support.mjs"

test("Node.js validates the runtime and tooling entries", async () => {
  const directories = ["scripts", "utils", "console/lib"]
  const files = (await Promise.all(directories.map(dir => filesUnder(path.join(root, dir)))))
    .flat().filter(file => /\.[cm]?js$/.test(file))
  files.push(path.join(root, "console/server.js"))
  assert.ok(files.includes(path.join(root, "scripts", "start-agent.mjs")))
  assert.ok(files.includes(path.join(root, "utils", "backendArtifactGuard.js")))
  const broken = []
  for (const file of files) {
    try { execFileSync(process.execPath, ["--check", file], { stdio: "pipe" }) }
    catch (error) { broken.push(`${path.relative(root, file)}: ${String(error.stderr).split("\n")[1] || error.message}`.trim()) }
  }
  assert.deepEqual(broken, [], `语法错误:\n${broken.join("\n")}`)
})

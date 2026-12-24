#!/usr/bin/env node
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ensureBackendArtifacts } from "../utils/backendArtifactGuard.js"
await ensureBackendArtifacts()
const { createConsoleServer } = await import("../dist/backend/modules/platform/infrastructure/console/consoleServer.js")
const { buildTurnTraceReport } = await import("../dist/backend/scripts/turnTraceReport.js")
const { createConfigRepository } = await import("../dist/backend/modules/config/infrastructure/configRepository.js")
const { createTokenLedger } = await import("../dist/backend/modules/models/infrastructure/tokenLedger.js")

const pluginRoot = process.env.CONSOLE_PLUGIN_ROOT || fileURLToPath(new URL("..", import.meta.url))
const defaults = createConfigRepository({ file: path.join(pluginRoot, "config_default/message.yaml") })
const userConfig = createConfigRepository({ file: path.join(pluginRoot, "config/message.yaml") })
function readPluginSettings() {
  try { return { ...defaults.read().settings, ...userConfig.read().settings } }
  catch { return {} }
}

const tokens = createTokenLedger({
  dataDir: path.join(pluginRoot, "data"),
  priceOverrides: readPluginSettings().pricing?.models,
})

const app = createConsoleServer({ pluginRoot, buildTurnTraceReport, tokens })
app.listen()

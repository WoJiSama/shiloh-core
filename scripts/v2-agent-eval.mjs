#!/usr/bin/env node
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const args = process.argv.slice(2)
const help = `Shiloh v2 offline agent evaluation
Usage: node scripts/v2-agent-eval.mjs [options]
  --help, -h      Print help without loading configuration or models
  --json          Print the JSON report to stdout
  --output FILE   Write the JSON report to FILE

Build backend first: npm run backend:build`

async function main() {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(help)
    return
  }

  let json = false
  let outputFile
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]
    if (flag === '--json' && !json) {
      json = true
    } else if (flag === '--output' && outputFile === undefined && args[index + 1] && !args[index + 1].startsWith('-')) {
      outputFile = path.resolve(args[++index])
    } else {
      throw new Error(`Unsupported, duplicate, or incomplete argument: ${flag}\n${help}`)
    }
  }

  const { ensureBackendArtifacts } = await import('../utils/backendArtifactGuard.js')
  await ensureBackendArtifacts()
  const modulePath = path.join(root, 'dist/backend/modules/kernel/infrastructure/v2AgentEvaluation.js')
  const { runV2AgentEvaluation } = await import(pathToFileURL(modulePath).href)
  const report = await runV2AgentEvaluation()
  const serialized = `${JSON.stringify(report, null, 2)}\n`
  if (outputFile) {
    await fs.mkdir(path.dirname(outputFile), { recursive: true })
    await fs.writeFile(outputFile, serialized)
  }

  if (json) {
    process.stdout.write(serialized)
  } else {
    const width = Math.max(...report.scenarios.map(({ id }) => id.length), 'Scenario'.length)
    console.log(`${'Scenario'.padEnd(width)}  Result  Duration`)
    for (const { id, passed, durationMs, error } of report.scenarios) {
      console.log(`${id.padEnd(width)}  ${passed ? 'PASS' : 'FAIL'}    ${durationMs} ms`)
      if (error) console.log(error.replace(/^/gm, '  '))
    }
    console.log(`\nOverall ${report.passed}/${report.total} passed (${Math.round(report.score * 100)}%) in ${report.durationMs} ms`)
    if (outputFile) console.log(`Report written to ${outputFile}`)
  }
  if (report.passed !== report.total) process.exitCode = 1
}

main().catch(error => {
  console.error(`Evaluation failed: ${error instanceof Error ? error.message : 'unknown error'}`)
  process.exitCode = 1
})

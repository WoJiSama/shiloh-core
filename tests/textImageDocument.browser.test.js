import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { after, test } from 'node:test'
import puppeteer from 'puppeteer'
import sharp from 'sharp'
import { TextImageTool } from '../dist/backend/modules/rendering/infrastructure/TextImageTool.js'
import { knowledgeMarkdown } from './fixtures/textImageDocumentInputs.js'

let launched
const tool = new TextImageTool({
  getSharedBrowser() {
    return launched ??= puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    })
  },
  scheduleSharedBrowserClose() {},
  guardText: text => text,
  image: file => ({ type: 'image', file }),
})

after(async () => {
  const browser = await launched?.catch(() => undefined)
  await browser?.close()
})

async function screenshotMetadata(options) {
  const imagePath = await tool.renderDocumentImage(options)
  try {
    return await sharp(imagePath).metadata()
  } finally {
    await fs.rm(imagePath, { force: true })
  }
}

test('document template renders a readable html screenshot', async () => {
  const metadata = await screenshotMetadata({
    text: [
      '# 处理建议',
      '',
      '这个报错主要是 Java 版本和 Maven 插件版本不匹配。',
      '',
      '- 先确认本机 JDK 版本',
      '- 再刷新 Maven 依赖',
      '',
      '```js',
      'const version = process.version',
      'console.log(version)',
      '```'
    ].join('\n')
  })
  assert.ok(metadata.width >= 900, `document width too small: ${metadata.width}`)
  assert.ok(metadata.height >= 500, `document height too small: ${metadata.height}`)
  assert.equal(metadata.format, 'png')
})

test('knowledge template renders a readable html screenshot', async () => {
  const metadata = await screenshotMetadata({ text: knowledgeMarkdown, template: 'knowledge' })
  assert.ok(metadata.width >= 900, `knowledge width too small: ${metadata.width}`)
  assert.ok(metadata.height >= 600, `knowledge height too small: ${metadata.height}`)
  assert.equal(metadata.format, 'png')
})

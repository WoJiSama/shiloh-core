import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import {
  markdownToDocumentHtml,
  markdownToKnowledgeHtml,
  shouldUseDocumentTemplateForTextImage,
} from '../dist/backend/modules/rendering/infrastructure/textImageTemplates.js'
import { knowledgeMarkdown } from './fixtures/textImageDocumentInputs.js'

test('code and markdown default to document card rendering', () => {
  assert.equal(shouldUseDocumentTemplateForTextImage('```js\nconst a = 1\nconsole.log(a)\n```'), true)
  assert.equal(shouldUseDocumentTemplateForTextImage('## 标题\n\n- 第一项\n- 第二项\n- 第三项'), true)
  assert.equal(shouldUseDocumentTemplateForTextImage('好呀，我在。'), false)
})

test('an unfenced Java section in mixed prose renders as a code block', () => {
  const text = [
    '一般建议：一个业务 code 对应一个稳定语义，默认对应一个固定 msg。',
    '- code：只放前端需要特殊处理的业务异常',
    '- msg：默认提示，例如“用户不存在”',
    '- 动态信息：通过参数补充，例如“订单 xxx 不存在”',
    '',
    'java',
    '@Getter',
    '@AllArgsConstructor',
    'public enum BizCode {',
    '  SUCCESS(0, "成功"),',
    '  USER_NOT_FOUND(40001, "用户不存在"),',
    '  DEFAULT_ERROR(50000, "系统异常");',
    '  private final int code;',
    '  private final String msg;',
    '}'
  ].join('\n')

  assert.equal(shouldUseDocumentTemplateForTextImage(text), true)
  for (const html of [markdownToDocumentHtml(text), markdownToKnowledgeHtml(text)]) {
    assert.match(html, /code-block/)
    assert.match(html, /code-label">java<\/div>/)
    assert.match(html, /BizCode/)
    assert.doesNotMatch(html, /<p>java<\/p>/)
    const codeBlock = html.match(/<pre class="code-block">([\s\S]*?)<\/pre>/)?.[1] || ''
    assert.match(codeBlock, /DEFAULT_ERROR/)
    assert.match(codeBlock, /private/)
  }
})

test('document markdown keeps blank lines as distinct prose paragraphs', () => {
  const html = markdownToDocumentHtml('第一段。\n\n第二段。\n\n第三段。')
  assert.match(html, /<p>第一段。<\/p>/)
  assert.match(html, /<p>第二段。<\/p>/)
  assert.match(html, /<p>第三段。<\/p>/)
})

test('knowledge template turns structured markdown into distinct knowledge sections', () => {
  const html = markdownToKnowledgeHtml(knowledgeMarkdown)
  assert.match(html, /knowledge-header/)
  assert.match(html, /knowledge-facts/)
  assert.match(html, /knowledge-steps/)
  assert.match(html, /knowledge-note/)
  assert.match(html, /code-block/)
})

test('knowledge template selection emits timing and cleans the rendered file', async () => {
  const {TextImageTool}=await import('../dist/backend/modules/rendering/infrastructure/TextImageTool.js')
  const os=await import('node:os'),path=await import('node:path')
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'text-image-template-'))
  const imagePath=path.join(directory,'card.png'),logs=[],replies=[],renders=[]
  const tool=new TextImageTool({guardText:text=>text,image:file=>({type:'image',file}),getSharedBrowser:async()=>{throw new Error('unexpected browser')},scheduleSharedBrowserClose(){},logger:{info:message=>logs.push(message)}})
  tool.renderDocumentImage=async options=>{renders.push(options);await fs.writeFile(imagePath,'png');return imagePath}
  try {
    await tool.func({text:'知识内容',template:'knowledge'},{reply:async value=>replies.push(value)})
    assert.equal(renders[0].template,'knowledge');assert.equal(replies[0].file,imagePath)
    assert.match(logs[0],/timing template=knowledge render=/)
    await assert.rejects(fs.stat(imagePath),{code:'ENOENT'})
  }finally{await fs.rm(directory,{recursive:true,force:true})}
})

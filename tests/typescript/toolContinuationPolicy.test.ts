import test from "node:test"
import assert from "node:assert/strict"
import { decideToolContinuation } from "../../apps/server/modules/tools/domain/toolContinuationPolicy.js"

test("returns exact Excel results directly", () => {
  assert.equal(decideToolContinuation([{ toolName: "excelWorkbookTool", result: undefined }]), "direct_result")
  assert.equal(decideToolContinuation([{ toolName: "excelWorkbookTool", result: "B40 = 42" }]), "direct_result")
})

test("returns exact group-knowledge deletion results directly", () => {
  assert.equal(decideToolContinuation([{ toolName: "forgetGroupKnowledgeTool", result: undefined }]), "direct_result")
  assert.equal(decideToolContinuation([{ toolName: "forgetGroupKnowledgeTool", result: "已删除 1 条群知识" }]), "direct_result")
})

test("routes synthetic tool calls to chat-only summary instead of a thinking tool continuation", () => {
  assert.equal(
    decideToolContinuation([{ toolName: "googleImageAnalysisTool", result: undefined }], { syntheticToolCall: true }),
    "chat_only"
  )
})

test("keeps provider-native tool calls in the normal tool loop", () => {
  assert.equal(decideToolContinuation([{ toolName: "searchInformationTool", result: undefined }]), "tool_loop")
})

test("structured failure cannot take the direct-success path", () => {
  assert.equal(decideToolContinuation([{toolName:'memberInfoTool',result:JSON.stringify({success:false,message:'暂不可用'})}]),'tool_loop')
  assert.equal(decideToolContinuation([{toolName:'memberInfoTool',result:JSON.stringify({success:true,data:{nickname:'失败乃成功之母'}})}]),'direct_result')
})

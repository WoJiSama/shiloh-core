export function event(overrides = {}) {
  return {
    group_id: 123,
    user_id: 456,
    message_id: 789,
    msg: "你好，帮我看看这个",
    raw_message: "你好，帮我看看这个",
    message: [{ type: "text", data: { text: "你好，帮我看看这个" } }],
    sender: { user_id: 456, card: "测试", nickname: "测试", role: "member" },
    time: 1700000000,
    ...overrides
  }
}

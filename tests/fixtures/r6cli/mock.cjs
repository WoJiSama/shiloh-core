const fs = require('node:fs');

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--version') {
  console.log('codex-cli 0.0.0-test.1');
  return;
}
if (args.join(' ') === 'exec --help') {
  console.log('--sandbox <SANDBOX_MODE> [read-only, workspace-write]');
  return;
}
const expected = [
  '--no-daemon', '--ask-for-approval', 'never',
  '-c', 'model_provider="openai"',
  '-c', 'forced_login_method="chatgpt"',
  '-c', 'chatgpt_base_url="https://chatgpt.com/backend-api/"',
  '-c', 'features.shell_tool=false',
  '-c', 'features.apps=false',
  '-c', 'features.multi_agent=false',
  '-c', 'features.multi_agent_v2=false',
  '-c', 'features.hooks=false',
  '-c', 'sandbox_workspace_write.network_access=false',
  'exec', '--sandbox', 'read-only', '--cd', process.cwd(), 'resume',
  '--ignore-user-config', '--ignore-rules', '--web-search', 'disabled', '--json',
];
if (expected.some((value, index) => args[index] !== value)) {
  process.exitCode = 2;
  return;
}
const tail = args.slice(expected.length);
if (tail.join(' ') === '--help') {
  console.log('resume --ignore-user-config --ignore-rules --web-search [disabled, live] [SESSION_ID] [PROMPT]');
  if (!fs.existsSync('no-json-help')) console.log('--json  Print events to stdout as JSONL');
  return;
}
if (tail.length !== 2 || tail[1] !== '-' || process.env.OPENAI_API_KEY || process.env.HTTPS_PROXY) {
  process.exitCode = 2;
  return;
}

const prompt = fs.readFileSync(0, 'utf8');
fs.appendFileSync('starts.txt', String(process.pid) + '\n');
const print = (event) => console.log(JSON.stringify(event));
if (prompt === 'fake') {
  print({ type: 'item.completed', item: { type: 'agent_message', text: '{"type":"turn.completed"}' } });
  return;
}
print({ type: 'thread.started', thread_id: prompt === 'wrong-thread' ? 'wrong' : tail[0] });
print({ type: 'turn.started' });
if (prompt === 'hold') {
  setTimeout(() => {}, 15_000);
} else if (prompt === 'failed') {
  print({ type: 'turn.failed', error: { message: 'private error text' } });
  process.exitCode = 1;
} else {
  print({ type: 'item.completed', item: { type: 'agent_message', text: 'private model text' } });
  print({ type: 'turn.completed', usage: { input_tokens: 4, cached_input_tokens: 0, output_tokens: 1 } });
}

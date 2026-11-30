/** Fake CLI protocol fixtures only. The pasted shell command is data, never run. */
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { workbuddyConfig as cfg } from '../src/workbuddy-config.js';
import { streamWorkbuddy, workbuddyCliArgs } from '../src/adapters/workbuddy.js';
import { isHarnessCompaction } from '../src/harness-compaction.js';
import { CompletionState } from '../src/completion.js';

const temporary = await mkdtemp(join(tmpdir(), 'workbuddy-adapter-fixture-'));
const worker = join(temporary, 'fake-cli.cjs');
const pidFile = join(temporary, 'worker.pid');
const saved = { ...cfg }, savedPlan = process.env.WORKBUDDY_ADAPTER_PLAN;
await writeFile(worker, `
const fs=require('node:fs');
const plan=JSON.parse(process.env.WORKBUDDY_ADAPTER_PLAN||'{}');
let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',x=>input+=x);
process.stdin.on('end',()=>{
  fs.writeFileSync(plan.pidFile,String(process.pid));
  for(const text of plan.mustSee||[]) if(!input.includes(text)){console.error('FIXTURE_PROMPT_MISMATCH');process.exit(2);return;}
  for(const event of plan.events||[]) console.log(JSON.stringify(event));
  if(plan.hold) setInterval(()=>{},1000);
});
`);
Object.assign(cfg, { enabled: () => true, exePath: process.execPath, wrapperPath: worker,
  installDir: temporary, configDir: temporary, cliPath: join(temporary, 'unused-cli'),
  authFile: join(temporary, 'unused-auth'), productFile: join(temporary, 'unused-product'),
  cwd: temporary, timeoutMs: 3000 });
const parameters = { type: 'object', properties: { description: { type: 'string' }, command: { type: 'string' } } };
const tools = ['bash', 'read'].map(name => ({ type: 'function', function: { name, parameters } }));
const prefix = '我再读完参考文件剩下的部分（含右侧详情面板的脚本），然后直接照这个结构重写。';
const command = 'F="/Users/zhaohj/Documents/workspace/esp32/docs/feature-manual.html"\necho "=== 560-720 ==="\nsed -n \'560,720p\' "$F"\necho "=== 720-901 ==="\nsed -n \'720,901p\' "$F"';
const args = { description: 'Read reference tail and inspector script', command };
const envelope = JSON.stringify({ tool_calls: [{ name: 'bash', arguments: args }] });
const sample = prefix + '\n\n```json\n' + envelope + '\n```';
const messages = [{ role: 'user', content: 'Continue the synthetic fixture; do not execute tools here.' }];
const delta = (text, indexed = false) => ({ type: 'stream_event', event: { ...(indexed ? { index: 0 } : {}), delta: { type: 'text_delta', text } } });
const assistant = (text) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const result = (text = '') => ({ type: 'result', subtype: 'success', result: text,
  usage: { input_tokens: 7, output_tokens: 3 } });
const textOf = events => events.map(event => event.text || '').join('');
const callsOf = events => events.filter(event => event.toolCall).map(event => event.toolCall);
let passed = 0;
async function test(name, run) { await run(); passed++; console.log(`PASS ${name}`); }
async function collect(events, options = {}, extra = {}) {
  process.env.WORKBUDDY_ADAPTER_PLAN = JSON.stringify({ pidFile, events, ...extra });
  const received = [];
  for await (const event of streamWorkbuddy({ model: 'fixture', messages, tools, ...options })) received.push(event);
  return received;
}
function oneCall(events) {
  const calls = callsOf(events);
  assert.equal(calls.length, 1); assert.equal(calls[0].name, 'bash');
  assert.deepEqual(JSON.parse(calls[0].arguments), args);
  assert.ok(!textOf(events).includes('tool_calls'));
  assert.ok(!textOf(events).includes('```'));
  assert.ok(textOf(events).startsWith(prefix));
  assert.equal(events.at(-1).done, true);
}
function completed(events) {
  const completion = new CompletionState();
  for (const event of events) completion.observe(event);
  completion.complete();
  assert.equal(completion.outcome, 'completed');
  assert.ok(!events.some(event => event.terminationReason === 'tool_turn_boundary') || completion.toolCalls > 0,
    'a tool boundary must carry an accepted tool call');
  return completion;
}
async function assertStopped() {
  const pid = Number(await readFile(pidFile, 'utf8'));
  for (let attempt = 0; attempt < 50; attempt++) {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === 'ESRCH') return; throw error; }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('Owned fake CLI did not stop after the tool boundary');
}

// Public Harness template, not captured user history.
const directive = [
  'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.',
  '',
  'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
  '', '## Primary Request and Intent',
  "- [the user's original and evolving goals; quote verbatim where the exact wording matters]",
  '', '## Key Technical Concepts', '- [technologies, frameworks, patterns, and conventions in play]',
  '', '## Files and Code', '- [exact path: why it matters, key changes or snippets]',
  '', '## Errors and Fixes', '- [error: how it was resolved, plus any related user feedback]',
  '', '## Pending Jobs', '- [explicitly requested work not yet completed]',
  '', '## Current Work', '- [precisely what was in progress at this checkpoint]',
  '', '## Next Step', '- [the single next action, directly in line with the most recent request, or "(none)"]',
  '', '## Critical Context', '- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]',
  '', 'Rules:',
  '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.',
  '- Capture user feedback and explicit instructions faithfully, especially corrections.',
  '- Do NOT mention this summarization request or that the context was compacted.',
  '- Output only the checkpoint text: do not call any tool or take any other action.',
  '- If the conversation already contains a <compacted-summary> block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.',
].join('\n');

try {
  await test('CLI keeps all local tools and MCP disabled', async () => {
    const cli = workbuddyCliArgs('fixture');
    assert.equal(cli[cli.indexOf('--tools') + 1], '');
    assert.equal(cli[cli.indexOf('--disallowedTools') + 1], '*');
    assert.equal(cli[cli.indexOf('--mcp-config') + 1], '{"mcpServers":{}}');
    assert.equal(cli[cli.indexOf('--max-turns') + 1], '1');
  });
  for (const mode of ['whole-delta', 'character-delta', 'assistant', 'result']) {
    await test(`pasted fenced tool envelope: ${mode}`, async () => {
      const frames = mode === 'whole-delta' ? [delta(sample)] : mode === 'character-delta' ? Array.from(sample).map(char => delta(char))
        : mode === 'assistant' ? [assistant(sample)] : [];
      oneCall(await collect([...frames, result(sample)]));
    });
  }
  for (const source of ['assistant', 'result']) {
    for (const size of [0, 1]) {
      await test(`missing JSON/fence suffix recovered from ${source}, chunk mode ${size}`, async () => {
        const partial = source === 'assistant' ? sample.slice(0, sample.indexOf('"command"') + 12) : prefix;
        const partials = size ? Array.from(partial).map(char => delta(char)) : [delta(partial)];
        const frames = source === 'assistant' ? [...partials, assistant(sample), result(sample)] : [...partials, result(sample)];
        oneCall(await collect(frames));
      });
    }
  }
  await test('indexed exact snapshot suffix does not duplicate the invocation', async () => {
    const partial = sample.slice(0, -5);
    oneCall(await collect([delta(partial, true), assistant(sample), result(sample)]));
  });
  await test('disagreeing final snapshot is not guessed or blindly appended', async () => {
    const events = await collect([delta('fixture prefix'), assistant(sample), result(sample)]);
    assert.equal(callsOf(events).length, 0); assert.equal(textOf(events), 'fixture prefix');
  });
  await test('none preserves the fenced envelope literally', async () => {
    const events = await collect([delta(sample), assistant(sample), result(sample)], { toolChoice: 'none' });
    assert.equal(callsOf(events).length, 0); assert.equal(textOf(events), sample);
  });
  await test('compaction keeps all historical tool syntax as text with declared tools retained', async () => {
    assert.equal(isHarnessCompaction([{ role: 'user', content: directive }]), true);
    const events = await collect([delta(sample), assistant(sample), result(sample)], { messages: [{ role: 'user', content: directive }] });
    assert.equal(callsOf(events).length, 0); assert.equal(textOf(events), sample);
    assert.equal(events.find(event => event.timing)?.requestPurpose, 'compaction');
  });
  for (const choice of ['required', 'any', { type: 'function', function: { name: 'bash' } }]) {
    await test(`mandatory tool choice cannot succeed with ordinary prose: ${typeof choice === 'string' ? choice : 'forced'}`, async () => {
      await assert.rejects(collect([assistant('fixture ordinary answer'), result('fixture ordinary answer')], { toolChoice: choice }),
        error => error.code === 'upstream_missing_tool_call' && error.status === 502);
    });
  }
  await test('missing or undeclared forced choices fail before any CLI starts', async () => {
    await assert.rejects(collect([], { tools: [], toolChoice: 'required' }), error => error.status === 400);
    await assert.rejects(collect([], { toolChoice: { type: 'function', function: { name: 'not_declared' } } }), error => error.status === 400);
  });
  await test('forced function rejects a different declared invocation', async () => {
    await assert.rejects(collect([assistant(envelope), result(envelope)], { toolChoice: { type: 'function', function: { name: 'read' } } }),
      error => error.code === 'upstream_unknown_tool' || error.code === 'upstream_missing_tool_call');
  });
  for (const ordinary of ['{"name":"metadata","value":1}', '```json\n{"ordinary":{"tool_calls":[]}}\n```',
    '```json\n{"type":"function","function":{"name":"bash","parameters":{"type":"object"}}}\n```']) {
    await test('ordinary JSON/schema remains data', async () => {
      const events = await collect([delta(ordinary), assistant(ordinary), result(ordinary)]);
      assert.equal(callsOf(events).length, 0); assert.equal(textOf(events), ordinary);
    });
  }
  for (const [kind, block] of [
    ['bash fence', '```bash\nprintf "fixture command data only"\n```'],
    ['JSON fence', '```json\n{"ordinary":{"tool_calls":[]}}\n```'],
    ['bare JSON', '{"name":"metadata","value":1}'],
  ]) {
    for (const mode of ['whole-delta', 'two-deltas', 'character-delta']) {
      const prose = '\n这里是代码示例之后的说明，正文必须完整保留。';
      const ordinary = block + prose;
      const framesFor = source => mode === 'whole-delta' ? [delta(source)]
        : mode === 'character-delta' ? Array.from(source).map(char => delta(char))
          : [delta(block + '\n'), delta(source.slice(block.length + 1))];
      await test(`ordinary ${kind} followed by prose completes as text: ${mode}`, async () => {
        const events = await collect([...framesFor(ordinary), assistant(ordinary), result(ordinary)]);
        assert.equal(textOf(events), ordinary);
        assert.equal(callsOf(events).length, 0);
        assert.equal(events.at(-1).terminationReason, 'upstream_done');
        assert.equal(completed(events).finishReason, 'stop');
      });
      await test(`ordinary ${kind} preserves a later real tool call: ${mode}`, async () => {
        const beforeCall = ordinary + '\n';
        const source = beforeCall + envelope;
        const events = await collect([...framesFor(source), assistant(source), result(source)]);
        assert.equal(textOf(events), beforeCall);
        const calls = callsOf(events);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].name, 'bash');
        assert.deepEqual(JSON.parse(calls[0].arguments), args);
        assert.equal(events.at(-1).terminationReason, 'tool_turn_boundary');
        assert.equal(completed(events).finishReason, 'tool_calls');
      });
    }
  }
  await test('tool batch ends before invented progress and stops its owned CLI', async () => {
    const after = sample + '\n执行了工具，已完成。\n' + envelope;
    const events = await collect([delta(after)], {}, { hold: true });
    oneCall(events); assert.equal(events.at(-1).terminationReason, 'tool_turn_boundary');
    assert.ok(!textOf(events).includes('已完成')); await assertStopped();
  });
  await test('ordinary tool round and synthetic result preserve original ID/name association', async () => {
    const firstPayload = JSON.stringify({ tool_calls: [{ id: 'fixture_first', name: 'bash', arguments: args }] });
    const first = await collect([assistant(firstPayload), result(firstPayload)]);
    const call = callsOf(first)[0]; assert.equal(call.id, 'fixture_first');
    const history = [messages[0], { role: 'assistant', content: null,
      tool_calls: [{ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } }] },
    { role: 'tool', tool_call_id: call.id, content: 'SYNTHETIC_CALLER_RESULT' }];
    const second = await collect([assistant('WORKBUDDY_FIXTURE_ACK'), result('WORKBUDDY_FIXTURE_ACK')], { messages: history },
      { mustSee: ['[tool name="bash" id="fixture_first"]', 'SYNTHETIC_CALLER_RESULT'] });
    assert.equal(callsOf(second).length, 0); assert.equal(textOf(second), 'WORKBUDDY_FIXTURE_ACK');
  });
  console.log(`\n${passed} WorkBuddy adapter fixture groups passed; real model/tool executions: 0.`);
} finally {
  Object.assign(cfg, saved);
  if (savedPlan === undefined) delete process.env.WORKBUDDY_ADAPTER_PLAN;
  else process.env.WORKBUDDY_ADAPTER_PLAN = savedPlan;
  assert.equal(dirname(resolve(temporary)), resolve(tmpdir()));
  await rm(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

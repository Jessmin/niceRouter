/** Ordinary data must never establish a tool-turn boundary. Offline fixtures only. */
import assert from 'node:assert/strict';
import { ToolMarkupSieve } from '../src/toolcall.js';
import { CompletionState } from '../src/completion.js';

const ordinary = [
  '说明\n```bash\nprintf fixture\n```\n继续检查。',
  '说明\n```json\n{"ordinary":true}\n```\n继续检查。',
  '说明\n```json\n{"type":"function","function":{"name":"bash","parameters":{"type":"object"}}}\n```\n继续检查。',
  '{"ordinary":true}\n继续检查。',
  '{"ordinary":true}{"name":"bash","arguments":{"command":"quoted example"}}',
  '{"tool_calls":[]}\n继续检查。',
  '```json\n{"tool_calls":[{"name":"not_declared","arguments":{}}]}\n```\n继续检查。',
  '```json\n{"tool_calls":[{"name":"bash","arguments":[]}]}\n```\n继续检查。',
];
const call = '<tool_call>{"name":"bash","arguments":{"command":"fixture only"}}</tool_call>';
let checks = 0;

function* partitions(source) {
  yield [source];
  yield [...source];
  for (let at = 0; at <= source.length; at++) yield [source.slice(0, at), source.slice(at)];
}

function replay(chunks, options = {}) {
  const sieve = new ToolMarkupSieve({ engine: 'next', allowedNames: ['bash'],
    allowFencedToolCalls: true, strictAfterCalls: true, ...options });
  const state = new CompletionState();
  let text = '';
  const calls = [];
  function accept(out) {
    text += out.text;
    if (out.text) state.observe({ text: out.text });
    for (const toolCall of out.calls) {
      state.observe({ toolCall: { ...toolCall, index: calls.length } });
      calls.push(toolCall);
    }
    assert.ok(!sieve.stopped || calls.length > 0, 'a tool boundary requires an accepted call');
  }
  for (const chunk of chunks) {
    accept(sieve.push(chunk));
    if (sieve.stopped) break;
  }
  if (!sieve.stopped) accept(sieve.flush());
  state.observe(sieve.stopped
    ? { done: true, finishReason: 'tool_calls', terminationReason: 'tool_turn_boundary' }
    : { done: true, upstreamFinishReason: 'stop', terminationReason: 'upstream_done' });
  state.complete();
  checks++;
  return { text, calls, state };
}

for (const source of ordinary) {
  for (const chunks of partitions(source)) {
    const out = replay(chunks);
    assert.equal(out.text, source);
    assert.equal(out.calls.length, 0);
    assert.equal(out.state.finishReason, 'stop');
  }
  const withCall = source + '\n' + call;
  for (const chunks of partitions(withCall)) {
    const out = replay(chunks);
    assert.equal(out.text, source + '\n');
    assert.equal(out.calls.length, 1);
    assert.equal(out.calls[0].name, 'bash');
    assert.deepEqual(JSON.parse(out.calls[0].arguments), { command: 'fixture only' });
    assert.equal(out.state.finishReason, 'tool_calls');
  }
}
const manyBlocks = '```bash\nprintf fixture\n```\n'.repeat(1200);
assert.equal(replay([manyBlocks + '继续检查。']).text, manyBlocks + '继续检查。');
assert.equal(replay([manyBlocks + call]).calls.length, 1);
for (const allowFencedToolCalls of [false, true]) {
  for (const newline of ['\n', '\r\n']) {
    for (const ticks of ['```', '````']) {
      const prefix = [ticks + 'bash', 'printf fixture', ticks, '继续检查。', ''].join(newline);
      for (const chunks of partitions(prefix + call)) {
        const out = replay(chunks, { allowFencedToolCalls });
        assert.equal(out.text, prefix);
        assert.equal(out.calls.length, 1);
      }
    }
  }
}
console.log(`PASS ${checks} ordinary-data/tool-boundary completion replays; model/tool executions: 0.`);

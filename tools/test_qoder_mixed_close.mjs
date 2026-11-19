/**
 * Qoder 混合闭合（XML 开 + DSML parameter 收）真实样本回归（离线，零执行）
 * ==================================================================
 * 这两条形状来自 2026-11-10 线上真实失败的捕获前缀：
 *   `<tool_call>{完整单 JSON}</｜｜DSML｜｜ parameter>`
 * 旧实现把它当「无法解析的工具调用标记」整轮 502；新引擎把它当正常拼写。
 *
 * 覆盖：全部分割点、各种尾部闭合别名，以及必须被拒绝的残缺形态。
 */
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { ToolMarkupSieve } from '../src/toolcall.js';
import { readJsonEvents } from '../src/sse.js';

const args = '{ "large": 9007199254740993, "escaped": "\\u4e2d", "marker": "fixture-only" }';
const payload = `{"id":"fixture_mixed_id","name":"fixture_probe","arguments":${args}}`;
const closers = [
  '</｜｜DSML｜｜ parameter>',
  '</｜｜DSML｜｜parameter>',
  '</||DSML|| parameter>',
  '</｜｜DSML｜｜ calls>',
  '</｜｜DSML｜｜ invoke>',
  '</tool_call>',
  '</call_call>',
  '',
];
const options = { allowedNames: ['fixture_probe'], strictAfterCalls: true, engine: 'next' };
let count = 0;

function parse(chunks, override = {}) {
  const sieve = new ToolMarkupSieve({ ...options, ...override });
  const parts = chunks.map((chunk) => sieve.push(chunk)).concat(sieve.flush());
  return {
    text: parts.map((part) => part.text || '').join(''),
    calls: parts.flatMap((part) => part.calls),
    stopped: sieve.stopped,
  };
}

function splits(source) {
  const out = [Array.from(source), [source]];
  for (let at = 0; at <= source.length; at += 1) out.push([source.slice(0, at), source.slice(at)]);
  for (const size of [2, 7, 31]) {
    const chunks = [];
    for (let i = 0; i < source.length; i += size) chunks.push(source.slice(i, i + size));
    out.push(chunks);
  }
  return out;
}

const expected = { id: 'fixture_mixed_id', name: 'fixture_probe', arguments: args };

// 1. 真实样本：每种尾部别名 × 全部分割点都必须还原出同一条调用
for (const closer of closers) {
  const source = `<tool_call>${payload}${closer}`;
  for (const chunks of splits(source)) {
    const out = parse(chunks);
    assert.deepEqual(out.calls, [expected], `closer ${JSON.stringify(closer)}`);
    assert.equal(out.text, '');
    count += 1;
  }
}

// 2. 前面的正文原样保留
for (const prefix of ['', ' ', '   ', 'Fixture explanation.\n', 'Fixture explanation.\r\n  ']) {
  for (const chunks of splits(prefix + `<tool_call>${payload}</｜｜DSML｜｜ parameter>`)) {
    const out = parse(chunks);
    assert.equal(out.text, prefix);
    assert.deepEqual(out.calls, [expected]);
    count += 1;
  }
}

// 3. 并列批次：紧邻的两条都算本轮调用
for (const source of [`<tool_call>${payload}</tool_call>\n<tool_call>${payload}</tool_call>`,
  `<tool_calls>[${payload},${payload}]</tool_calls>`]) {
  for (const chunks of splits(source)) {
    assert.deepEqual(parse(chunks).calls, [expected, expected]);
    count += 1;
  }
}

// 4. 调用之后的模型自编结果被丢掉
for (const chunks of splits(`<tool_call>${payload}</tool_call>\nFixture invented result.\n<tool_call>${payload}</tool_call>`)) {
  const out = parse(chunks);
  assert.deepEqual(out.calls, [expected]);
  assert.equal(out.text, '');
  assert.equal(out.stopped, true);
  count += 1;
}

// 5. 未声明的工具既不下发也不失败
for (const chunks of [[`<tool_call>${payload}</tool_call>`], Array.from(`<tool_call>${payload}</tool_call>`)]) {
  const out = parse(chunks, { allowedNames: ['fixture_other'] });
  assert.deepEqual(out.calls, []);
  count += 1;
}

// 6. 参数残缺/非对象/缺工具名：一条都不许变成可执行调用
const rejected = [
  `<tool_call>${payload.slice(0, -1)}</tool_call>`,
  '<tool_call>{"name":"fixture_probe","arguments":{"marker":"unterminated}</tool_call>',
  '<tool_call>{"name":"fixture_probe","arguments":{"bad":}}</tool_call>',
  '<tool_call>{"name":"fixture_probe","arguments":[]}</tool_call>',
  '<tool_call>{"name":"fixture_probe","arguments":"[]"}</tool_call>',
  '<tool_call>{"name":"fixture_probe","arguments":1}</tool_call>',
];
for (const source of rejected) {
  for (const chunks of [[source], Array.from(source)]) {
    const out = parse(chunks);
    assert.deepEqual(out.calls, [], JSON.stringify(source).slice(0, 80));
    count += 1;
  }
}

// 7. 同一个标签里连写两段 payload：模型写了两条完整调用，就还原两条
for (const chunks of splits(`<tool_call>${payload}${payload}</tool_call>`)) {
  assert.deepEqual(parse(chunks).calls, [expected, expected]);
  count += 1;
}

// A replay within one XML field is different from two separate tool frames.
const xmlCall = (argumentsText, id = expected.id) =>
  `<tool_call><id>${id}</id><name>${expected.name}</name><arguments>${argumentsText}</arguments></tool_call>`;
const replay = xmlCall(`${args}${args}`);
const conflict = xmlCall(`${args}{"marker":"different"}`);
const parallel = xmlCall(args) + '\n' + xmlCall(args, 'fixture_parallel_id');
for (const [source, calls] of [
  [replay, [expected]],
  [xmlCall(`${args} \r\n ${args}\t${args}`), [expected]],
  [parallel, [expected, { ...expected, id: 'fixture_parallel_id' }]],
  [conflict, []],
  [xmlCall(args + args.slice(0, -1)), []],
  [xmlCall('{"marker":}{"marker":}'), []],
]) {
  for (const chunks of splits(source)) {
    assert.deepEqual(parse(chunks).calls, calls);
    count += 1;
  }
}

console.log(`PASS ${count} Qoder mixed-close framing checks (synthetic, tools executed: 0)`);

// An offline gateway and fake Qoder worker exercise both client wire formats.
// The assistant snapshot completes a text-delta prefix inside <arguments>.
const temp = await mkdtemp(join(tmpdir(), 'qoder-arguments-fixture-'));
const worker = join(temp, 'fixture-worker.mjs');
let child;
try {
  await cp(new URL('../src', import.meta.url), join(temp, 'src'), { recursive: true });
  await mkdir(join(temp, 'config'));
  await writeFile(join(temp, 'package.json'), '{"type":"module"}');
  const catalogue = '{"models":[{"id":"fixture"}]}';
  await writeFile(join(temp, 'config', 'models.json'), catalogue);
  await writeFile(join(temp, 'config', 'models.qoder.json'), catalogue);
  await writeFile(join(temp, 'config', 'trae-payload.json'), '{}');
  await writeFile(worker, `let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', text => { prompt += text; });
process.stdin.on('end', () => {
  const output = prompt.includes('conflicting fixture') ? ${JSON.stringify(conflict)} : ${JSON.stringify(replay)};
  const prefix = output.slice(0, ${replay.indexOf('<arguments>') + '<arguments>'.length + args.length});
  const emit = event => console.log(JSON.stringify(event));
  emit({ type: 'stream_event', event: { delta: { type: 'text_delta', text: prefix } } });
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: output }] } });
  emit({ type: 'result', subtype: 'success', result: output });
});`);
  const launcher = join(temp, 'launch.mjs');
  await writeFile(launcher, `import { server } from './src/server.js';
server.once('listening', () => process.send(server.address().port));`);
  const key = 'offline-qoder-arguments-fixture';
  child = fork(launcher, [], {
    cwd: temp, windowsHide: true, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', ADAPTER: 'qoder', GATEWAY_KEY: key,
      AUTO_CHECKIN_ENABLED: '0', AUTO_DISCOVER_DESKTOP_AUTH: '0', GATEWAY_FAILURE_CAPTURE: '0',
      QODER_EXE: process.execPath, QODER_WORKER: worker, QODER_CWD: temp, QODER_TIMEOUT_MS: '3000',
      QODER_UMID: worker, QODER_INTL_WORKER: worker + '.disabled', QODER_INTL_TOKEN: '',
      TRAE_TOKEN: '', TRAE_HEADERS: '{}', UPSTREAM_KEY: '', UPSTREAM_HEADERS: '{}', MODELS_FILE: 'config/models.json',
      WORKBUDDY_ENABLED: '0', DOUBAO_ENABLED: '0', MINIMAX_CODE_ENABLED: '0' },
  });
  const [port] = await once(child, 'message', { signal: AbortSignal.timeout(8000) });
  const request = (content, stream) => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: 'qoder::fixture', stream, messages: [{ role: 'user', content }],
      tools: [{ type: 'function', function: { name: expected.name, parameters: { type: 'object' } } }] }),
    signal: AbortSignal.timeout(8000),
  });
  for (const stream of [false, true]) {
    const accepted = await request('Repeated fixture', stream);
    assert.equal(accepted.status, 200);
    let choice, calls;
    if (stream) {
      calls = [];
      for await (const event of readJsonEvents(accepted.body)) {
        assert.equal(event.error, undefined);
        const current = event.choices?.[0];
        if (current?.finish_reason) choice = current;
        calls.push(...current?.delta?.tool_calls || []);
      }
    } else {
      [choice] = (await accepted.json()).choices;
      calls = choice.message.tool_calls;
    }
    assert.equal(choice.finish_reason, 'tool_calls');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].id, expected.id);
    assert.deepEqual(calls[0].function, { name: expected.name, arguments: args });

    const rejected = await request('conflicting fixture', stream);
    assert.equal(rejected.status, stream ? 200 : 502);
    if (stream) {
      let error;
      for await (const event of readJsonEvents(rejected.body)) {
        assert.equal(event.choices?.[0]?.delta?.tool_calls, undefined);
        assert.notEqual(event.choices?.[0]?.finish_reason, 'tool_calls');
        if (event.error) error = event.error;
      }
      assert.equal(error?.code, 'upstream_invalid_tool_arguments');
    } else {
      const response = await rejected.json();
      assert.equal(response.choices, undefined);
      assert.equal(response.error.code, 'upstream_invalid_tool_arguments');
    }
  }
  console.log('PASS Qoder argument replay and conflict through JSON and SSE (offline, tools executed: 0)');
} finally {
  if (child && child.exitCode == null && child.signalCode == null) {
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(3000) });
    child.kill();
    await exited;
  }
  const target = resolve(temp);
  assert.equal(dirname(target), resolve(tmpdir()));
  assert.ok(basename(target).startsWith('qoder-arguments-fixture-'));
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

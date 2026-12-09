/**
 * Offline regression for Qoder's explicitly tagged flat tool arguments.
 * The read/bash shapes mirror the observed protocol, with synthetic values.
 * Parses inert fixtures and starts one fake CLI; never runs a business tool,
 * contacts a model, reads a desktop session, or starts the gateway.
 */
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createQoderAdapter } from '../src/adapters/qoder.js';
import { ToolMarkupSieve } from '../src/toolcall.js';

const definitions = [
  { name: 'read', parameters: { type: 'object', properties: {
    path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' },
  } } },
  { name: 'bash', parameters: { type: 'object', properties: {
    command: { type: 'string' }, timeout: { type: 'integer' }, description: { type: 'string' }, data: { type: 'object' },
  } } },
  { name: 'write', parameters: { type: 'object', properties: {
    path: { type: 'string' }, content: { type: 'string' }, id: { type: 'string' }, type: { type: 'string' },
  } } },
  { name: 'edit', parameters: { type: 'object', properties: {
    file_path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' },
  } } },
];
const tools = definitions.map((fn) => ({ type: 'function', function: fn }));
const allowedNames = definitions.map((fn) => fn.name);
const options = { allowedNames, tools, strictAfterCalls: true, engine: 'next' };
const wrap = (body) => `<tool_call>${body}</tool_call>`;
let checks = 0;

function parse(chunks, override = {}) {
  const sieve = new ToolMarkupSieve({ ...options, ...override });
  const parts = chunks.map((chunk) => sieve.push(chunk)).concat(sieve.flush());
  return {
    text: parts.map((part) => part.text || '').join(''),
    calls: parts.flatMap((part) => part.calls),
    stopped: sieve.stopped,
  };
}

function* splits(source) {
  yield ['whole', [source]];
  yield ['characters', Array.from(source)];
  for (let at = 0; at <= source.length; at++) {
    yield [`split ${at}`, [source.slice(0, at), source.slice(at)]];
  }
  for (const size of [2, 7, 31]) {
    const chunks = [];
    for (let at = 0; at < source.length; at += size) chunks.push(source.slice(at, at + size));
    yield [`chunks ${size}`, chunks];
  }
}

function expectCalls(label, source, expected, expectedText = '', override = {}) {
  for (const [fragmentation, chunks] of splits(source)) {
    const output = parse(chunks, override);
    assert.deepEqual(output.calls, expected, `${label}: ${fragmentation}`);
    assert.equal(output.text, expectedText, `${label}: ${fragmentation}: visible text`);
    checks++;
  }
}

function expectNoCalls(label, source, { literal = false, override = {} } = {}) {
  for (const [fragmentation, chunks] of splits(source)) {
    const output = parse(chunks, override);
    assert.deepEqual(output.calls, [], `${label}: ${fragmentation}: must never execute`);
    if (literal) assert.equal(output.text, source, `${label}: ${fragmentation}: preserve example data`);
    checks++;
  }
}

const readMembers = '"path":"C:/fixture/NEVER_READ.md","offset":0,"limit":25';
const bashMembers = String.raw`"command":"INERT_FIXTURE_COMMAND_NEVER_EXECUTE","timeout":9007199254740993,"description":"\u4e2d\n\"quoted\"","data":{"large":9007199254740995,"escaped":"\\literal\\path","fraction":1.2300e+02}`;
const writeMembers = String.raw`"path":"C:/fixture/NEVER_WRITE.txt","content":"literal\n<tool_call>reference only</tool_call>","id":"business-id","type":"business-kind"`;
const editMembers = '"file_path":"C:/fixture/NEVER_EDIT.txt","old_string":"alpha","new_string":"beta","replace_all":false';
const examples = [
  ['read', readMembers], ['bash', bashMembers], ['write', writeMembers], ['edit', editMembers],
];

// The extension is needed for each declared tool, independently of chunk shape.
for (const [name, members] of examples) {
  expectCalls(`flat ${name}`, wrap(`{"name":"${name}",${members}}`), [
    { name, arguments: `{${members}}` },
  ]);
}

// The shape also works for legacy function declarations, with the same schema.
expectCalls('legacy function schemas', wrap(`{"name":"read",${readMembers}}`), [
  { name: 'read', arguments: `{${readMembers}}` },
], '', { tools: undefined, functions: definitions });

// Metadata is distinguished from real id/type parameters by the declared schema.
const flatReadWithId = wrap(`{"id":"flat_read_fixture","name":"read","type":"function",${readMembers}}`);
expectCalls('call ID and metadata', flatReadWithId, [
  { id: 'flat_read_fixture', name: 'read', arguments: `{${readMembers}}` },
]);
expectCalls('name may be between argument members', wrap('{"path":"C:/fixture/NEVER_READ.md","name":"read","limit":7}'), [
  { name: 'read', arguments: '{"path":"C:/fixture/NEVER_READ.md","limit":7}' },
]);
const escapedKeyMembers = String.raw`"pa\u0074h":"C:\\fixture\\NEVER_READ.md"`;
expectCalls('decoded parameter key with raw spelling retained', wrap(`{"name":"read",${escapedKeyMembers}}`), [
  { name: 'read', arguments: `{${escapedKeyMembers}}` },
]);

// Preserve source JSON value bytes, including numbers beyond JS safe integers,
// escape spelling, and exponent notation; JSON.parse/stringify is not a copier.
const rawSource = wrap(`{ "name" : "bash",\n  ${bashMembers}\n}`);
for (const [fragmentation, chunks] of splits(rawSource)) {
  const out = parse(chunks);
  assert.equal(out.calls.length, 1, `raw values: ${fragmentation}`);
  assert.equal(out.calls[0].name, 'bash');
  for (const lexeme of ['9007199254740993', '9007199254740995', '1.2300e+02', String.raw`\u4e2d\n\"quoted\"`, String.raw`\\literal\\path`]) {
    assert.ok(out.calls[0].arguments.includes(lexeme), `raw values: ${fragmentation}: ${lexeme}`);
  }
  assert.equal(out.text, '');
  checks++;
}

// Standard tool envelopes and flat calls form one real batch. Synthetic prose
// after the first accepted batch must not become an invented execution result.
const standardArgs = String.raw`{ "command": "INERT_STANDARD_COMMAND", "timeout": 9007199254740997 }`;
const standardBash = wrap(`{"id":"standard_bash_fixture","name":"bash","arguments":${standardArgs}}`);
const expectedRead = { id: 'flat_read_fixture', name: 'read', arguments: `{${readMembers}}` };
const expectedBash = { id: 'standard_bash_fixture', name: 'bash', arguments: standardArgs };
expectCalls('flat then standard parallel batch', flatReadWithId + '\n' + standardBash, [expectedRead, expectedBash]);
expectCalls('standard then flat parallel batch', standardBash + '\n' + flatReadWithId, [expectedBash, expectedRead]);
expectCalls('flat calls may be adjacent on the same line', flatReadWithId + wrap(`{"name":"bash",${bashMembers}}`), [
  expectedRead, { name: 'bash', arguments: `{${bashMembers}}` },
]);
expectCalls('standard then flat calls may share a line', standardBash + flatReadWithId, [expectedBash, expectedRead]);
expectCalls('flat call at the next indented line', 'Fixture prose before a real request.\n  ' + flatReadWithId,
  [expectedRead], 'Fixture prose before a real request.\n  ');
expectCalls('four flat tools in one batch', examples.map(([name, members]) => wrap(`{"name":"${name}",${members}}`)).join('\n'),
  examples.map(([name, members]) => ({ name, arguments: `{${members}}` })));
expectCalls('pre-call prose and fabricated post-call result', 'Fixture preface.\n' + flatReadWithId
  + '\nTool: SYNTHETIC_RESULT_MUST_NOT_BE_ACCEPTED\n' + standardBash, [expectedRead], 'Fixture preface.\n');

// Flat compatibility must not invent a tool name, silently discard unexpected
// argument keys, accept ambiguous duplicate JSON keys, or repair truncation.
const unsafe = [
  ['unknown tool', wrap('{"name":"fixture_unknown","path":"C:/fixture/NEVER_READ.md"}')],
  ['undeclared argument', wrap('{"name":"read","command":"INERT_WRONG_TOOL_FIELD"}')],
  ['extra undeclared argument', wrap('{"name":"read","path":"fixture","unexpected":true}')],
  ['duplicate parameter', wrap('{"name":"read","path":"fixture-a","path":"fixture-b"}')],
  ['duplicate tool name', wrap('{"name":"read","name":"bash","path":"fixture"}')],
  ['escaped duplicate parameter', wrap(String.raw`{"name":"read","path":"fixture-a","pa\u0074h":"fixture-b"}`)],
  ['escaped duplicate tool name', wrap(String.raw`{"name":"read","na\u006de":"bash","path":"fixture"}`)],
  ['truncated object', '<tool_call>{"name":"read","path":"fixture"'],
  ['unterminated string', '<tool_call>{"name":"read","path":"fixture</tool_call>'],
  ['invalid JSON', wrap('{"name":"read","path":}')],
  ['array of flat objects', wrap('[{"name":"read","path":"fixture"}]')],
  ['scalar payload', wrap('"read"')],
  ['array arguments', wrap('{"name":"read","arguments":[]}')],
  ['scalar arguments', wrap('{"name":"read","arguments":12}')],
  ['non-object input envelope', wrap('{"name":"read","input":"fixture"}')],
];
for (const [label, source] of unsafe) expectNoCalls(label, source);

// Compatibility is scoped to an explicit tool tag. Metadata and code samples
// remain examples, even when the enclosed names happen to match real tools.
const flatMetadata = `{"name":"read",${readMembers}}`;
for (const source of [
  flatMetadata,
  'Fixture metadata: ' + flatMetadata,
  JSON.stringify({ metadata: { name: 'read', path: 'C:/fixture/NEVER_READ.md' } }),
  '`' + wrap(flatMetadata) + '`',
  '``' + wrap(flatMetadata) + '``',
  '```json\n' + wrap(flatMetadata) + '\n```',
  '```text\n' + flatMetadata + '\n```',
  '&lt;tool_call&gt;' + flatMetadata + '&lt;/tool_call&gt;',
]) expectNoCalls('ordinary metadata/code example', source, { literal: true });
// New flat compatibility cannot upgrade a formerly literal quoted/escaped
// example into an operation, even when a stream fragment begins at the tag.
for (const [label, source] of [
  ['quoted flat tool example', 'Example "' + wrap(flatMetadata) + '" is quoted.'],
  ['backslash-escaped flat tool example', '\\' + wrap(flatMetadata)],
  ['Markdown blockquote flat tool example', '> ' + wrap(flatMetadata)],
]) expectNoCalls(label, source, { literal: true });
expectNoCalls('empty declared tools', wrap(flatMetadata), { literal: true, override: { allowedNames: [], tools: [] } });
expectNoCalls('schema-less tool is not eligible for flat compatibility', wrap(flatMetadata), {
  override: { allowedNames: ['read'], tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }] },
});

// End-to-end adapter round trip through a fake text CLI. The fake worker only
// emits JSON events and verifies the supplied synthetic caller tool results.
const fixtureRoot = resolve(tmpdir());
const dir = await mkdtemp(join(fixtureRoot, 'qoder-flat-tools-fixture-'));
try {
  const worker = join(dir, 'fake-flat-cli.mjs');
  const firstReply = flatReadWithId + '\n' + standardBash;
  await writeFile(worker, `
import assert from 'node:assert/strict';
let prompt='';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => prompt += chunk);
process.stdin.on('end', () => {
  assert.equal(process.argv[process.argv.indexOf('--tools') + 1], '');
  assert.equal(process.argv[process.argv.indexOf('--mcp-config') + 1], '{"mcpServers":{}}');
  const send = event => console.log(JSON.stringify(event));
  const hasReadResult = prompt.includes('SYNTHETIC_FLAT_READ_RESULT');
  const hasBashResult = prompt.includes('SYNTHETIC_STANDARD_BASH_RESULT');
  if (hasReadResult || hasBashResult) {
    assert.ok(hasReadResult && hasBashResult);
    assert.ok(prompt.includes('[工具结果 name="read" id="flat_read_fixture"]:'));
    assert.ok(prompt.includes('[工具结果 name="bash" id="standard_bash_fixture"]:'));
    assert.ok(prompt.includes('INERT_STANDARD_COMMAND'));
    send({type:'assistant',message:{content:[{type:'text',text:'QODER_FLAT_FIXTURE_ROUNDTRIP_OK'}]}});
    send({type:'result',subtype:'success',result:'QODER_FLAT_FIXTURE_ROUNDTRIP_OK'});
  } else {
    const body = ${JSON.stringify(firstReply)};
    for (const text of [body.slice(0, 17), body.slice(17, 59), body.slice(59)])
      send({type:'stream_event',event:{delta:{type:'text_delta',text}}});
    send({type:'assistant',message:{content:[{type:'text',text:body}]}});
    send({type:'result',subtype:'success',result:body});
  }
});
`);
  const cfg = { provider: 'qoder-flat-fixture', exePath: process.execPath, workerPath: worker,
    cwd: dir, timeoutMs: 5000, maxConcurrency: 1 };
  const adapter = createQoderAdapter({ name: cfg.provider, getConfig: () => cfg, getModels: () => [] });
  const collect = async (stream) => { const events = []; for await (const event of stream) events.push(event); return events; };
  const messages = [{ role: 'user', content: 'Return the declared inert fixture tool requests.' }];
  const first = await collect(adapter.stream({ model: 'fixture', messages, tools }));
  const calls = first.filter((event) => event.toolCall).map((event) => event.toolCall);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].id, expectedRead.id);
  assert.equal(calls[0].name, expectedRead.name);
  assert.equal(calls[0].arguments, expectedRead.arguments);
  assert.equal(calls[1].id, expectedBash.id);
  assert.equal(calls[1].arguments, standardArgs);
  assert.equal(first.map((event) => event.text || '').join(''), '');
  assert.equal(first.at(-1).terminationReason, 'tool_turn_boundary');
  assert.equal(first.at(-1).finishReason, 'tool_calls');
  const history = [...messages, { role: 'assistant', content: null, tool_calls: calls.map((call) => ({
    id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments },
  })) },
  { role: 'tool', tool_call_id: expectedBash.id, content: 'SYNTHETIC_STANDARD_BASH_RESULT' },
  { role: 'tool', tool_call_id: expectedRead.id, content: 'SYNTHETIC_FLAT_READ_RESULT' }];
  const second = await collect(adapter.stream({ model: 'fixture', messages: history, tools }));
  assert.equal(second.filter((event) => event.toolCall).length, 0);
  assert.equal(second.map((event) => event.text || '').join(''), 'QODER_FLAT_FIXTURE_ROUNDTRIP_OK');
  assert.equal(second.at(-1).done, true);
  assert.equal(second.at(-1).terminationReason, 'upstream_done');
  checks += 2;
} finally {
  assert.equal(dirname(resolve(dir)), fixtureRoot);
  assert.ok(basename(dir).startsWith('qoder-flat-tools-fixture-'));
  await rm(dir, { recursive: true, force: true });
}

console.log(`PASS ${checks} Qoder flat-tool offline checks; fake CLI round trip passed; real model/tool executions: 0.`);

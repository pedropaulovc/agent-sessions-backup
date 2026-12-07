import { describe, expect, it } from 'vitest';
import { MAX_CODEX_JSONL_LINE_BYTES, MAX_JSONL_LINE_BYTES, jsonlLineLimit, readJsonlLines, type JsonlLine } from '../src/ingest/jsonl';
import { parseObject } from '../src/ingest/parse';
import { parseAntigravity, workspaceUriToPath } from '../src/ingest/parsers/antigravity';
import { parseClaudeCode } from '../src/ingest/parsers/claude-code';
import { parseOmp } from '../src/ingest/parsers/omp';
import { parseCodex } from '../src/ingest/parsers/codex';
import { parsePromptLog } from '../src/ingest/parsers/history';
import { CAPS } from '../src/ingest/normalize';
import { detect } from '../src/ingest/detect';
import {
  CC_SESSION_ID,
  CODEX_SESSION_ID,
  ccAssistantLine,
  ccLine,
  ccNoiseLines,
  ccSystemLine,
  ccUserLine,
  codexLines,
  toStream,
} from './fixtures';

function streamBytes(body: Uint8Array): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset === body.length) {
        controller.close();
        return;
      }
      const end = Math.min(offset + 64 * 1024, body.length);
      controller.enqueue(body.subarray(offset, end));
      offset = end;
    },
  });
}

describe('readJsonlLines', () => {
  it('reports exact byte offsets across chunk boundaries', async () => {
    const lines = ['{"a":1}', '{"b":"ü"}', '{"c":3}'];
    const encoder = new TextEncoder();
    const raw = encoder.encode(lines.join('\n') + '\n');
    const out: JsonlLine[] = [];
    for await (const l of readJsonlLines(toStream(lines))) out.push(l);
    expect(out.map((l) => (l.kind === 'decoded' ? l.text : undefined))).toEqual(lines);
    // Re-slicing the original buffer at reported offsets must reproduce each line.
    for (const l of out) {
      expect(l.kind).toBe('decoded');
      if (l.kind !== 'decoded') throw new Error('expected decoded line');
      const slice = raw.subarray(l.byteStart, l.byteStart + l.byteLen);
      expect(new TextDecoder().decode(slice)).toBe(l.text + '\n');
    }
    const total = out.reduce((s, l) => s + l.byteLen, 0);
    expect(total).toBe(raw.length);
  });

  it('handles a final line without trailing newline and lines >1MB', async () => {
    const big = '{"big":"' + 'x'.repeat(1_200_000) + '"}';
    const body = new TextEncoder().encode('{"s":1}\n' + big);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < body.length; i += 65536) c.enqueue(body.subarray(i, Math.min(i + 65536, body.length)));
        c.close();
      },
    });
    const out = [];
    for await (const l of readJsonlLines(stream)) out.push(l);
    expect(out).toHaveLength(2);
    expect(out[1]!.kind).toBe('decoded');
    if (out[1]!.kind !== 'decoded') throw new Error('expected decoded line');
    expect(out[1]!.text.length).toBe(big.length);
    expect(out[1]!.byteStart).toBe(8);
  });

  it('accepts exactly 2 MiB of content and skips 2 MiB + 1 with exact source spans', async () => {
    const accepted = 'a'.repeat(MAX_JSONL_LINE_BYTES);
    const oversized = 'b'.repeat(MAX_JSONL_LINE_BYTES + 1);
    const tail = '{"tail":true}';
    const body = new TextEncoder().encode(`${accepted}\n${oversized}\n${tail}`);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < body.length; offset += 65536) {
          controller.enqueue(body.subarray(offset, Math.min(offset + 65536, body.length)));
        }
        controller.close();
      },
    });

    const out: JsonlLine[] = [];
    for await (const line of readJsonlLines(stream)) out.push(line);

    expect(out).toHaveLength(3);
    const first = out[0]!;
    expect(first).toMatchObject({ kind: 'decoded', byteStart: 0, byteLen: MAX_JSONL_LINE_BYTES + 1 });
    expect(first.kind === 'decoded' ? first.text.length : -1).toBe(MAX_JSONL_LINE_BYTES);
    expect(out[1]).toEqual({
      kind: 'oversized',
      byteStart: MAX_JSONL_LINE_BYTES + 1,
      byteLen: MAX_JSONL_LINE_BYTES + 2,
    });
    expect(out[2]).toEqual({
      kind: 'decoded',
      text: tail,
      byteStart: 2 * MAX_JSONL_LINE_BYTES + 3,
      byteLen: tail.length,
    });
    expect(out.reduce((sum, line) => sum + line.byteLen, 0)).toBe(body.length);

    const finalBody = new TextEncoder().encode(oversized);
    const finalStream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < finalBody.length; offset += 65536) {
          controller.enqueue(finalBody.subarray(offset, Math.min(offset + 65536, finalBody.length)));
        }
        controller.close();
      },
    });
    const finalOut: JsonlLine[] = [];
    for await (const line of readJsonlLines(finalStream)) finalOut.push(line);
    expect(finalOut).toEqual([{ kind: 'oversized', byteStart: 0, byteLen: MAX_JSONL_LINE_BYTES + 1 }]);
  });

  it('discards a very large multi-chunk line and resumes at the next record', async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x78);
    const chunkCount = 512;
    const tail = new TextEncoder().encode('\n{"after":true}\n');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < chunkCount; i++) controller.enqueue(chunk);
        controller.enqueue(tail);
        controller.close();
      },
    });

    const out: JsonlLine[] = [];
    for await (const line of readJsonlLines(stream)) out.push(line);

    const oversizedBytes = chunk.length * chunkCount;
    expect(out).toEqual([
      { kind: 'oversized', byteStart: 0, byteLen: oversizedBytes + 1 },
      { kind: 'decoded', text: '{"after":true}', byteStart: oversizedBytes + 1, byteLen: 15 },
    ]);
  });

  it('accounts for oversized records as skipped, not malformed, and continues every JSONL parser', async () => {
    const oversized: JsonlLine = {
      kind: 'oversized',
      byteStart: 0,
      byteLen: MAX_JSONL_LINE_BYTES + 2,
    };
    const lines = async function* (text: string): AsyncGenerator<JsonlLine> {
      yield oversized;
      yield {
        kind: 'decoded',
        text,
        byteStart: oversized.byteLen,
        byteLen: new TextEncoder().encode(text).length + 1,
      };
    };

    const [claude, codex, history] = await Promise.all([
      parseClaudeCode(lines(ccUserLine({ uuid: 'u-after', text: 'after oversized' })), CC_SESSION_ID),
      parseCodex(
        lines(JSON.stringify({
          timestamp: '2026-07-20T00:00:00.000Z',
          type: 'session_meta',
          payload: { cwd: '/after/oversized' },
        })),
        CODEX_SESSION_ID,
      ),
      parsePromptLog(
        lines(JSON.stringify({ display: 'after oversized', timestamp: 1_700_000_000_000 })),
        'promptlog:testbox:claude',
      ),
    ]);
    for (const session of [claude, codex, history]) {
      expect(session.stats).toMatchObject({
        lines: 2,
        parseErrorLines: 0,
        skippedLineTypes: { 'oversized-line': 1 },
      });
    }
    expect(claude.turns[0]!.blocks[0]!.text).toBe('after oversized');
    expect(codex.cwd).toBe('/after/oversized');
    expect(history.turns[0]!.blocks[0]!.text).toBe('after oversized');
  });
});

describe('parsePromptLog', () => {
  it('gives repeated timestamp-less prompts distinct append-stable identities', async () => {
    const records = [
      JSON.stringify({ display: 'continue' }),
      JSON.stringify({ display: 'continue' }),
    ];
    const session = await parsePromptLog(
      readJsonlLines(toStream(records)),
      'promptlog:testbox:claude',
    );

    expect(session.turns.map((turn) => turn.id)).toEqual([
      'prompt-offset:0',
      `prompt-offset:${records[0]!.length + 1}`,
    ]);
  });
});

describe('parseOmp', () => {
  const sessionId = '019f0000-0000-7000-8000-0000000000ab';

  it('parses the title slot, messages, tool results, usage, and malformed records', async () => {
    const records = [
      JSON.stringify({ type: 'title', v: 1, title: 'OMP slot title', updatedAt: '2026-07-19T10:00:00.000Z', pad: '' }),
      JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: '2026-07-19T10:00:00.000Z', cwd: '/home/tester/src/omp', title: 'header title' }),
      JSON.stringify({ type: 'model_change', id: 'm1', parentId: null, timestamp: '2026-07-19T10:00:01.000Z', model: 'openai/gpt-test' }),
      JSON.stringify({
        type: 'message',
        id: 'u1',
        parentId: 'm1',
        timestamp: '2026-07-19T10:00:02.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'omp parser question' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-07-19T10:00:03.000Z',
        message: {
          role: 'assistant',
          model: 'openai/gpt-test',
          content: [
            { type: 'thinking', thinking: 'private' },
            { type: 'text', text: 'I will inspect it.' },
            { type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: 'notes.txt' } },
          ],
          usage: { input: 11, output: 22, cacheRead: 3, cacheWrite: 4 },
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'r1',
        parentId: 'a1',
        timestamp: '2026-07-19T10:00:04.000Z',
        message: { role: 'toolResult', toolCallId: 'tc1', content: [{ type: 'text', text: 'tool output' }], isError: false },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a-bad-usage',
        parentId: 'r1',
        timestamp: '2026-07-19T10:00:05.000Z',
        message: { role: 'assistant', model: 'openai/gpt-test', usage: { unrecognized: 1 } },
      }),
      'not-json',
    ];
    const session = await parseOmp(readJsonlLines(toStream(records)), sessionId);

    expect(session).toMatchObject({
      id: sessionId,
      harness: 'omp',
      cwd: '/home/tester/src/omp',
      title: 'OMP slot title',
      primaryModel: 'openai/gpt-test',
    });
    expect(session.turns.map((turn) => turn.role)).toEqual(['user', 'assistant', 'tool']);
    expect(session.turns[1]!.usage).toMatchObject({ inputTokens: 11, outputTokens: 22, cacheReadTokens: 3, cacheCreation5mTokens: 4 });
    expect(session.turns[1]!.blocks.map((block) => block.type)).toEqual(['thinking', 'text', 'tool_use']);
    expect(session.turns[2]!.blocks[0]).toMatchObject({ type: 'tool_result', text: 'tool output', toolUseId: 'tc1' });
    expect(session.stats.parseErrorLines).toBe(1);
    expect(session.turns).toHaveLength(3);
  });
  it('uses the first user text only when the OMP JSONL has no title', async () => {
    const records = [
      JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: '2026-07-19T10:00:00.000Z' }),
      JSON.stringify({
        type: 'message',
        id: 'fallback-user',
        parentId: null,
        timestamp: '2026-07-19T10:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'fallback OMP user title' }] },
      }),
    ];

    const session = await parseOmp(readJsonlLines(toStream(records)), sessionId);

    expect(session.title).toBe('fallback OMP user title');
  });
  it('falls back from an empty OMP JSONL title', async () => {
    const records = [
      JSON.stringify({ type: 'title', v: 1, title: '', updatedAt: '2026-07-19T10:00:00.000Z' }),
      JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: '2026-07-19T10:00:00.000Z' }),
      JSON.stringify({
        type: 'message',
        id: 'empty-title-user',
        parentId: null,
        timestamp: '2026-07-19T10:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'fallback after empty OMP title' }] },
      }),
    ];

    const session = await parseOmp(readJsonlLines(toStream(records)), sessionId);

    expect(session.title).toBe('fallback after empty OMP title');
  });
  it('keeps validated external OMP image references in memory without retaining source paths', async () => {
    const digest = 'a'.repeat(64);
    const records = [
      JSON.stringify({ type: 'session', version: 3, id: sessionId, cwd: 'C:/src/project' }),
      JSON.stringify({
        type: 'message',
        id: 'img1',
        parentId: null,
        message: {
          role: 'assistant',
          content: [{ type: 'image', data: `blob:sha256:${digest.toUpperCase()}`, details: { meta: { source: { value: 'C:\\external-secret\\001_img01.jpeg' } } } }],
        },
      }),
    ];
    const session = await parseOmp(readJsonlLines(toStream(records)), sessionId);
    expect(session.turns[0]?.blocks[0]).toMatchObject({
      type: 'image',
      mediaType: 'image/jpeg',
      externalAsset: { digest, fileName: '001_img01.jpeg', mediaType: 'image/jpeg' },
    });
    expect(JSON.stringify(session)).not.toContain('external-secret');
  });
  it('does not index OMP tool-result image metadata as tool text', async () => {
    const digest = 'c'.repeat(64);
    const records = [
      JSON.stringify({ type: 'session', version: 3, id: sessionId, cwd: '/tmp/omp' }),
      JSON.stringify({
        type: 'message',
        id: 'tool-image',
        parentId: null,
        message: {
          role: 'toolResult',
          details: { meta: { source: { value: '/tmp/omp/references/001_img01.jpeg' } } },
          content: [{
            type: 'toolResult',
            toolCallId: 'tc-image',
            details: { toolId: 'metadata-only' },
            content: [{ type: 'image', data: `blob:sha256:${digest}`, mimeType: 'image/jpeg', details: { ignoredSourcePath: '/tmp/omp/leaked-nested-source.png' } }],
          }],
        },
      }),
    ];
    const session = await parseOmp(readJsonlLines(toStream(records)), sessionId);
    expect(session.turns[0]?.blocks.map((block) => block.type)).toEqual(['tool_result', 'image']);
    expect(session.turns[0]?.blocks[0]).toMatchObject({ text: '', toolUseId: 'tc-image' });
    expect(session.turns[0]?.blocks[1]).toMatchObject({
      externalAsset: { digest, fileName: '001_img01.jpeg', mediaType: 'image/jpeg' },
    });
    expect(JSON.stringify(session)).not.toContain('/tmp/omp/references/001_img01.jpeg');
    expect(JSON.stringify(session)).not.toContain('/tmp/omp/leaked-nested-source.png');
  });

  it('preserves the outer tool id for direct image-only OMP results', async () => {
    const digest = 'd'.repeat(64);
    const records = [
      JSON.stringify({ type: 'session', version: 3, id: sessionId, cwd: '/tmp/omp' }),
      JSON.stringify({
        type: 'message',
        id: 'direct-tool-image',
        parentId: null,
        message: {
          role: 'toolResult',
          toolCallId: 'tc-direct-image',
          details: { meta: { source: { value: '/tmp/omp/references/001_img01.jpeg' } } },
          content: [{ type: 'image', data: `blob:sha256:${digest}`, mimeType: 'image/jpeg' }],
        },
      }),
    ];
    const session = await parseOmp(readJsonlLines(toStream(records)), sessionId);
    expect(session.turns[0]?.blocks.map((block) => block.type)).toEqual(['tool_result', 'image']);
    expect(session.turns[0]?.blocks[0]).toMatchObject({ text: '', toolUseId: 'tc-direct-image' });
  });
  it('indexes persisted effective prompts without truncating their parts or other custom metadata', async () => {
    const firstPart = `prompt-start-${'x'.repeat(CAPS.prompt)}-prompt-tail`;
    const secondPart = 'second prompt part';
    const promptRecord = JSON.stringify({
      type: 'custom',
      customType: 'omp-system-prompt',
      id: 'prompt-1',
      parentId: null,
      timestamp: '2026-07-19T10:00:01.000Z',
      data: { systemPrompt: [firstPart, secondPart] },
    });
    const records = [
      JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: '2026-07-19T10:00:00.000Z', cwd: '/tmp/omp' }),
      promptRecord,
      JSON.stringify({ type: 'custom', customType: 'unrelated', data: { value: 'skip me' } }),
      JSON.stringify({ type: 'custom', customType: 'omp-system-prompt', data: { systemPrompt: ['valid', 42] } }),
      JSON.stringify({ type: 'custom', customType: 'omp-system-prompt', data: { systemPrompt: [] } }),
      JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-07-19T10:00:02.000Z', message: { role: 'user', content: 'question' } }),
    ];
    const session = await parseOmp(readJsonlLines(toStream(records)), sessionId);

    const promptTurn = session.turns.find((turn) => turn.id === 'prompt-1');
    expect(promptTurn).toMatchObject({ role: 'system', parentId: undefined, onMainPath: true });
    expect(promptTurn?.blocks.map((block) => block.type)).toEqual(['prompt', 'prompt', 'prompt']);
    expect(promptTurn?.blocks.map((block) => block.text ?? '').join('')).toBe(firstPart + secondPart);
    expect(promptTurn?.blocks.every((block) => (block.text?.length ?? 0) <= CAPS.prompt && !block.truncated)).toBe(true);
    expect(new Set(promptTurn?.blocks.map((block) => block.byteStart)).size).toBe(1);
    expect(promptTurn?.blocks[0]).toMatchObject({ byteLen: promptRecord.length + 1 });
    expect(session.stats.skippedLineTypes.custom).toBe(1);
    expect(session.stats.skippedLineTypes['custom.omp-system-prompt.invalid']).toBe(1);
    expect(session.stats.skippedLineTypes['custom.omp-system-prompt.empty']).toBe(1);
    expect(session.turns.filter((turn) => turn.role === 'system')).toHaveLength(1);
  });

  it.each([
    {
      provider: 'OpenAI Responses',
      tools: [{ type: 'function', name: 'bash', description: 'Execute shell commands', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } }],
    },
    {
      provider: 'OpenAI Chat Completions',
      tools: [{ type: 'function', function: { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false }, strict: true } }],
    },
    {
      provider: 'Anthropic',
      tools: [{ name: 'read', description: 'Read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }, eager_input_streaming: true, defer_loading: true }],
    },
    {
      provider: 'Google',
      tools: [{ functionDeclarations: [{ name: 'read', description: 'Read a file', parametersJsonSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }] }],
    },
  ])('preserves $provider tool declarations as prompt content without duplicating provider instructions', async ({ tools }) => {
    const records = [
      JSON.stringify({ type: 'session', version: 3, id: sessionId }),
      JSON.stringify({
        type: 'custom', customType: 'omp-system-prompt', id: 'provider-prompt',
        data: {
          systemPrompt: ['effective prompt'],
          providerContext: {
            tools,
            instructions: 'do not duplicate instructions',
            system: 'do not duplicate system',
            systemInstruction: { parts: [{ text: 'do not duplicate camel case' }] },
            system_instruction: { parts: [{ text: 'do not duplicate snake case' }] },
            messages: [{ role: 'user', content: 'do not index conversation metadata' }],
          },
        },
      }),
    ];
    const session = await parseOmp(readJsonlLines(toStream(records)), sessionId);

    expect(session.turns).toHaveLength(1);
    const turn = session.turns[0]!;
    expect(turn).toMatchObject({ id: 'provider-prompt', role: 'system', onMainPath: true });
    expect(turn.blocks.map((block) => block.type)).toEqual(['prompt', 'prompt']);
    expect(turn.blocks[0]?.text).toBe('effective prompt');
    const declaration = turn.blocks[1]!.text!;
    expect(declaration.slice(0, declaration.indexOf('\n'))).toMatch(/tools/i);
    expect(declaration.slice(declaration.indexOf('\n') + 1)).toBe(JSON.stringify(tools, null, 2));
    expect(JSON.stringify(session)).not.toContain('do not');
  });

  it('retains both provider tool configuration spellings and explicitly empty tools', async () => {
    const toolConfig = { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['read'] } };
    const tool_config = { function_calling_config: { mode: 'NONE' } };
    const records = [
      JSON.stringify({ type: 'session', version: 3, id: sessionId }),
      JSON.stringify({
        type: 'custom', customType: 'omp-system-prompt',
        data: { systemPrompt: ['prompt'], providerContext: { tools: [], toolConfig, tool_config } },
      }),
    ];
    const session = await parseOmp(readJsonlLines(toStream(records)), sessionId);
    const blocks = session.turns[0]!.blocks;

    expect(blocks.map((block) => block.type)).toEqual(['prompt', 'prompt', 'prompt', 'prompt']);
    expect(blocks.slice(1).map((block) => JSON.parse(block.text!.slice(block.text!.indexOf('\n') + 1)))).toEqual([[], toolConfig, tool_config]);
    expect(blocks[2]!.text!.split('\n')[0]).toContain('toolConfig');
    expect(blocks[3]!.text!.split('\n')[0]).toContain('tool_config');
  });

  it('preserves long tool declarations and their byte windows even without system prompt text', async () => {
    const tools = [{ type: 'function', name: 'read', description: `déclaration-${'x'.repeat(CAPS.prompt)}-schema-tail`, parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }];
    const header = JSON.stringify({ type: 'session', version: 3, id: sessionId, cwd: '/tmp/déclarations' });
    const record = JSON.stringify({ type: 'custom', customType: 'omp-system-prompt', id: 'tools-only', data: { systemPrompt: [], providerContext: { tools } } });
    const session = await parseOmp(readJsonlLines(toStream([header, record])), sessionId);
    const turn = session.turns[0]!;

    expect(turn).toMatchObject({ id: 'tools-only', role: 'system' });
    const declaration = turn.blocks.map((block) => block.text).join('');
    expect(declaration.slice(declaration.indexOf('\n') + 1)).toBe(JSON.stringify(tools, null, 2));
    const encoder = new TextEncoder();
    for (const block of turn.blocks) {
      expect(block).toMatchObject({
        type: 'prompt', truncated: false,
        byteStart: encoder.encode(header + '\n').length,
        byteLen: encoder.encode(record + '\n').length,
      });
      expect(block.text!.length).toBeLessThanOrEqual(CAPS.prompt);
    }
    expect(session.stats.skippedLineTypes['custom.omp-system-prompt.empty']).toBeUndefined();
  });

  it('keeps valid prompts when optional provider context is absent or malformed', async () => {
    const contexts = [undefined, null, 'invalid', [], { tools: null, toolConfig: [], tool_config: 'invalid' }, { tools: {}, toolConfig: null }];
    const records = [
      JSON.stringify({ type: 'session', version: 3, id: sessionId }),
      ...contexts.map((providerContext, index) => JSON.stringify({
        type: 'custom', customType: 'omp-system-prompt', id: `prompt-${index}`,
        data: { systemPrompt: [`prompt ${index}`], providerContext },
      })),
      JSON.stringify({
        type: 'custom', customType: 'omp-system-prompt', id: 'mixed-context',
        data: { systemPrompt: ['mixed prompt'], providerContext: { tools: 'invalid', toolConfig: { functionCallingConfig: { mode: 'NONE' } } } },
      }),
    ];
    const session = await parseOmp(readJsonlLines(toStream(records)), sessionId);

    expect(session.turns.slice(0, contexts.length).map((turn) => turn.blocks.map((block) => block.text))).toEqual(contexts.map((_, index) => [`prompt ${index}`]));
    const mixedBlocks = session.turns[contexts.length]!.blocks;
    expect(mixedBlocks[0]?.text).toBe('mixed prompt');
    expect(mixedBlocks.map((block) => block.text).join('')).toContain('"mode": "NONE"');
    expect(mixedBlocks.map((block) => block.text).join('')).not.toContain('invalid');
    expect(session.stats.skippedLineTypes).toEqual({});
  });

  it('does not let prompt metadata rewrite conversation ancestry', async () => {
    const records = [
      JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: '2026-07-19T10:00:00.000Z', cwd: '/tmp/omp' }),
      JSON.stringify({ type: 'message', id: 'u0', parentId: null, timestamp: '2026-07-19T10:00:01.000Z', message: { role: 'user', content: 'root' } }),
      JSON.stringify({ type: 'message', id: 'u1', parentId: 'u0', timestamp: '2026-07-19T10:00:02.000Z', message: { role: 'user', content: 'follow-up' } }),
      JSON.stringify({
        type: 'custom',
        customType: 'omp-system-prompt',
        id: 'u1',
        parentId: null,
        data: { systemPrompt: ['effective prompt'], providerContext: { tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }] } },
      }),
      JSON.stringify({ type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-07-19T10:00:03.000Z', message: { role: 'assistant', content: 'answer' } }),
    ];
    const session = await parseOmp(readJsonlLines(toStream(records)), sessionId);

    expect(session.turns.filter((turn) => turn.role !== 'system').every((turn) => turn.onMainPath)).toBe(true);
    expect(session.turns.find((turn) => turn.role === 'system')?.onMainPath).toBe(true);
  });
  it('keeps conversation ancestry across custom metadata records', async () => {
    const records = [
      JSON.stringify({ type: 'session', version: 3, id: sessionId, cwd: '/tmp/omp' }),
      JSON.stringify({ type: 'message', id: 'u0', parentId: null, message: { role: 'user', content: 'root' } }),
      JSON.stringify({ type: 'custom', id: 'prompt-0', parentId: 'u0', customType: 'omp-system-prompt', data: { systemPrompt: ['prompt'], providerContext: { tools: [] } } }),
      JSON.stringify({ type: 'message', id: 'a0', parentId: 'prompt-0', message: { role: 'assistant', content: 'answer' } }),
      JSON.stringify({ type: 'custom', id: 'tool-start-0', parentId: 'a0', customType: 'tool_execution_start' }),
      JSON.stringify({ type: 'message', id: 'r0', parentId: 'tool-start-0', message: { role: 'toolResult', content: 'result' } }),
      JSON.stringify({ type: 'custom', id: 'tool-start-1', parentId: 'r0', customType: 'tool_execution_start' }),
      JSON.stringify({ type: 'message', id: 'a1', parentId: 'tool-start-1', message: { role: 'assistant', content: 'final answer' } }),
    ];
    const session = await parseOmp(readJsonlLines(toStream(records)), sessionId);

    expect(session.turns.map((turn) => turn.id)).toEqual(['u0', 'prompt-0', 'a0', 'r0', 'a1']);
    expect(session.turns.every((turn) => turn.onMainPath)).toBe(true);
  });


  it('fails open main-path classification after an oversized line', async () => {
    const oversized: JsonlLine = { kind: 'oversized', byteStart: 0, byteLen: MAX_JSONL_LINE_BYTES + 1 };
    const header = JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: '2026-07-19T10:00:00.000Z', cwd: '/tmp/omp' });
    const message = JSON.stringify({
      type: 'message',
      id: 'u1',
      parentId: null,
      timestamp: '2026-07-19T10:00:01.000Z',
      message: { role: 'user', content: 'after oversized' },
    });
    async function* lines(): AsyncGenerator<JsonlLine> {
      yield oversized;
      yield { kind: 'decoded', text: header, byteStart: oversized.byteLen, byteLen: header.length + 1 };
      yield { kind: 'decoded', text: message, byteStart: oversized.byteLen + header.length + 1, byteLen: message.length + 1 };
    }
    const session = await parseOmp(lines(), sessionId);

    expect(session.stats.skippedLineTypes['oversized-line']).toBe(1);
    expect(session.turns).toHaveLength(1);
    expect(session.turns[0]!.onMainPath).toBe(true);
  });

  it('prunes abandoned branches on a clean parent chain', async () => {
    const records = [
      JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: '2026-07-19T10:00:00.000Z', cwd: '/tmp/omp' }),
      JSON.stringify({ type: 'message', id: 'u-root', parentId: null, timestamp: '2026-07-19T10:00:01.000Z', message: { role: 'user', content: 'root' } }),
      JSON.stringify({ type: 'message', id: 'a-abandoned', parentId: 'u-root', timestamp: '2026-07-19T10:00:02.000Z', message: { role: 'assistant', content: 'abandoned' } }),
      JSON.stringify({ type: 'message', id: 'u-active', parentId: 'u-root', timestamp: '2026-07-19T10:00:03.000Z', message: { role: 'user', content: 'active' } }),
      JSON.stringify({ type: 'message', id: 'a-active', parentId: 'u-active', timestamp: '2026-07-19T10:00:04.000Z', message: { role: 'assistant', content: 'active answer' } }),
    ];
    const session = await parseOmp(readJsonlLines(toStream(records)), sessionId);

    expect(session.turns.find((turn) => turn.id === 'a-abandoned')?.onMainPath).toBe(false);
    expect(session.turns.filter((turn) => turn.id !== 'a-abandoned').every((turn) => turn.onMainPath)).toBe(true);
  });

  it('detects main sessions and nested sidecars', () => {
    expect(detect('omp', 'project/2026-07-19T10-00-00-000Z_main123.jsonl')).toMatchObject({
      harness: 'omp',
      sessionId: 'main123',
      kind: 'session',
    });
    expect(detect('omp', 'project/2026-07-19T10-00-00-000Z_main123/agent/foo.jsonl')).toMatchObject({
      harness: 'omp',
      sessionId: 'omp:main123:agent/foo.jsonl',
      parentSessionId: 'main123',
      kind: 'subagent',
    });
  });
});

describe('parseAntigravity', () => {
  const SESSION_ID = '1c8be7ee-bfa4-42b3-844c-13d71a0fca7a';
  const PARENT_ID = 'acddf9c5-82cd-4381-ba1a-cbab335cbe13';
  const CHILD_ID = '4297c3c4-5b32-4681-b021-c05c8457ea35';

  it('detects agy and antigravity transcripts, subagent-meta, history.jsonl, and skips compact siblings', () => {
    expect(
      detect('agy', `brain/${SESSION_ID}/.system_generated/logs/transcript_full.jsonl`, 'amet-wsl'),
    ).toEqual({ harness: 'agy', sessionId: SESSION_ID, kind: 'session' });
    expect(
      detect('antigravity', `brain/${SESSION_ID.toUpperCase()}/.system_generated/logs/transcript_full.jsonl`, 'amet-windows'),
    ).toEqual({ harness: 'antigravity', sessionId: SESSION_ID, kind: 'session' });
    // Compact sibling transcript.jsonl is stored raw as other so it never races canonical selection.
    expect(
      detect('agy', `brain/${SESSION_ID}/.system_generated/logs/transcript.jsonl`, 'amet-wsl'),
    ).toEqual({ harness: 'unknown', kind: 'other' });
    // Redundant chunks are not detected as sessions.
    expect(
      detect('agy', `brain/${SESSION_ID}/.system_generated/logs/chunks/transcript_full/00000000.jsonl`, 'amet-wsl'),
    ).toEqual({ harness: 'unknown', kind: 'other' });
    // Parent-side subagent descriptor leaves sessionId undefined so it never enters chooseCanonical.
    expect(
      detect('agy', `brain/${PARENT_ID}/.system_generated/subagents/${CHILD_ID}.json`, 'amet-windows'),
    ).toEqual({ harness: 'agy', parentSessionId: PARENT_ID, kind: 'subagent-meta' });
    // Store-root history.jsonl maps to a machine-scoped prompt-log; nested scratch/history.jsonl does not.
    expect(detect('agy', 'history.jsonl', 'amet-wsl')).toEqual({
      harness: 'prompt-log',
      kind: 'prompt-log',
      sessionId: 'promptlog:amet-wsl:agy',
    });
    expect(detect('agy', `brain/${SESSION_ID}/scratch/history.jsonl`, 'amet-wsl')).toEqual({
      harness: 'unknown',
      kind: 'other',
    });
  });

  it('parses agy CLI steps, disjoint usage, FIFO tool pairing, recorded timing, checkpoint compaction, and subagent links', async () => {
    const records = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-24T22:10:42Z',
        content:
          '<USER_REQUEST>\ninvestigate gemini neon support\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-24T22:10:43Z',
        model: 'gemini-4-neon-high',
        input_tokens: 10716,
        cache_read_tokens: 0,
        output_tokens: 428,
        thinking: 'Checking files and spawning a subagent.',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: 'ls -la' } },
          { name: 'invoke_subagent', args: { Role: 'Explorer', Prompt: 'Check docs' } },
        ],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-24T22:10:47Z',
        content: 'Created At: 2026-11-24T14:10:47-08:00\nCompleted At: 2026-11-24T14:10:49-08:00\nCommand exited with code 0.\nREADME.md',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-24T22:10:50Z',
        content: `Created At: 2026-11-24T14:10:50-08:00\nCompleted At: 2026-11-24T14:10:51-08:00\nCreated the following subagent:\n{\n  "conversationId": "${CHILD_ID}"\n}`,
      },
      {
        step_index: 4,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-11-24T22:11:00Z',
        input_tokens: 5000,
        cache_read_tokens: 10717,
        output_tokens: 300,
        content: '# Resuming from a compaction\nSummary of progress.',
      },
      {
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-24T22:11:10Z',
        model: 'gemini-4-neon-high',
        input_tokens: 2144,
        cache_read_tokens: 10717,
        output_tokens: 357,
        content: 'Investigation complete.',
      },
      {
        step_index: 6,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'ERROR',
        error: 'invalid ByteOffset',
        created_at: '2026-11-24T22:11:15Z',
        content: 'Created At: 2026-11-24T14:11:15-08:00\nCompleted At: 2026-11-24T14:11:15-08:00\nEncountered error: invalid ByteOffset',
      },
    ].map((r) => JSON.stringify(r));

    const session = await parseAntigravity(readJsonlLines(toStream(records)), SESSION_ID, 'agy');
    expect(session.harness).toBe('agy');
    expect(session.title).toBe('investigate gemini neon support');
    expect(session.primaryModel).toBe('gemini-4-neon-high');
    expect(session.startedAt).toBe('2026-11-24T22:10:42.000Z');
    expect(session.endedAt).toBe('2026-11-24T22:11:15.000Z');
    expect(session.stats.parseErrorLines).toBe(0);
    expect(session.turns).toHaveLength(7);

    // Planner response blocks + tool call pairing
    const planner = session.turns[1]!;
    expect(planner.role).toBe('assistant');
    expect(planner.usage).toEqual({
      model: 'gemini-4-neon-high',
      inputTokens: 10716,
      outputTokens: 428,
      reasoningTokens: undefined,
      cacheReadTokens: 0,
      cacheCreation5mTokens: undefined,
    });
    expect(planner.blocks.map((b) => b.type)).toEqual(['thinking', 'tool_use', 'tool_use']);
    const call0 = planner.blocks[1]!;
    const call1 = planner.blocks[2]!;

    const res0 = session.turns[2]!.blocks[0]!;
    expect(res0.type).toBe('tool_result');
    expect(res0.toolName).toBe('run_command');
    expect(res0.toolCallKey).toBe(call0.toolCallKey);
    expect(res0.timing).toEqual({
      startMs: Date.parse('2026-11-24T14:10:47-08:00'),
      endMs: Date.parse('2026-11-24T14:10:49-08:00'),
    });

    const res1 = session.turns[3]!.blocks[0]!;
    expect(res1.toolName).toBe('invoke_subagent');
    expect(res1.toolCallKey).toBe(call1.toolCallKey);
    expect(res1.subagentSessionId).toBe(CHILD_ID);

    // Checkpoint compaction retains usage and inherits lastModel
    const checkpoint = session.turns[4]!;
    expect(checkpoint.compaction?.kind).toBe('claude-compact');
    expect(checkpoint.usage?.model).toBe('gemini-4-neon-high');
    expect(checkpoint.usage?.cacheReadTokens).toBe(10717);

    // Error tool step sets isError
    expect(session.turns[6]!.isError).toBe(true);
    expect(session.turns[6]!.blocks[0]!.isError).toBe(true);
  });

  it('parses Antigravity App transcripts (without model/usage) and skips CONVERSATION_HISTORY', async () => {
    const records = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-06-18T13:52:34Z',
        content: '<USER_REQUEST>\nremove photo glare\n</USER_REQUEST>',
      },
      { step_index: 1, source: 'SYSTEM', type: 'CONVERSATION_HISTORY', status: 'DONE', created_at: '2026-06-18T13:52:34Z' },
      { step_index: 2, source: 'SYSTEM', type: 'EPHEMERAL_MESSAGE', status: 'DONE', created_at: '2026-06-18T13:52:34Z', content: '<EPHEMERAL_MESSAGE>reminder</EPHEMERAL_MESSAGE>' },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-06-18T13:52:35Z',
        thinking: 'Using generate_image.',
        tool_calls: [{ name: 'generate_image', args: { Prompt: 'remove glare' } }],
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'GENERATE_IMAGE',
        status: 'DONE',
        created_at: '2026-06-18T13:52:40Z',
        content: 'Created At: 2026-06-18T13:52:40Z\nCompleted At: 2026-06-18T13:52:52Z\nGenerated image is saved.',
      },
    ].map((r) => JSON.stringify(r));

    const session = await parseAntigravity(readJsonlLines(toStream(records)), SESSION_ID, 'antigravity');
    expect(session.harness).toBe('antigravity');
    expect(session.primaryModel).toBeUndefined();
    expect(session.stats.skippedLineTypes['CONVERSATION_HISTORY']).toBe(1);
    expect(session.turns.map((t) => t.role)).toEqual(['user', 'system', 'assistant', 'tool']);
    expect(session.turns[3]!.blocks[0]!.toolName).toBe('generate_image');
  });

  it('extracts parent session id from subagent step 0 SYSTEM_MESSAGE but ignores background task senders', async () => {
    const subagentRecords = [
      {
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-11-24T19:28:26Z',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-24T19:28:26Z sender=${PARENT_ID} priority=MESSAGE_PRIORITY_HIGH content=Analyze all review PDFs\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-24T19:28:30Z',
        model: 'gemini-4-carbon-medium',
        content: 'Done analyzing.',
      },
    ].map((r) => JSON.stringify(r));

    const sub = await parseAntigravity(readJsonlLines(toStream(subagentRecords)), CHILD_ID, 'agy');
    expect(sub.parentSessionId).toBe(PARENT_ID);
    expect(sub.parentSessionLink).toBe('linked');
    expect(sub.isSidechain).toBe(true);
    expect(sub.title).toBe('Analyze all review PDFs');

    // Background task notification sender=<uuid>/task-23 must NOT link as parent.
    const bgRecords = [
      {
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-11-24T22:11:38Z',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-24T22:11:23Z sender=${PARENT_ID}/task-23 priority=MESSAGE_PRIORITY_HIGH content=Task finished\n</SYSTEM_MESSAGE>`,
      },
    ].map((r) => JSON.stringify(r));
    const bg = await parseAntigravity(readJsonlLines(toStream(bgRecords)), SESSION_ID, 'agy');
    expect(bg.parentSessionId).toBeUndefined();
    expect(bg.isSidechain).toBe(false);
  });

  it('converts Windows and Linux file:// workspace URIs and parses agy history.jsonl workspace as cwd', async () => {
    expect(workspaceUriToPath('file:///C:/src/entrepreneurship')).toBe('C:/src/entrepreneurship');
    expect(workspaceUriToPath('file:///home/pedro/src/agent-sessions-backup')).toBe('/home/pedro/src/agent-sessions-backup');

    const hist = await parsePromptLog(
      readJsonlLines(
        toStream([
          JSON.stringify({
            display: 'add agy support',
            timestamp: 1795559433258,
            workspace: '/home/pedro/src/agent-sessions-backup',
          }),
        ]),
      ),
      'promptlog:amet-wsl:agy',
    );
    expect(hist.cwd).toBe('/home/pedro/src/agent-sessions-backup');
    expect(hist.turns).toHaveLength(1);
  });
});

describe('parseClaudeCode', () => {
  it('parses turns, skips noise, extracts usage/title, survives malformed lines', async () => {
    const lines = [
      ...ccNoiseLines(),
      ccUserLine({ uuid: 'u1', text: 'hello agent, please summarize the flurbo report' }),
      ccAssistantLine({
        uuid: 'a1',
        parentUuid: 'u1',
        thinking: 'pondering flurbos',
        toolUse: { id: 'toolu_1', name: 'Bash', input: { command: 'cat flurbo.txt' } },
      }),
      ccUserLine({
        uuid: 'u2',
        parentUuid: 'a1',
        toolResult: {
          toolUseId: 'toolu_1',
          content: 'short rendering',
          toolUseResult: { stdout: 'the FULL flurbo contents, much longer than the rendering shown inline' },
        },
      }),
      ccAssistantLine({ uuid: 'a2', parentUuid: 'u2', text: 'The flurbo report says: all good.' }),
    ];
    const s = await parseClaudeCode(readJsonlLines(toStream(lines)), CC_SESSION_ID);

    expect(s.title).toBe('Demo session about parsing');
    expect(s.cwd).toBe('/home/tester/src/demo');
    expect(s.gitBranch).toBe('main');
    expect(s.models).toEqual(['claude-test-1']);
    expect(s.stats.parseErrorLines).toBe(1);
    expect(s.stats.skippedLineTypes['brand-new-unknown-type']).toBe(1);
    expect(s.stats.skippedLineTypes['progress']).toBe(1);

    expect(s.turns).toHaveLength(4);
    expect(s.turns.every((t) => t.onMainPath)).toBe(true);

    const a1 = s.turns[1]!;
    expect(a1.usage?.inputTokens).toBe(11);
    expect(a1.usage?.cacheCreation5mTokens).toBe(30);
    expect(a1.usage?.cacheCreation1hTokens).toBe(3);
    expect(a1.blocks.map((b) => b.type)).toEqual(['thinking', 'tool_use']);
    expect(a1.blocks[1]!.toolName).toBe('Bash');

    // toolUseResult (fuller) beats the truncated in-message rendering.
    const toolResult = s.turns[2]!.blocks.find((b) => b.type === 'tool_result')!;
    expect(toolResult.text).toContain('FULL flurbo contents');
  });
  it('extracts nested Claude tool-result external images while preserving text pairing', async () => {
    const digest = 'b'.repeat(64);
    const line = JSON.stringify({
      type: 'user',
      uuid: 'nested-result',
      parentUuid: null,
      message: {
        role: 'user',
        details: { meta: { source: { value: 'C:\\claude-secret\\001_img01.jpeg' } } },
        content: [{
          type: 'tool_result',
          tool_use_id: 'tool-1',
          details: { toolId: 'metadata-only' },
          content: [
            { type: 'text', text: 'tool output text' },
            { type: 'image', data: `blob:sha256:${digest}`, mimeType: 'image/jpeg', details: { ignoredSourcePath: 'C:\\claude-secret\\leaked-nested-source.jpeg' } },
            { type: 'image', data: 'blob:not-a-digest', mimeType: 'image/jpeg' },
            { type: 'image', data: `blob:sha256:${digest}`, mimeType: 'image/jpeg', details: { meta: { source: { value: '' } } } },
          ],
        }],
      },
    });
    const session = await parseClaudeCode(readJsonlLines(toStream([line])), CC_SESSION_ID);
    const blocks = session.turns[0]!.blocks;
    expect(blocks.map((block) => block.type)).toEqual(['tool_result', 'image', 'image', 'image']);
    expect(blocks[0]).toMatchObject({ type: 'tool_result', text: 'tool output text', toolUseId: 'tool-1' });
    expect(blocks[1]).toMatchObject({ externalAsset: { digest, fileName: '001_img01.jpeg', mediaType: 'image/jpeg' } });
    expect(blocks[2]).toMatchObject({ type: 'image', mediaType: 'image/jpeg' });
    expect(blocks[2]?.externalAsset).toBeUndefined();
    expect(blocks[3]).toMatchObject({ type: 'image', mediaType: 'image/jpeg' });
    expect(JSON.stringify(session)).not.toContain('claude-secret');
    expect(JSON.stringify(session)).not.toContain('leaked-nested-source.jpeg');
  });

  it('marks abandoned branches off the main path', async () => {
    const lines = [
      ccUserLine({ uuid: 'u1', text: 'first question' }),
      ccAssistantLine({ uuid: 'a1', parentUuid: 'u1', text: 'answer one (abandoned)' }),
      ccAssistantLine({ uuid: 'a2', parentUuid: 'u1', text: 'answer two (rewind winner)' }),
    ];
    const s = await parseClaudeCode(readJsonlLines(toStream(lines)), CC_SESSION_ID);
    const byText = (t: string) => s.turns.find((x) => x.blocks.some((b) => b.text?.includes(t)))!;
    expect(byText('abandoned').onMainPath).toBe(false);
    expect(byText('rewind winner').onMainPath).toBe(true);
    expect(byText('first question').onMainPath).toBe(true);
  });

  it('keeps non-branching system turns on the main path (not rewound, not hidden)', async () => {
    const lines = [
      ccUserLine({ uuid: 'u1', text: 'first question' }),
      // A system turn that is NOT linked into the user/assistant parentUuid chain.
      ccSystemLine(CC_SESSION_ID, { uuid: 'sys1', text: 'system reminder, not a branch' }),
      ccAssistantLine({ uuid: 'a1', parentUuid: 'u1', text: 'the answer' }),
    ];
    const s = await parseClaudeCode(readJsonlLines(toStream(lines)), CC_SESSION_ID);
    const system = s.turns.find((t) => t.role === 'system')!;
    expect(system).toBeTruthy();
    // Even though the last-message chain (a1 → u1) never reaches it, it stays main-path.
    expect(system.onMainPath).toBe(true);
    expect(s.turns.every((t) => t.onMainPath)).toBe(true);
  });

  it('keeps main-path intact when the transcript ends with a uuid-bearing empty (dropped) turn', async () => {
    const lines = [
      ccUserLine({ uuid: 'u1', text: 'question one' }),
      ccAssistantLine({ uuid: 'a1', parentUuid: 'u1', text: 'answer one' }),
      // Trailing envelope: has a uuid + parentUuid but empty content, so it yields no blocks and is dropped.
      // The main-path walk must still reach the kept ancestors instead of stranding on the missing tail.
      ccLine(CC_SESSION_ID, { uuid: 'uEmpty', parentUuid: 'a1', role: 'user' }),
    ];
    const s = await parseClaudeCode(readJsonlLines(toStream(lines)), CC_SESSION_ID);
    expect(s.turns.map((t) => t.id)).toEqual(['u1', 'a1']); // empty tail dropped
    expect(s.turns.every((t) => t.onMainPath)).toBe(true); // nothing wrongly hidden
  });

  it('walks main-path ancestry through a skipped uuid-bearing attachment envelope', async () => {
    const lines = [
      ccUserLine({ uuid: 'u1', text: 'question before attachment' }),
      ccAssistantLine({ uuid: 'a1', parentUuid: 'u1', text: 'answer before attachment' }),
      JSON.stringify({ type: 'attachment', uuid: 'att1', parentUuid: 'a1', payload: { kind: 'hook' } }),
      ccUserLine({ uuid: 'u2', parentUuid: 'att1', text: 'question after attachment' }),
      ccAssistantLine({ uuid: 'a2', parentUuid: 'u2', text: 'answer after attachment' }),
    ];

    const s = await parseClaudeCode(readJsonlLines(toStream(lines)), CC_SESSION_ID);

    expect(s.turns.map((turn) => turn.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
    expect(s.turns.every((turn) => turn.onMainPath)).toBe(true);
    expect(s.stats.skippedLineTypes.attachment).toBe(1);
  });

  it('uses compact_boundary logicalParentUuid to keep pre-compaction turns on the main path', async () => {
    const lines = [
      ccUserLine({ uuid: 'u1', text: 'question before compaction' }),
      ccAssistantLine({ uuid: 'a1', parentUuid: 'u1', text: 'answer before compaction' }),
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'compact1',
        parentUuid: null,
        logicalParentUuid: 'a1',
        content: 'Conversation compacted',
      }),
      ccUserLine({ uuid: 'u2', parentUuid: 'compact1', text: 'summary after compaction' }),
      ccAssistantLine({ uuid: 'a2', parentUuid: 'u2', text: 'answer after compaction' }),
    ];

    const s = await parseClaudeCode(readJsonlLines(toStream(lines)), CC_SESSION_ID);

    expect(s.turns.map((turn) => turn.id)).toEqual(['u1', 'a1', 'compact1', 'u2', 'a2']);
    expect(s.turns.find((turn) => turn.id === 'compact1')?.parentId).toBe('a1');
    expect(s.turns.every((turn) => turn.onMainPath)).toBe(true);
  });

  it('crosses attachment and compaction ancestry without reviving an abandoned branch', async () => {
    const lines = [
      ccUserLine({ uuid: 'u1', text: 'shared question' }),
      ccAssistantLine({ uuid: 'a-abandoned', parentUuid: 'u1', text: 'abandoned answer' }),
      ccAssistantLine({ uuid: 'a-winner', parentUuid: 'u1', text: 'winning answer' }),
      JSON.stringify({ type: 'attachment', uuid: 'att1', parentUuid: 'a-winner' }),
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'compact1',
        parentUuid: null,
        logicalParentUuid: 'att1',
        content: 'Conversation compacted',
      }),
      ccUserLine({ uuid: 'u2', parentUuid: 'compact1', text: 'compaction summary' }),
      ccAssistantLine({ uuid: 'a2', parentUuid: 'u2', text: 'continued answer' }),
    ];

    const s = await parseClaudeCode(readJsonlLines(toStream(lines)), CC_SESSION_ID);
    const byId = (id: string) => s.turns.find((turn) => turn.id === id)!;

    expect(byId('a-abandoned').onMainPath).toBe(false);
    expect(['u1', 'a-winner', 'compact1', 'u2', 'a2'].every((id) => byId(id).onMainPath)).toBe(true);
  });

  it('keeps retained turns on the main path when an oversized line makes Claude ancestry incomplete', async () => {
    const before = ccUserLine({ uuid: 'u-before', text: 'question before skipped line' });
    const after = ccAssistantLine({
      uuid: 'a-after',
      parentUuid: 'a-skipped',
      text: 'answer after skipped line',
    });
    const encodedLength = (text: string) => new TextEncoder().encode(text).length;
    const lines = async function* (): AsyncGenerator<JsonlLine> {
      yield { kind: 'decoded', text: before, byteStart: 0, byteLen: encodedLength(before) + 1 };
      const oversizedStart = encodedLength(before) + 1;
      yield {
        kind: 'oversized',
        byteStart: oversizedStart,
        byteLen: MAX_JSONL_LINE_BYTES + 2,
      };
      yield {
        kind: 'decoded',
        text: after,
        byteStart: oversizedStart + MAX_JSONL_LINE_BYTES + 2,
        byteLen: encodedLength(after),
      };
    };

    const s = await parseClaudeCode(lines(), CC_SESSION_ID);

    expect(s.turns.map((turn) => turn.id)).toEqual(['u-before', 'a-after']);
    expect(s.turns.every((turn) => turn.onMainPath)).toBe(true);
    expect(s.stats.skippedLineTypes['oversized-line']).toBe(1);
  });

  it('keeps all turns on the main path when envelopes carry uuids without parentUuid links (flat cloud exports)', async () => {
    const lines = [
      JSON.stringify({ type: 'ai-title', title: 'Cloud session' }),
      JSON.stringify({ type: 'env_manager_log', uuid: 'env-1', timestamp: '2026-11-01T05:41:08Z', data: { content: 'Allocating sandbox' } }),
      JSON.stringify({
        type: 'user',
        uuid: 'cloud-u1',
        timestamp: '2026-11-01T05:41:09Z',
        message: { role: 'user', content: 'First cloud prompt' },
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'init',
        uuid: 'cloud-sys1',
        cwd: '/home/user',
        timestamp: '2026-11-01T05:42:00Z',
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'cloud-a1',
        timestamp: '2026-11-01T05:42:14Z',
        message: { role: 'assistant', model: 'claude-test-1', content: [{ type: 'text', text: 'First cloud answer' }] },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'cloud-u2',
        timestamp: '2026-11-01T05:43:00Z',
        message: { role: 'user', content: 'Follow-up cloud prompt' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'cloud-a2',
        timestamp: '2026-11-01T05:43:10Z',
        message: { role: 'assistant', model: 'claude-test-1', content: [{ type: 'text', text: 'Final cloud answer' }] },
      }),
    ];

    const s = await parseClaudeCode(readJsonlLines(toStream(lines)), CC_SESSION_ID);

    expect(s.title).toBe('Cloud session');
    expect(s.cwd).toBe('/home/user');
    expect(s.turns.map((turn) => turn.id)).toEqual(['cloud-u1', 'cloud-a1', 'cloud-u2', 'cloud-a2']);
    expect(s.turns.every((turn) => turn.onMainPath)).toBe(true);
  });

  it('keeps flat parentless transcripts on the main path even when a compact_boundary carries logicalParentUuid', async () => {
    const lines = [
      JSON.stringify({
        type: 'user',
        uuid: 'flat-u1',
        timestamp: '2026-11-01T05:41:09Z',
        message: { role: 'user', content: 'Before compaction' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'flat-a1',
        timestamp: '2026-11-01T05:42:00Z',
        message: { role: 'assistant', model: 'claude-test-1', content: [{ type: 'text', text: 'Answer before compaction' }] },
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'flat-compact1',
        logicalParentUuid: 'flat-a1',
        content: 'Conversation compacted',
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'flat-u2',
        timestamp: '2026-11-01T05:43:00Z',
        message: { role: 'user', content: 'After compaction' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'flat-a2',
        timestamp: '2026-11-01T05:43:10Z',
        message: { role: 'assistant', model: 'claude-test-1', content: [{ type: 'text', text: 'Answer after compaction' }] },
      }),
    ];

    const s = await parseClaudeCode(readJsonlLines(toStream(lines)), CC_SESSION_ID);

    expect(s.turns.map((turn) => turn.id)).toEqual(['flat-u1', 'flat-a1', 'flat-compact1', 'flat-u2', 'flat-a2']);
    expect(s.turns.every((turn) => turn.onMainPath)).toBe(true);
  });

  it('still classifies a rewind to root when earlier user/assistant turns carry parentUuid links', async () => {
    const lines = [
      ccUserLine({ uuid: 'u1', text: 'original first question' }),
      ccAssistantLine({ uuid: 'a1', parentUuid: 'u1', text: 'original answer' }),
      ccUserLine({ uuid: 'u2', parentUuid: null, text: 'replacement root question' }),
    ];

    const s = await parseClaudeCode(readJsonlLines(toStream(lines)), CC_SESSION_ID);
    const byId = (id: string) => s.turns.find((turn) => turn.id === id)!;

    expect(byId('u1').onMainPath).toBe(false);
    expect(byId('a1').onMainPath).toBe(false);
    expect(byId('u2').onMainPath).toBe(true);
  });

  it('classifies a root-only rewind and attachment-linked root rewind when parentUuid is explicit null', async () => {
    const rootOnly = await parseClaudeCode(
      readJsonlLines(
        toStream([
          ccUserLine({ uuid: 'u1', parentUuid: null, text: 'abandoned first prompt' }),
          ccUserLine({ uuid: 'u2', parentUuid: null, text: 'winning root prompt' }),
        ]),
      ),
      CC_SESSION_ID,
    );
    expect(rootOnly.turns.find((turn) => turn.id === 'u1')?.onMainPath).toBe(false);
    expect(rootOnly.turns.find((turn) => turn.id === 'u2')?.onMainPath).toBe(true);

    const withAttachment = await parseClaudeCode(
      readJsonlLines(
        toStream([
          ccUserLine({ uuid: 'u1', parentUuid: null, text: 'abandoned first prompt' }),
          JSON.stringify({ type: 'attachment', uuid: 'att1', parentUuid: 'u1', payload: { kind: 'hook' } }),
          ccUserLine({ uuid: 'u2', parentUuid: null, text: 'winning root prompt' }),
        ]),
      ),
      CC_SESSION_ID,
    );
    expect(withAttachment.turns.find((turn) => turn.id === 'u1')?.onMainPath).toBe(false);
    expect(withAttachment.turns.find((turn) => turn.id === 'u2')?.onMainPath).toBe(true);
  });

  it('preserves cloud prefix and classifies local rewinds in hybrid unlinked-then-linked transcripts', async () => {
    const lines = [
      JSON.stringify({
        type: 'user',
        uuid: 'cloud-u1',
        timestamp: '2026-11-01T05:41:09Z',
        message: { role: 'user', content: 'Cloud turn 1' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'cloud-a1',
        timestamp: '2026-11-01T05:41:10Z',
        message: { role: 'assistant', model: 'claude-test-1', content: [{ type: 'text', text: 'Cloud reply 1' }] },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'cloud-u2',
        timestamp: '2026-11-01T05:42:00Z',
        message: { role: 'user', content: 'Cloud turn 2' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'cloud-a2',
        timestamp: '2026-11-01T05:42:10Z',
        message: { role: 'assistant', model: 'claude-test-1', content: [{ type: 'text', text: 'Cloud reply 2' }] },
      }),
      ccUserLine({ uuid: 'local-u3', parentUuid: 'cloud-a2', text: 'Local resumed prompt' }),
      ccAssistantLine({ uuid: 'local-a3-abandoned', parentUuid: 'local-u3', text: 'Abandoned local reply' }),
      ccAssistantLine({ uuid: 'local-a3-winner', parentUuid: 'local-u3', text: 'Winning local reply' }),
    ];

    const s = await parseClaudeCode(readJsonlLines(toStream(lines)), CC_SESSION_ID);
    const byId = (id: string) => s.turns.find((turn) => turn.id === id)!;

    expect(['cloud-u1', 'cloud-a1', 'cloud-u2', 'cloud-a2', 'local-u3', 'local-a3-winner'].every((id) => byId(id).onMainPath)).toBe(true);
    expect(byId('local-a3-abandoned').onMainPath).toBe(false);
  });

  it('fails open for earlier linked turns when the transcript ends at an unlinked envelope', async () => {
    const lines = [
      ccUserLine({ uuid: 'local-u1', parentUuid: null, text: 'Local start prompt' }),
      ccAssistantLine({ uuid: 'local-a1', parentUuid: 'local-u1', text: 'Local start reply' }),
      JSON.stringify({
        type: 'user',
        uuid: 'cloud-u2',
        timestamp: '2026-11-01T05:43:00Z',
        message: { role: 'user', content: 'Unlinked continuation' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'cloud-a2',
        timestamp: '2026-11-01T05:43:10Z',
        message: { role: 'assistant', model: 'claude-test-1', content: [{ type: 'text', text: 'Unlinked reply' }] },
      }),
    ];

    const s = await parseClaudeCode(readJsonlLines(toStream(lines)), CC_SESSION_ID);
    expect(s.turns.map((turn) => turn.id)).toEqual(['local-u1', 'local-a1', 'cloud-u2', 'cloud-a2']);
    expect(s.turns.every((turn) => turn.onMainPath)).toBe(true);
  });

  it('keeps flat turns on the main path when a stray envelope has a dangling parentUuid', async () => {
    const lines = [
      JSON.stringify({
        type: 'user',
        uuid: 'flat-u1',
        timestamp: '2026-11-01T05:41:09Z',
        message: { role: 'user', content: 'Flat start' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'stray-a1',
        parentUuid: 'missing-external-parent',
        timestamp: '2026-11-01T05:42:00Z',
        message: { role: 'assistant', model: 'claude-test-1', content: [{ type: 'text', text: 'Stray linked reply' }] },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'flat-u2',
        timestamp: '2026-11-01T05:43:00Z',
        message: { role: 'user', content: 'Flat end' },
      }),
    ];

    const s = await parseClaudeCode(readJsonlLines(toStream(lines)), CC_SESSION_ID);
    expect(s.turns.map((turn) => turn.id)).toEqual(['flat-u1', 'stray-a1', 'flat-u2']);
    expect(s.turns.every((turn) => turn.onMainPath)).toBe(true);
  });

  it('caps oversized blocks and flags truncation', async () => {
    const huge = 'z'.repeat(40_000);
    const lines = [ccUserLine({ uuid: 'u1', text: huge })];
    const s = await parseClaudeCode(readJsonlLines(toStream(lines)), CC_SESSION_ID);
    const block = s.turns[0]!.blocks[0]!;
    expect(block.text!.length).toBe(16 * 1024);
    expect(block.truncated).toBe(true);
  });

  it('preserves a message whose content is ONLY an unrecognized block type instead of dropping the turn (regression: server_tool_use etc. yielded nothing, so the blockless turn vanished from sessions + FTS)', async () => {
    const line = JSON.stringify({
      parentUuid: null,
      isSidechain: false,
      cwd: '/home/tester/src/demo',
      sessionId: CC_SESSION_ID,
      version: '2.1.99',
      gitBranch: 'main',
      type: 'assistant',
      requestId: 'req_unknown_block',
      message: {
        id: 'msg_unknown_block',
        role: 'assistant',
        model: 'claude-test-1',
        content: [{ type: 'server_tool_use', id: 'stu_1', name: 'web_search', input: { query: 'flurbo' } }],
      },
      uuid: 'unknown-block-a1',
      timestamp: '2026-07-01T10:00:05.000Z',
    });

    const s = await parseClaudeCode(readJsonlLines(toStream([line])), CC_SESSION_ID);
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]!.blocks).toHaveLength(1);
    expect(s.turns[0]!.blocks[0]!.type).toBe('text');
    expect(s.turns[0]!.blocks[0]!.text).toContain('server_tool_use');
    expect(s.turns[0]!.blocks[0]!.text).toContain('web_search');
    expect(s.stats.skippedLineTypes['content:server_tool_use']).toBe(1);
  });
});

describe('parseCodex', () => {
  it('indexes text and sheets in a 14.4 MB Codex prompt without changing other harness caps or later offsets', async () => {
    const meta = JSON.stringify({ timestamp: '2026-09-25T22:37:40Z', type: 'session_meta', payload: { cwd: '/synthetic' } });
    const imageUrl = `data:image/png;base64,${'A'.repeat(720_000)}`;
    const input = JSON.stringify({
      timestamp: '2026-09-25T22:37:41Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          ...Array.from({ length: 20 }, () => ({ type: 'input_image', image_url: imageUrl, detail: 'high' })),
          ...Array.from({ length: 41 }, (_, i) => ({ type: 'input_text', text: i === 40 ? 'drawing instruction sentinel cobaltgear' : `drawing note ${i}` })),
        ],
      },
    });
    const reply = JSON.stringify({
      timestamp: '2026-09-25T22:37:42Z',
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'final drawing answer' }] },
    });
    const body = new TextEncoder().encode(`${meta}\n${input}\n${reply}\n`);
    expect(new TextEncoder().encode(input).length).toBeGreaterThan(MAX_JSONL_LINE_BYTES);
    expect(new TextEncoder().encode(input).length).toBeLessThan(MAX_CODEX_JSONL_LINE_BYTES);

    const session = await parseObject('codex', CODEX_SESSION_ID, { body: streamBytes(body) } as R2ObjectBody);
    const inputOffset = new TextEncoder().encode(meta).length + 1;
    const replyOffset = inputOffset + new TextEncoder().encode(input).length + 1;
    expect(session.stats).toMatchObject({ lines: 3, parseErrorLines: 0 });
    expect(session.turns.map((turn) => turn.role)).toEqual(['user', 'assistant']);
    expect(session.turns[0]!.blocks.map((block) => block.type)).toEqual([...Array(20).fill('image'), 'text']);
    expect(session.turns[0]!.blocks.slice(0, 20).every((block) => block.mediaType === 'image/png')).toBe(true);
    expect(session.turns[0]!.blocks.every((block) => block.byteStart === inputOffset && block.byteLen === replyOffset - inputOffset)).toBe(true);
    const images = session.turns[0]!.blocks.slice(0, 20);
    expect(images.every((block) => block.mediaByteLen === 720_000 &&
      block.mediaByteStart !== undefined && block.mediaByteStart >= inputOffset &&
      block.mediaByteStart + block.mediaByteLen <= replyOffset)).toBe(true);
    expect(images.every((block, i) => i === 0 ||
      block.mediaByteStart! > images[i - 1]!.mediaByteStart! + images[i - 1]!.mediaByteLen!)).toBe(true);
    for (const block of [images[0]!, images[10]!, images[19]!]) {
      expect(new TextDecoder().decode(body.subarray(block.mediaByteStart!, block.mediaByteStart! + block.mediaByteLen!)))
        .toBe('A'.repeat(720_000));
    }
    expect(session.turns[0]!.blocks[20]!.text).toContain('drawing instruction sentinel cobaltgear');
    expect(session.turns[0]!.blocks[20]!.text).not.toContain('data:image/');
    expect(session.turns[1]!.blocks[0]).toMatchObject({ type: 'text', text: 'final drawing answer', byteStart: replyOffset, byteLen: body.length - replyOffset });

    // The same bytes stay too large for every other JSONL harness; the skipped span still
    // includes its newline and does not shift the following decoded response.
    const defaultLines: JsonlLine[] = [];
    for await (const line of readJsonlLines(streamBytes(body), 0, jsonlLineLimit('claude-code'))) defaultLines.push(line);
    expect(defaultLines[1]).toEqual({ kind: 'oversized', byteStart: inputOffset, byteLen: replyOffset - inputOffset });
    expect(defaultLines[2]).toMatchObject({ kind: 'decoded', byteStart: replyOffset, byteLen: body.length - replyOffset });
  });

  it('strips only Codex input_text wrappers, keeps interleaved image ranges exact after UTF-8, and dedupes either event_msg order', async () => {
    const prompt = 'À drawing 🛠\nMiddle note\nFinal instruction';
    const event = JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: prompt } });
    const image1 = 'data:image/png;base64,aGVsbG8=';
    const image2 = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';
    const response = JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message', role: 'user',
        content: [
          { type: 'input_text', text: '<image name=[Image #1] path="C:/drawings/first image.png">\r\n</image>\n\nÀ drawing 🛠' },
          { type: 'input_image', image_url: image1 },
          { type: 'input_text', text: 'Middle note' },
          { type: 'input_image', image_url: 'data:image/svg+xml;base64,PHN2Zz4=' },
          { type: 'input_image', image_url: 'data:image/png;base64,%%%%' },
          { type: 'input_image', image_url: image2 },
          { type: 'input_text', text: 'Final instruction' },
        ],
      },
    }).replaceAll('"image_url":', '"image_url" : ');
    const encoder = new TextEncoder();
    for (const lines of [[event, response], [response, event]]) {
      const source = encoder.encode(lines.join('\n') + '\n');
      const session = await parseCodex(readJsonlLines(streamBytes(source), 0, jsonlLineLimit('codex')), CODEX_SESSION_ID);
      expect(session.title).toBe(prompt);
      expect(session.turns).toHaveLength(1);
      const blocks = session.turns[0]!.blocks;
      const expected = lines[0] === event
        ? [['text', prompt], ['image', undefined], ['image', undefined]]
        : [
          ['text', 'À drawing 🛠'], ['image', undefined], ['text', 'Middle note'],
          ['image', undefined], ['text', 'Final instruction'],
        ];
      expect(blocks.map((block) => [block.type, block.text])).toEqual(expected);
      if (lines[0] === event) {
        expect(blocks[0]!.byteStart).toBe(0);
        expect(blocks.slice(1).every((block) => block.byteStart === encoder.encode(event).length + 1)).toBe(true);
      }
      const images = blocks.filter((block) => block.type === 'image');
      for (const [block, image] of [[images[0]!, image1], [images[1]!, image2]] as const) {
        const payload = image.slice(image.indexOf(',') + 1);
        expect(block.mediaByteLen).toBe(payload.length);
        expect(new TextDecoder().decode(source.subarray(block.mediaByteStart!, block.mediaByteStart! + block.mediaByteLen!)))
          .toBe(payload);
      }
    }
  });

  it('drops separate image wrapper items from the Windows rollout shape without losing the prompt', async () => {
    const prompt = 'Inspect both sheets — precisão matters';
    const response = JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message', role: 'user',
        content: [
          { type: 'input_text', text: '<image name=[Image #1] path="C:\\src\\sheet-1.png">' },
          { type: 'input_image', image_url: 'data:image/png;base64,aGVsbG8=' },
          { type: 'input_text', text: '</image>' },
          { type: 'input_text', text: '<image name=[Image #2] path="C:\\src\\sheet-2.png">' },
          { type: 'input_image', image_url: 'data:image/png;base64,d29ybGQ=' },
          { type: 'input_text', text: '</image>' },
          { type: 'input_text', text: prompt },
        ],
      },
    });
    const event = JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: prompt } });
    for (const lines of [[event, response], [response, event]]) {
      const session = await parseCodex(readJsonlLines(streamBytes(new TextEncoder().encode(lines.join('\n') + '\n'))), CODEX_SESSION_ID);
      expect(session.turns).toHaveLength(1);
      expect(session.title).toBe(prompt);
      expect(session.turns[0]!.blocks.map((block) => [block.type, block.text])).toEqual(
        lines[0] === event
          ? [['text', prompt], ['image', undefined], ['image', undefined]]
          : [['image', undefined], ['image', undefined], ['text', prompt]],
      );
    }
  });

  it('keeps quoted image wrappers in text-only messages and still pairs their event twins', async () => {
    const quoted = '<image name=[Image #7] path="example.png">\n</image>\nLiteral wrapper stays quoted';
    const event = JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: quoted } });
    const response = JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: quoted }] },
    });
    for (const records of [[event, response], [response, event]]) {
      const session = await parseCodex(readJsonlLines(toStream(records)), CODEX_SESSION_ID);
      expect(session.title).toBe(quoted.slice(0, 120));
      expect(session.turns.flatMap((turn) => turn.blocks.map((block) => block.text))).toEqual([quoted]);
    }
  });

  it('anchors event-first image twins to the event record when reparsing its byte window', async () => {
    const event = JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Look at this sheet' } });
    const response = JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [
        { type: 'input_text', text: 'Look at this sheet' },
        { type: 'input_image', image_url: 'data:image/png;base64,aGVsbG8=' },
      ] },
    });
    const prefix = JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'Earlier page' } });
    const encoder = new TextEncoder();
    const source = encoder.encode(`${prefix}\n${event}\n${response}\n`);
    const first = encoder.encode(prefix).length + 1;
    const second = first + encoder.encode(event).length + 1;
    const full = await parseCodex(readJsonlLines(streamBytes(source)), CODEX_SESSION_ID);
    const ranged = await parseCodex(readJsonlLines(streamBytes(source.subarray(first)), first), CODEX_SESSION_ID);
    expect(full.turns[1]!.blocks.map((block) => [block.type, block.byteStart])).toEqual([
      ['text', first], ['image', second],
    ]);
    expect(ranged.turns[0]!.blocks).toEqual(full.turns[1]!.blocks);
    expect(full.turns[1]!.blocks[0]!.text).toBe('Look at this sheet');
  });

  it('uses only parsed last duplicate payload, content and image_url fields for source media bytes', async () => {
    const old = 'data:image/png;base64,QUFBQQ==';
    const current = 'data:image/png;base64,QkJCQg==';
    const image = (uri: string): string => `{"type":"input_image","image_url":"${uri}"}`;
    const content = (uri: string): string => `{"type":"message","role":"user","content":[${image(uri)}]}`;
    const rawLines = [
      `{"type":"response_item","payload":${content(old)},"payload":${content(current)}}`,
      `{"type":"response_item","payload":{"type":"message","role":"user","content":[${image(old)}],"content":[${image(current)}]}}`,
      `{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_image","image_url":"${old}","image_url":"${current}"}]}}`,
      `{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_image","image_url":"${old}","image\\u005furl":"${current}"}]}}`,
    ];
    for (const raw of rawLines) {
      const body = new TextEncoder().encode(`{"hint":"ð 🚀"}\n${raw}\n`);
      const session = await parseCodex(readJsonlLines(streamBytes(body)), CODEX_SESSION_ID);
      expect(session.turns).toHaveLength(1);
      const block = session.turns[0]!.blocks[0]!;
      expect(block.type).toBe('image');
      expect(new TextDecoder().decode(body.subarray(block.mediaByteStart!, block.mediaByteStart! + block.mediaByteLen!)))
        .toBe('QkJCQg==');
      expect(block.mediaByteStart).toBeGreaterThan(body.indexOf(0x0a));
    }
  });

  it('fails closed when the parsed last image_url is malformed or JSON-escaped', async () => {
    const valid = 'data:image/png;base64,aGVsbG8=';
    const content = (trailing: string): string =>
      `{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"keep this"},` +
      `{"type":"input_image","image_url":"${valid}","image_url":${trailing}}]}}`;
    for (const raw of [content('"data:image/png;base64,%%%%"'), content('"data:image/png;base64,aGVsbG8\\u003d"'), content('null')]) {
      for (const mode of ['index', 'render'] as const) {
        const session = await parseCodex(readJsonlLines(toStream([raw])), CODEX_SESSION_ID, mode);
        expect(session.turns[0]!.blocks.map((block) => [block.type, block.text])).toEqual([['text', 'keep this']]);
      }
    }
  });

  it('renders validated images without calculating source media ranges', async () => {
    const raw = JSON.stringify({ type: 'response_item', payload: {
      type: 'message', role: 'user', content: [
        { type: 'input_image', image_url: 'data:image/png;base64,aGVsbG8=' },
        { type: 'input_image', image_url: 'data:image/png;base64,%%%%' },
      ],
    } });
    const source = new TextEncoder().encode(`${raw}\n`);
    const indexed = await parseCodex(readJsonlLines(streamBytes(source)), CODEX_SESSION_ID);
    const rendered = await parseCodex(readJsonlLines(streamBytes(source)), CODEX_SESSION_ID, 'render');
    expect(rendered.turns[0]!.blocks.map((block) => [block.type, block.mediaType, block.byteStart]))
      .toEqual(indexed.turns[0]!.blocks.map((block) => [block.type, block.mediaType, block.byteStart]));
    expect(rendered.turns[0]!.blocks[0]!.mediaByteStart).toBeUndefined();
    expect(indexed.turns[0]!.blocks[0]!.mediaByteStart).toBeGreaterThan(0);
  });

  it('skips records above the Codex-specific bound and resumes at the next line', async () => {
    const body = new Uint8Array(MAX_CODEX_JSONL_LINE_BYTES + 1 + '\n{"after":true}\n'.length);
    body.fill(0x41, 0, MAX_CODEX_JSONL_LINE_BYTES + 1);
    body.set(new TextEncoder().encode('\n{"after":true}\n'), MAX_CODEX_JSONL_LINE_BYTES + 1);
    const out: JsonlLine[] = [];
    for await (const line of readJsonlLines(streamBytes(body), 0, jsonlLineLimit('codex'))) out.push(line);
    expect(out).toEqual([
      { kind: 'oversized', byteStart: 0, byteLen: MAX_CODEX_JSONL_LINE_BYTES + 2 },
      { kind: 'decoded', text: '{"after":true}', byteStart: MAX_CODEX_JSONL_LINE_BYTES + 2, byteLen: 15 },
    ]);
  });

  it('groups turns, folds token_count into usage, dedupes agent_message, marks compaction', async () => {
    const s = await parseCodex(readJsonlLines(toStream(codexLines())), CODEX_SESSION_ID);

    expect(s.cwd).toBe('/home/tester/src/demo');
    expect(s.repoUrl).toBe('https://github.com/tester/demo');
    expect(s.gitBranch).toBe('main');
    expect(s.models).toEqual(['gpt-test-2']);
    expect(s.title).toBe('please fix the flaky widget test');
    expect(s.stats.skippedLineTypes['inter_agent_communication_metadata']).toBe(1);

    const roles = s.turns.map((t) => t.role);
    // user → assistant (thinking+tool_use) → tool (result) → assistant (text) → compaction marker
    expect(roles).toEqual(['user', 'assistant', 'tool', 'assistant', 'system']);
    expect(s.turns[0]!.id).toMatch(
      /^user:t1:at:2026-07-02T09:00:02\.000Z:payload:\d+:[0-9a-f]+:offset:\d+$/,
    );
    expect(s.turns[1]!.id).toBe('assistant:t2:id:rs_1');
    expect(s.turns[2]!.id).toBe('tool:t2:call:call_1');
    expect(s.turns[3]!.id).toMatch(
      /^assistant:t2:at:2026-07-02T09:00:06\.000Z:payload:\d+:[0-9a-f]+:offset:\d+$/,
    );
    expect(s.turns[4]!.id).toBeUndefined();

    const assistant = s.turns[1]!;
    expect(assistant.blocks.map((b) => b.type)).toEqual(['thinking', 'tool_use']);
    expect(assistant.blocks[0]!.text).toContain('Considering the widget');

    // token_count landed on the last assistant turn; reasoning tokens split out.
    const finalAssistant = s.turns[3]!;
    expect(finalAssistant.usage?.inputTokens).toBe(900);
    expect(finalAssistant.usage?.reasoningTokens).toBe(20);
    expect(finalAssistant.usage?.cacheReadTokens).toBe(500);

    // response_item-derived turns carry the envelope's own timestamp (regression: these used
    // to always land as undefined, so consumer.ts wrote NULL into usage.ts / blocks.ts and
    // usage day-grouping broke for every codex session).
    expect(s.turns.map((t) => t.ts)).toEqual([
      '2026-07-02T09:00:02.000Z', // user message
      '2026-07-02T09:00:03.000Z', // reasoning opens the assistant turn
      '2026-07-02T09:00:05.000Z', // function_call_output opens the tool turn
      '2026-07-02T09:00:06.000Z', // assistant message opens the final assistant turn
      '2026-07-02T09:00:09.000Z', // compaction marker
    ]);
    // The usage row consumer.ts writes for this turn uses turn.ts — now non-null.
    expect(finalAssistant.ts).toBe('2026-07-02T09:00:06.000Z');

    // The duplicate event_msg/agent_message must NOT create a second text block.
    const assistantTexts = s.turns.filter((t) => t.role === 'assistant').flatMap((t) => t.blocks.filter((b) => b.type === 'text'));
    expect(assistantTexts).toHaveLength(1);

    expect(s.turns[4]!.compaction?.kind).toBe('codex-window');
  });

  it('links a Codex fork to its root while preserving the child rollout identity', async () => {
    const childSessionId = '019f0000-0000-7000-8000-000000000abd';
    const rootMeta = {
      timestamp: '2026-07-02T09:00:00.000Z',
      type: 'session_meta',
      payload: {
        session_id: CODEX_SESSION_ID,
        id: childSessionId,
        forked_from_id: CODEX_SESSION_ID,
        parent_thread_id: CODEX_SESSION_ID,
        thread_source: 'subagent',
      },
    };

    const session = await parseCodex(readJsonlLines(toStream([JSON.stringify(rootMeta)])), childSessionId);

    expect(session.id).toBe(childSessionId);
    expect(session.parentSessionId).toBe(CODEX_SESSION_ID);
    expect(session.parentSessionLink).toBe('linked');
    expect(session.isSidechain).toBe(true);
  });

  it('does not classify an interactive Codex fork as a subagent', async () => {
    const forkSessionId = '019f0000-0000-7000-8000-000000000abe';
    const forkMeta = {
      timestamp: '2026-07-02T09:00:00.000Z',
      type: 'session_meta',
      payload: {
        session_id: CODEX_SESSION_ID,
        id: forkSessionId,
        forked_from_id: CODEX_SESSION_ID,
        parent_thread_id: CODEX_SESSION_ID,
        thread_source: 'user',
        source: 'cli',
      },
    };

    const session = await parseCodex(readJsonlLines(toStream([JSON.stringify(forkMeta)])), forkSessionId);
    expect(session.parentSessionId).toBeUndefined();
    expect(session.parentSessionLink).toBe('none');
    expect(session.isSidechain).toBe(false);
  });

  it('keeps Codex source identities stable when parsing a later byte-range page', async () => {
    const records = [
      {
        timestamp: '2026-07-10T10:00:00.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'same assistant text' }],
          internal_chat_message_metadata_passthrough: { turn_id: 't1' },
        },
      },
      {
        timestamp: '2026-07-10T10:00:01.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call-page',
          output: 'tool result at the boundary',
          internal_chat_message_metadata_passthrough: { turn_id: 't1' },
        },
      },
      {
        timestamp: '2026-07-10T10:00:00.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'same assistant text' }],
          internal_chat_message_metadata_passthrough: { turn_id: 't1' },
        },
      },
    ].map((record) => JSON.stringify(record));
    const full = await parseCodex(readJsonlLines(toStream(records)), CODEX_SESSION_ID);
    const rangeOffset = records[0]!.length + records[1]!.length + 2;
    const ranged = await parseCodex(
      readJsonlLines(toStream(records.slice(2)), rangeOffset),
      CODEX_SESSION_ID,
    );

    expect(full.turns[2]!.id).toBe(ranged.turns[0]!.id);
    expect(full.turns[2]!.id).not.toBe(full.turns[0]!.id);
  });

  it('groups source turns identically when token_count opens a blockless page-boundary turn', async () => {
    const records = [
      {
        timestamp: '2026-07-10T11:00:00.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 10, output_tokens: 2 } },
        },
      },
      {
        timestamp: '2026-07-10T11:00:01.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'first source turn' }],
          internal_chat_message_metadata_passthrough: { turn_id: 'page-t1' },
        },
      },
      {
        timestamp: '2026-07-10T11:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'second source turn' }],
          internal_chat_message_metadata_passthrough: { turn_id: 'page-t2' },
        },
      },
    ].map((record) => JSON.stringify(record));
    const full = await parseCodex(readJsonlLines(toStream(records)), CODEX_SESSION_ID);
    const rangeOffset = records[0]!.length + 1;
    const ranged = await parseCodex(
      readJsonlLines(toStream(records.slice(1)), rangeOffset),
      CODEX_SESSION_ID,
    );

    expect(full.turns).toHaveLength(2);
    expect(full.turns.map((turn) => turn.id)).toEqual(ranged.turns.map((turn) => turn.id));
    expect(full.turns.map((turn) => turn.blocks[0]?.text)).toEqual(
      ranged.turns.map((turn) => turn.blocks[0]?.text),
    );
  });

  it('keeps a usage-only turn when token_count is the only billable event before EOF (regression: flush dropped 0-block turns even with usage set)', async () => {
    const lines = [
      { timestamp: '2026-07-03T10:00:00.000Z', type: 'session_meta', payload: { session_id: CODEX_SESSION_ID, cwd: '/x' } },
      { timestamp: '2026-07-03T10:00:01.000Z', type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-test-3' } },
      {
        timestamp: '2026-07-03T10:00:02.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 42, output_tokens: 7, reasoning_output_tokens: 3, cached_input_tokens: 1 },
          },
        },
      },
    ].map((o) => JSON.stringify(o));

    const s = await parseCodex(readJsonlLines(toStream(lines)), CODEX_SESSION_ID);
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]!.blocks).toHaveLength(0);
    expect(s.turns[0]!.usage?.inputTokens).toBe(42);
    expect(s.turns[0]!.usage?.reasoningTokens).toBe(3);
    expect(s.turns[0]!.usage?.cacheReadTokens).toBe(1);
  });

  it('indexes distinct event_msg messages sharing a long prefix, not just their prefix (regression: prefix-only key dropped distinct pasted-log messages)', async () => {
    const sharedPrefix = 'A'.repeat(300); // longer than the old 256-char prefix key
    const firstText = `${sharedPrefix} first-tail`;
    const secondText = `${sharedPrefix} second-tail-DIFFERENT`;
    const lines = [
      { timestamp: '2026-07-04T10:00:00.000Z', type: 'session_meta', payload: { session_id: CODEX_SESSION_ID, cwd: '/x' } },
      { timestamp: '2026-07-04T10:00:01.000Z', type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-test-4' } },
      { timestamp: '2026-07-04T10:00:02.000Z', type: 'event_msg', payload: { type: 'agent_message', message: firstText } },
      { timestamp: '2026-07-04T10:00:03.000Z', type: 'event_msg', payload: { type: 'agent_message', message: secondText } },
    ].map((o) => JSON.stringify(o));

    const s = await parseCodex(readJsonlLines(toStream(lines)), CODEX_SESSION_ID);
    const texts = s.turns.flatMap((t) => t.blocks.filter((b) => b.type === 'text').map((b) => b.text));
    expect(texts).toHaveLength(2);
    expect(texts).toContain(firstText);
    expect(texts).toContain(secondText);
  });

  it('does NOT dedupe a genuine same-text repeat within the SAME wire representation (regression: session-global dedupe dropped repeated user/assistant text like "continue" or "ok")', async () => {
    const text = 'continue';
    const lines = [
      { timestamp: '2026-07-06T10:00:00.000Z', type: 'session_meta', payload: { session_id: CODEX_SESSION_ID, cwd: '/x' } },
      { timestamp: '2026-07-06T10:00:01.000Z', type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-test-6' } },
      {
        timestamp: '2026-07-06T10:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text }],
          internal_chat_message_metadata_passthrough: { turn_id: 't1' },
        },
      },
      {
        timestamp: '2026-07-06T10:00:03.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'on it' }],
          internal_chat_message_metadata_passthrough: { turn_id: 't1' },
        },
      },
      {
        timestamp: '2026-07-06T10:00:04.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text }],
          internal_chat_message_metadata_passthrough: { turn_id: 't2' },
        },
      },
    ].map((o) => JSON.stringify(o));

    const s = await parseCodex(readJsonlLines(toStream(lines)), CODEX_SESSION_ID);
    const userTexts = s.turns.filter((t) => t.role === 'user').flatMap((t) => t.blocks.map((b) => b.text));
    expect(userTexts).toEqual([text, text]);
  });

  it('an unpaired message does not survive past its own turn to wrongly consume a later, unrelated repeat (regression: session-wide pending counters let a later event_msg "continue" get silently eaten by an unpaired response_item "continue" from an earlier turn)', async () => {
    const text = 'continue';
    const lines = [
      { timestamp: '2026-07-09T10:00:00.000Z', type: 'session_meta', payload: { session_id: CODEX_SESSION_ID, cwd: '/x' } },
      { timestamp: '2026-07-09T10:00:01.000Z', type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-test-9' } },
      // Turn 1: response_item 'continue' with NO event_msg pair — this occurrence is left
      // permanently unpaired.
      {
        timestamp: '2026-07-09T10:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text }],
          internal_chat_message_metadata_passthrough: { turn_id: 't1' },
        },
      },
      // The assistant's reply closes turn 1 (role change flushes it).
      {
        timestamp: '2026-07-09T10:00:03.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'on it' }],
          internal_chat_message_metadata_passthrough: { turn_id: 't1' },
        },
      },
      // A later, unrelated turn: the user says "continue" again, this time only as event_msg —
      // it must be indexed, not silently consumed by the stale unpaired occurrence from turn 1.
      { timestamp: '2026-07-09T10:00:04.000Z', type: 'event_msg', payload: { type: 'user_message', message: text } },
    ].map((o) => JSON.stringify(o));

    const s = await parseCodex(readJsonlLines(toStream(lines)), CODEX_SESSION_ID);
    const userTexts = s.turns.filter((t) => t.role === 'user').flatMap((t) => t.blocks.map((b) => b.text));
    expect(userTexts).toEqual([text, text]);
  });

  it('dedupes an event_msg/response_item representation pair but still indexes a genuine third repeat (regression: pairing must consume exactly the duplicate wire form, not every subsequent equal string)', async () => {
    const text = 'the widget test passes now';
    const lines = [
      { timestamp: '2026-07-07T10:00:00.000Z', type: 'session_meta', payload: { session_id: CODEX_SESSION_ID, cwd: '/x' } },
      { timestamp: '2026-07-07T10:00:01.000Z', type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-test-7' } },
      // Pair 1: event_msg then the equivalent response_item — must collapse to one block.
      { timestamp: '2026-07-07T10:00:02.000Z', type: 'event_msg', payload: { type: 'agent_message', message: text } },
      {
        timestamp: '2026-07-07T10:00:03.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text }],
          internal_chat_message_metadata_passthrough: { turn_id: 't1' },
        },
      },
      // A genuine third occurrence of the exact same text (e.g. the assistant says it again
      // later) must still be indexed, and its own event_msg twin still gets paired off it.
      { timestamp: '2026-07-07T10:00:04.000Z', type: 'event_msg', payload: { type: 'agent_message', message: text } },
      {
        timestamp: '2026-07-07T10:00:05.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text }],
          internal_chat_message_metadata_passthrough: { turn_id: 't2' },
        },
      },
    ].map((o) => JSON.stringify(o));

    const s = await parseCodex(readJsonlLines(toStream(lines)), CODEX_SESSION_ID);
    const texts = s.turns.flatMap((t) => t.blocks.filter((b) => b.type === 'text').map((b) => b.text));
    expect(texts).toEqual([text, text]);
  });

  it('dedupes when event_msg arrives before the equivalent response_item/message (regression: response_item path recorded but never checked seenMessageHashes)', async () => {
    const text = 'the widget test passes now, in this exact wording';
    const lines = [
      { timestamp: '2026-07-05T10:00:00.000Z', type: 'session_meta', payload: { session_id: CODEX_SESSION_ID, cwd: '/x' } },
      { timestamp: '2026-07-05T10:00:01.000Z', type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-test-5' } },
      { timestamp: '2026-07-05T10:00:02.000Z', type: 'event_msg', payload: { type: 'agent_message', message: text } },
      {
        timestamp: '2026-07-05T10:00:03.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text }],
          internal_chat_message_metadata_passthrough: { turn_id: 't1' },
        },
      },
    ].map((o) => JSON.stringify(o));

    const s = await parseCodex(readJsonlLines(toStream(lines)), CODEX_SESSION_ID);
    const texts = s.turns.flatMap((t) => t.blocks.filter((b) => b.type === 'text').map((b) => b.text));
    expect(texts).toEqual([text]);
  });

  it('treats an oversized record as an unknown turn boundary for grouping, dedupe, and usage attribution', async () => {
    const text = 'same assistant text on both sides of the skipped record';
    const decoded = (value: Record<string, unknown>, byteStart: number): JsonlLine => {
      const line = JSON.stringify(value);
      return {
        kind: 'decoded',
        text: line,
        byteStart,
        byteLen: new TextEncoder().encode(line).length + 1,
      };
    };
    const records: JsonlLine[] = [
      decoded(
        {
          timestamp: '2026-07-20T10:00:00.000Z',
          type: 'turn_context',
          payload: { turn_id: 't1', model: 'gpt-test-boundary' },
        },
        0,
      ),
      decoded(
        {
          timestamp: '2026-07-20T10:00:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text }],
            internal_chat_message_metadata_passthrough: { turn_id: 't1' },
          },
        },
        100,
      ),
      decoded(
        {
          timestamp: '2026-07-20T10:00:02.000Z',
          type: 'event_msg',
          payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, output_tokens: 10 } } },
        },
        200,
      ),
      { kind: 'oversized', byteStart: 300, byteLen: MAX_JSONL_LINE_BYTES + 2 },
      // This usage event has no visible assistant message before it. It must open a post-gap
      // usage-only turn instead of mutating the pre-gap assistant retained in session.turns.
      decoded(
        {
          timestamp: '2026-07-20T10:00:04.000Z',
          type: 'event_msg',
          payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 200, output_tokens: 20 } } },
        },
        400,
      ),
      // Same role and text, opposite wire representation. The unknown boundary must prevent
      // both turn merging and cross-gap duplicate pairing.
      decoded(
        {
          timestamp: '2026-07-20T10:00:05.000Z',
          type: 'event_msg',
          payload: { type: 'agent_message', message: text },
        },
        500,
      ),
    ];
    const lines = async function* (): AsyncGenerator<JsonlLine> {
      yield* records;
    };

    const s = await parseCodex(lines(), CODEX_SESSION_ID);

    expect(s.stats.skippedLineTypes['oversized-line']).toBe(1);
    expect(s.turns).toHaveLength(2);
    expect(s.turns.map((turn) => turn.role)).toEqual(['assistant', 'assistant']);
    expect(s.turns.map((turn) => turn.blocks.map((block) => block.text))).toEqual([[text], [text]]);
    expect(s.turns.map((turn) => turn.usage?.inputTokens)).toEqual([100, 200]);
  });

  it('a token_count with no indexable block for the current call opens a fresh usage-only turn instead of overwriting the previous call (regression: lastAssistant stayed stale across a new user turn)', async () => {
    const lines = [
      { timestamp: '2026-07-08T10:00:00.000Z', type: 'session_meta', payload: { session_id: CODEX_SESSION_ID, cwd: '/x' } },
      { timestamp: '2026-07-08T10:00:01.000Z', type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-test-8' } },
      {
        timestamp: '2026-07-08T10:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'first question' }],
          internal_chat_message_metadata_passthrough: { turn_id: 't1' },
        },
      },
      {
        timestamp: '2026-07-08T10:00:03.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'first answer' }],
          internal_chat_message_metadata_passthrough: { turn_id: 't1' },
        },
      },
      {
        timestamp: '2026-07-08T10:00:04.000Z',
        type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, output_tokens: 10 } } },
      },
      // New user turn — whatever assistant call preceded it is done.
      {
        timestamp: '2026-07-08T10:00:05.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'second question' }],
          internal_chat_message_metadata_passthrough: { turn_id: 't2' },
        },
      },
      // The reply to the second question produced only encrypted reasoning — no indexable
      // response_item/message — so this token_count is the only signal of that call.
      {
        timestamp: '2026-07-08T10:00:06.000Z',
        type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 200, output_tokens: 20 } } },
      },
    ].map((o) => JSON.stringify(o));

    const s = await parseCodex(readJsonlLines(toStream(lines)), CODEX_SESSION_ID);
    const roles = s.turns.map((t) => t.role);
    expect(roles).toEqual(['user', 'assistant', 'user', 'assistant']);

    const firstAssistant = s.turns[1]!;
    expect(firstAssistant.blocks.map((b) => b.text)).toEqual(['first answer']);
    expect(firstAssistant.usage?.inputTokens).toBe(100); // untouched by the second token_count

    const secondAssistant = s.turns[3]!;
    expect(secondAssistant.blocks).toHaveLength(0); // usage-only turn, no indexable block
    expect(secondAssistant.usage?.inputTokens).toBe(200);
  });

  it('a token_count after a context_compacted marker opens a fresh usage-only turn instead of overwriting the pre-compaction reply (regression: lastAssistant stayed stale across the compaction marker)', async () => {
    const lines = [
      { timestamp: '2026-07-09T10:00:00.000Z', type: 'session_meta', payload: { session_id: CODEX_SESSION_ID, cwd: '/x' } },
      { timestamp: '2026-07-09T10:00:01.000Z', type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-test-9' } },
      {
        timestamp: '2026-07-09T10:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'compaction test question' }],
          internal_chat_message_metadata_passthrough: { turn_id: 't1' },
        },
      },
      {
        timestamp: '2026-07-09T10:00:03.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'pre-compaction answer' }],
          internal_chat_message_metadata_passthrough: { turn_id: 't1' },
        },
      },
      // Usage A — belongs to the reply above.
      {
        timestamp: '2026-07-09T10:00:04.000Z',
        type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, output_tokens: 10 } } },
      },
      { timestamp: '2026-07-09T10:00:05.000Z', type: 'event_msg', payload: { type: 'context_compacted' } },
      // Usage B — the compaction request's own usage, with no indexable reply of its own.
      {
        timestamp: '2026-07-09T10:00:06.000Z',
        type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 200, output_tokens: 20 } } },
      },
    ].map((o) => JSON.stringify(o));

    const s = await parseCodex(readJsonlLines(toStream(lines)), CODEX_SESSION_ID);
    const roles = s.turns.map((t) => t.role);
    expect(roles).toEqual(['user', 'assistant', 'system', 'assistant']);

    const preCompactionReply = s.turns[1]!;
    expect(preCompactionReply.blocks.map((b) => b.text)).toEqual(['pre-compaction answer']);
    expect(preCompactionReply.usage?.inputTokens).toBe(100); // untouched by the post-compaction token_count

    expect(s.turns[2]!.compaction?.kind).toBe('codex-window');

    const postCompactionUsage = s.turns[3]!;
    expect(postCompactionUsage.blocks).toHaveLength(0); // usage-only turn, no indexable block
    expect(postCompactionUsage.usage?.inputTokens).toBe(200);
  });

  it('a token_count after a top-level world_state marker also opens a fresh usage-only turn (regression: only the event_msg/context_compacted marker reset lastAssistant, not the top-level compacted/world_state shape)', async () => {
    const lines = [
      { timestamp: '2026-07-09T11:00:00.000Z', type: 'session_meta', payload: { session_id: CODEX_SESSION_ID, cwd: '/x' } },
      { timestamp: '2026-07-09T11:00:01.000Z', type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-test-9' } },
      {
        timestamp: '2026-07-09T11:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'world_state test question' }],
          internal_chat_message_metadata_passthrough: { turn_id: 't1' },
        },
      },
      {
        timestamp: '2026-07-09T11:00:03.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'pre-world_state answer' }],
          internal_chat_message_metadata_passthrough: { turn_id: 't1' },
        },
      },
      // Usage A — belongs to the reply above.
      {
        timestamp: '2026-07-09T11:00:04.000Z',
        type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, output_tokens: 10 } } },
      },
      // Top-level marker shape (not event_msg/context_compacted).
      { timestamp: '2026-07-09T11:00:05.000Z', type: 'world_state', payload: {} },
      // Usage B — with no indexable reply of its own.
      {
        timestamp: '2026-07-09T11:00:06.000Z',
        type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 200, output_tokens: 20 } } },
      },
    ].map((o) => JSON.stringify(o));

    const s = await parseCodex(readJsonlLines(toStream(lines)), CODEX_SESSION_ID);
    const roles = s.turns.map((t) => t.role);
    expect(roles).toEqual(['user', 'assistant', 'system', 'assistant']);

    const preMarkerReply = s.turns[1]!;
    expect(preMarkerReply.blocks.map((b) => b.text)).toEqual(['pre-world_state answer']);
    expect(preMarkerReply.usage?.inputTokens).toBe(100); // untouched by the post-marker token_count

    expect(s.turns[2]!.compaction?.kind).toBe('codex-window');

    const postMarkerUsage = s.turns[3]!;
    expect(postMarkerUsage.blocks).toHaveLength(0); // usage-only turn, no indexable block
    expect(postMarkerUsage.usage?.inputTokens).toBe(200);
  });

  it('a token_count after a developer-role message also opens a fresh usage-only turn instead of overwriting the pre-boundary assistant reply (regression: openTurn only reset lastAssistant for role=user, not developer/system)', async () => {
    const lines = [
      { timestamp: '2026-07-09T12:00:00.000Z', type: 'session_meta', payload: { session_id: CODEX_SESSION_ID, cwd: '/x' } },
      { timestamp: '2026-07-09T12:00:01.000Z', type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-test-9' } },
      {
        timestamp: '2026-07-09T12:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'developer boundary test question' }],
          internal_chat_message_metadata_passthrough: { turn_id: 't1' },
        },
      },
      {
        timestamp: '2026-07-09T12:00:03.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'pre-developer-boundary answer' }],
          internal_chat_message_metadata_passthrough: { turn_id: 't1' },
        },
      },
      // Usage A — belongs to the reply above.
      {
        timestamp: '2026-07-09T12:00:04.000Z',
        type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, output_tokens: 10 } } },
      },
      // A developer-role input message opens a new (non-assistant) turn.
      {
        timestamp: '2026-07-09T12:00:05.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: 'developer instruction injected mid-session' }],
          internal_chat_message_metadata_passthrough: { turn_id: 't2' },
        },
      },
      // The reply to whatever follows produced only encrypted reasoning — this token_count is
      // the only signal of that call, and must not land on the pre-developer-boundary reply.
      {
        timestamp: '2026-07-09T12:00:06.000Z',
        type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 200, output_tokens: 20 } } },
      },
    ].map((o) => JSON.stringify(o));

    const s = await parseCodex(readJsonlLines(toStream(lines)), CODEX_SESSION_ID);
    const roles = s.turns.map((t) => t.role);
    expect(roles).toEqual(['user', 'assistant', 'developer', 'assistant']);

    const preBoundaryReply = s.turns[1]!;
    expect(preBoundaryReply.blocks.map((b) => b.text)).toEqual(['pre-developer-boundary answer']);
    expect(preBoundaryReply.usage?.inputTokens).toBe(100); // untouched by the post-boundary token_count

    const developerTurn = s.turns[2]!;
    expect(developerTurn.blocks.map((b) => b.text)).toEqual(['developer instruction injected mid-session']);

    const postBoundaryUsage = s.turns[3]!;
    expect(postBoundaryUsage.blocks).toHaveLength(0); // usage-only turn, no indexable block
    expect(postBoundaryUsage.usage?.inputTokens).toBe(200);
  });
});

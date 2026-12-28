import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Response as MiniflareResponse, type V4FetchHandler } from 'miniflare';
import type { AGUIEvent, ContentPart, RunAgentInput, Tool } from '@ag-ui/core';
import { EventSchema } from '@ag-ui/core/schemas';
import {
  AgUiMediaError,
  admitAgUiContentParts,
  agUiContext,
  agUiMessageText,
  validatePublicMediaUrl,
} from '../packages/runtime-protocol/src/ag-ui-media.ts';
import { createRuntime, tenantId, url } from './helpers/miniflare.ts';
import { imageFixtures } from './helpers/images.ts';
import { nativeFixtureResponse } from './helpers/native-plugin-model.ts';

function standardEvents(sse: string): AGUIEvent[] {
  return sse
    .split('\n\n')
    .filter(frame => frame.startsWith('data: '))
    .map(frame => EventSchema.parse(JSON.parse(frame.slice(6))) as AGUIEvent);
}

async function createAgUiApiKey(runtime: ReturnType<typeof createRuntime>): Promise<string> {
  const res = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${tenantId('alpha')}/api-keys`), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'agui-multimodal-key',
      scopes: ['sessions:read', 'sessions:write', 'sessions:run', 'sandboxes:read', 'sandboxes:write'],
    }),
  });
  assert.equal(res.status, 201, await res.clone().text());
  return ((await res.json()) as { token: string }).token;
}

test('ag-ui media helper validates public HTTPS URLs, strips base64 from text/context, and guards redirects/sizes', async () => {
  assert.equal(validatePublicMediaUrl('https://cdn.example.com/pic.png').hostname, 'cdn.example.com');
  for (const bad of [
    'http://cdn.example.com/pic.png',
    'https://localhost/pic.png',
    'https://127.0.0.1/pic.png',
    'https://secret.internal/pic.png',
    'https://user:pass@cdn.example.com/pic.png',
    'https://cdn.example.com:8443/pic.png',
  ]) {
    assert.throws(() => validatePublicMediaUrl(bad), err => err instanceof AgUiMediaError && err.code === 'MEDIA_URL_DENIED');
  }

  const fakeBase64 = Buffer.from('super-secret-binary-payload').toString('base64');
  const message = {
    id: 'm1',
    role: 'user' as const,
    content: [
      { type: 'text' as const, text: '看下这个文件' },
      { type: 'image' as const, source: { type: 'data' as const, mimeType: 'image/png', value: fakeBase64 } },
      { type: 'document' as const, source: { type: 'data' as const, mimeType: 'application/pdf', value: fakeBase64 }, metadata: { filename: 'spec.pdf' } },
    ],
  };

  const summaryText = agUiMessageText(message);
  assert.match(summaryText, /看下这个文件/);
  assert.match(summaryText, /\[image: image\/png\]/);
  assert.match(summaryText, /\[document: spec\.pdf, application\/pdf\]/);
  assert.equal(summaryText.includes(fakeBase64), false, 'agUiMessageText must never dump raw base64');

  const ambient = agUiContext({ threadId: 't1', runId: 'r1', messages: [message], state: {}, tools: [], context: [], forwardedProps: {} }, [message]);
  assert.equal(ambient.includes(fakeBase64), false, 'agUiContext must redact base64 from history');
  assert.match(ambient, /omitted base64 data/);

  const dummyStore = {
    imageLimits: { maxImageBytes: 1024, maxImagesPerMessage: 2, maxMessageImageBytes: 2048, maxImagePixels: 10000, maxImageDimension: 1000, mediaTypes: ['image/png'] },
    saveFile: async () => { throw new Error('should not save'); },
    admitPromptContent: async (parts: unknown) => parts,
  } as never;

  await assert.rejects(
    () => admitAgUiContentParts(dummyStore, [{ type: 'image', source: { type: 'data', mimeType: 'image/png', value: '***not-base64***' } }]),
    err => err instanceof AgUiMediaError && err.code === 'INVALID_BASE64',
  );

  await assert.rejects(
    () => admitAgUiContentParts(dummyStore, [{ type: 'document', source: { type: 'data', mimeType: 'application/pdf', value: Buffer.alloc(2048, 7).toString('base64') } }], { maxPartBytes: 1024 }),
    err => err instanceof AgUiMediaError && err.code === 'MEDIA_TOO_LARGE',
  );

  // Redirect to a private host must be rejected before following.
  await assert.rejects(
    () => admitAgUiContentParts(
      dummyStore,
      [{ type: 'document', source: { type: 'url', value: 'https://public.example.test/doc.pdf', mimeType: 'application/pdf' } }],
      {
        fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } }),
      },
    ),
    err => err instanceof AgUiMediaError && err.code === 'MEDIA_URL_DENIED',
  );
});

test('POST /api/v1/ag-ui admits multimodal UserMessage images and documents (data + URL) for vision models and export_attachment', { timeout: 150_000 }, async () => {
  const fixture = await imageFixtures();
  const pngBase64 = fixture.png.toString('base64');
  const docBytes = Buffer.from('Quarterly report exact bytes 2026');
  const urlDocBytes = Buffer.from('Remote handbook exact bytes via HTTPS');

  const uploadedFiles: Array<{ filename: string; mime: string; size: number }> = [];
  const llmBodies: string[] = [];
  let turnPhase = 0;

  const outbound: V4FetchHandler = async request => {
    const target = new URL(request.url);
    if (target.hostname === 'files.example.test' && target.pathname === '/manual.txt') {
      return new MiniflareResponse(urlDocBytes, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    if (target.hostname === 'agui-model.test' && target.pathname.endsWith('/files')) {
      const form = await request.formData();
      const file = form.get('file');
      assert.ok(file && typeof file !== 'string');
      uploadedFiles.push({ filename: file.name, mime: file.type, size: file.size });
      return MiniflareResponse.json({
        id: `file_${uploadedFiles.length}`,
        type: 'file',
        mime_type: file.type,
        size_bytes: file.size,
        created_at: new Date().toISOString(),
        filename: file.name,
      });
    }
    if (target.hostname === 'agui-model.test') {
      const body = await request.text();
      llmBodies.push(body);
      turnPhase += 1;
      if (turnPhase === 1) {
        // Turn 1 (image UserMessage): export normalized image to verify export_attachment works in headless AG-UI.
        return nativeFixtureResponse({ name: 'export_attachment', input: { destination: 'inputs/from-agui.webp' } });
      }
      if (turnPhase === 2) {
        return nativeFixtureResponse();
      }
      if (turnPhase === 3) {
        // Turn 2 (document data UserMessage): export document bytes to workspace.
        return nativeFixtureResponse({ name: 'export_attachment', input: { destination: 'inputs/report.txt' } });
      }
      if (turnPhase === 4) {
        return nativeFixtureResponse();
      }
      if (turnPhase === 5) {
        // Turn 3 (document url UserMessage): export URL document bytes to workspace.
        return nativeFixtureResponse({ name: 'export_attachment', input: { destination: 'inputs/manual.txt' } });
      }
      return nativeFixtureResponse();
    }
    return new MiniflareResponse('not found', { status: 404 });
  };

  const runtime = createRuntime(undefined, {
    images: true,
    bindings: {
      MODEL_BACKEND: 'deepseek',
      DEEPSEEK_API_KEY: 'agui-mm-fixture',
      DEEPSEEK_BASE_URL: 'https://agui-model.test/anthropic',
    },
    outbound,
  });

  try {
    const apiKey = await createAgUiApiKey(runtime);
    const endpoint = url('anonymous', '/api/v1/ag-ui');
    const post = (input: RunAgentInput) => runtime.dispatchFetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(input),
    });

    // 1. UserMessage with ImagePart (base64 data)
    const imageInput: RunAgentInput = {
      threadId: 'im/feishu-thread-1',
      runId: 'mm-run-1',
      state: {},
      tools: [],
      context: [],
      forwardedProps: {},
      messages: [
        {
          id: 'msg-img-1',
          role: 'user',
          content: [
            { type: 'text', text: '这张图是什么？' },
            { type: 'image', source: { type: 'data', mimeType: 'image/png', value: pngBase64 } },
          ],
        },
      ],
    };
    const imgRes = await post(imageInput);
    assert.equal(imgRes.status, 200, await imgRes.clone().text());
    const imgEvents = standardEvents(await imgRes.text());
    const imgTerminal = imgEvents.at(-1);
    assert.ok(imgTerminal?.type === 'RUN_FINISHED' && imgTerminal.outcome?.type === 'success', JSON.stringify(imgEvents));
    assert.equal(uploadedFiles.length, 1, 'vision model adapter must receive the admitted image attachment');
    assert.equal(uploadedFiles[0]?.mime, 'image/webp');
    assert.equal(llmBodies[0]!.includes(pngBase64), false, 'raw PNG base64 must never be sent as plain text');
    assert.match(llmBodies[0]!, /"type":"image"/, 'LLM request must carry a real multimodal image block');

    // Verify export_attachment wrote the normalized WebP into the workspace (binary file, so check directory listing metadata).
    const exportedDir = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${tenantId('alpha')}/environments/default/workspaces/default/files?path=/workspace/inputs`));
    assert.equal(exportedDir.status, 200);
    const entries = ((await exportedDir.json()) as { value: Array<{ path: string; type: string; size: number }> }).value;
    const exportedImg = entries.find(item => item.path === '/workspace/inputs/from-agui.webp');
    assert.ok(exportedImg && exportedImg.type === 'file' && exportedImg.size > 0, JSON.stringify(entries));

    // 2. UserMessage with DocumentPart (base64 data)
    const docBase64 = docBytes.toString('base64');
    const docInput: RunAgentInput = {
      ...imageInput,
      runId: 'mm-run-2',
      parentRunId: 'mm-run-1',
      messages: [
        ...imageInput.messages,
        {
          id: 'msg-doc-1',
          role: 'user',
          content: [
            { type: 'text', text: '请保存这份文档' },
            { type: 'document', source: { type: 'data', mimeType: 'text/plain', value: docBase64 }, metadata: { filename: 'report.txt' } },
          ],
        },
      ],
    };
    const docRes = await post(docInput);
    assert.equal(docRes.status, 200, await docRes.clone().text());
    const docEvents = standardEvents(await docRes.text());
    assert.ok(docEvents.at(-1)?.type === 'RUN_FINISHED', JSON.stringify(docEvents));
    assert.equal(llmBodies[2]!.includes(docBase64), false, 'raw document base64 must never enter LLM text');
    assert.match(llmBodies[2]!, /report\.txt/);

    const exportedDoc = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${tenantId('alpha')}/environments/default/workspaces/default/files?path=/workspace/inputs/report.txt`));
    assert.equal(exportedDoc.status, 200);
    assert.equal(((await exportedDoc.json()) as { value: { content: string } }).value.content, docBytes.toString('utf8'));

    // 3. UserMessage with DocumentPart (public HTTPS URL)
    const urlInput: RunAgentInput = {
      ...docInput,
      runId: 'mm-run-3',
      parentRunId: 'mm-run-2',
      messages: [
        ...docInput.messages,
        {
          id: 'msg-url-1',
          role: 'user',
          content: [
            { type: 'document', source: { type: 'url', value: 'https://files.example.test/manual.txt', mimeType: 'text/plain' } },
          ],
        },
      ],
    };
    const urlRes = await post(urlInput);
    assert.equal(urlRes.status, 200, await urlRes.clone().text());
    const urlEvents = standardEvents(await urlRes.text());
    assert.ok(urlEvents.at(-1)?.type === 'RUN_FINISHED', JSON.stringify(urlEvents));

    const exportedManual = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${tenantId('alpha')}/environments/default/workspaces/default/files?path=/workspace/inputs/manual.txt`));
    assert.equal(exportedManual.status, 200);
    assert.equal(((await exportedManual.json()) as { value: { content: string } }).value.content, urlDocBytes.toString('utf8'));
  } finally {
    await runtime.dispose();
  }
});

test('AG-UI client ToolMessage multimodal parts avoid base64 text bloat and RUN_ERROR normalizes continuation segment runId/threadId', { timeout: 150_000 }, async () => {
  const fixture = await imageFixtures();
  const pngBase64 = fixture.png.toString('base64');
  const noteBytes = Buffer.from('Client tool document content 42');
  const noteBase64 = noteBytes.toString('base64');

  const clientReadAttachment: Tool = {
    name: 'channel_read_attachment',
    description: 'Read a channel attachment from the IM gateway',
    parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
  };

  const uploadedFiles: string[] = [];
  const llmBodies: string[] = [];
  let modelStep = 0;

  const outbound: V4FetchHandler = async request => {
    const target = new URL(request.url);
    if (target.hostname === 'agui-tool-model.test' && target.pathname.endsWith('/files')) {
      const form = await request.formData();
      const file = form.get('file');
      assert.ok(file && typeof file !== 'string');
      uploadedFiles.push(file.type);
      return MiniflareResponse.json({
        id: `tool_img_${uploadedFiles.length}`,
        type: 'file',
        mime_type: file.type,
        size_bytes: file.size,
        created_at: new Date().toISOString(),
        filename: file.name,
      });
    }
    if (target.hostname === 'agui-tool-model.test') {
      const body = await request.text();
      llmBodies.push(body);
      modelStep += 1;
      if (modelStep === 1) {
        return nativeFixtureResponse({ name: 'channel_read_attachment', input: { key: 'att_1' } });
      }
      if (modelStep === 2) {
        // After receiving multimodal ToolMessage, export the document attachment to verify it is a genuine Session attachment.
        return nativeFixtureResponse({ name: 'export_attachment', input: { destination: 'inputs/from-tool.txt' } });
      }
      if (modelStep === 3) {
        return nativeFixtureResponse();
      }
      if (modelStep === 4) {
        // Second conversation: trigger client tool, then fail on continuation to check RUN_ERROR runId normalization!
        return nativeFixtureResponse({ name: 'channel_read_attachment', input: { key: 'att_fail' } });
      }
      // Return a fatal 400 error on continuation segment.
      return new MiniflareResponse(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Upstream continuation error' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new MiniflareResponse('not found', { status: 404 });
  };

  const runtime = createRuntime(undefined, {
    images: true,
    bindings: {
      MODEL_BACKEND: 'deepseek',
      DEEPSEEK_API_KEY: 'agui-tool-mm-fixture',
      DEEPSEEK_BASE_URL: 'https://agui-tool-model.test/anthropic',
    },
    outbound,
  });

  try {
    const apiKey = await createAgUiApiKey(runtime);
    const endpoint = url('anonymous', '/api/v1/ag-ui');
    const post = (input: RunAgentInput) => runtime.dispatchFetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(input),
    });

    const firstInput: RunAgentInput = {
      threadId: 'im/feishu-tool-thread',
      runId: 'tool-run-1',
      state: {},
      tools: [clientReadAttachment],
      context: [],
      forwardedProps: {},
      messages: [{ id: 'u1', role: 'user', content: '读取群里的图片和附件' }],
    };
    const firstRes = await post(firstInput);
    assert.equal(firstRes.status, 200, await firstRes.clone().text());
    const firstEvents = standardEvents(await firstRes.text());
    const paused = firstEvents.at(-1);
    assert.ok(paused?.type === 'RUN_FINISHED' && paused.outcome?.type === 'success' && paused.outcome.pendingToolCallIds?.length === 1, JSON.stringify(firstEvents));
    const callId = paused.outcome.pendingToolCallIds[0]!;

    const toolParts: ContentPart[] = [
      { type: 'text', text: '已读取飞书附件' },
      { type: 'image', source: { type: 'data', mimeType: 'image/png', value: pngBase64 } },
      { type: 'document', source: { type: 'data', mimeType: 'text/plain', value: noteBase64 }, metadata: { filename: 'note.txt' } },
    ];
    const secondInput: RunAgentInput = {
      ...firstInput,
      runId: 'tool-run-2',
      parentRunId: 'tool-run-1',
      messages: [
        ...firstInput.messages,
        { id: 'a1', role: 'assistant', toolCalls: [{ id: callId, type: 'function', function: { name: 'channel_read_attachment', arguments: '{"key":"att_1"}' } }] },
        { id: 't1', role: 'tool', toolCallId: callId, content: toolParts },
      ],
    };
    const secondRes = await post(secondInput);
    assert.equal(secondRes.status, 200, await secondRes.clone().text());
    const secondEvents = standardEvents(await secondRes.text());
    assert.ok(secondEvents.at(-1)?.type === 'RUN_FINISHED' && secondEvents.at(-1)!.type === 'RUN_FINISHED', JSON.stringify(secondEvents));

    // Verify multimodal tool result reached the LLM as image + file handle without raw base64.
    assert.equal(uploadedFiles.length, 1, 'tool result image must be uploaded as a real vision image');
    assert.equal(llmBodies[1]!.includes(pngBase64), false, 'tool result PNG base64 must not be flattened into text');
    assert.equal(llmBodies[1]!.includes(noteBase64), false, 'tool result document base64 must not be flattened into text');
    assert.match(llmBodies[1]!, /"type":"image"/);
    assert.match(llmBodies[1]!, /note\.txt/);

    const exportedFromTool = await runtime.dispatchFetch(url('alpha', `/v1/tenants/${tenantId('alpha')}/environments/default/workspaces/default/files?path=/workspace/inputs/from-tool.txt`));
    assert.equal(exportedFromTool.status, 200);
    assert.equal(((await exportedFromTool.json()) as { value: { content: string } }).value.content, noteBytes.toString('utf8'));

    // Verify RUN_ERROR normalizes threadId & runId to the active continuation segment!
    const errStart: RunAgentInput = {
      threadId: 'im/feishu-error-thread',
      runId: 'err-run-1',
      state: {},
      tools: [clientReadAttachment],
      context: [],
      forwardedProps: {},
      messages: [{ id: 'eu1', role: 'user', content: '触发续跑错误' }],
    };
    const errFirst = standardEvents(await (await post(errStart)).text());
    const errPaused = errFirst.at(-1);
    assert.ok(errPaused?.type === 'RUN_FINISHED' && errPaused.outcome?.type === 'success' && errPaused.outcome.pendingToolCallIds?.length === 1);
    const errCallId = errPaused.outcome.pendingToolCallIds[0]!;

    const errCont: RunAgentInput = {
      ...errStart,
      runId: 'err-run-2',
      parentRunId: 'err-run-1',
      messages: [
        ...errStart.messages,
        { id: 'ea1', role: 'assistant', toolCalls: [{ id: errCallId, type: 'function', function: { name: 'channel_read_attachment', arguments: '{"key":"att_fail"}' } }] },
        { id: 'et1', role: 'tool', toolCallId: errCallId, content: 'ok' },
      ],
    };
    const errSecond = standardEvents(await (await post(errCont)).text());
    const runError = errSecond.at(-1) as (AGUIEvent & { threadId?: string; runId?: string }) | undefined;
    assert.equal(runError?.type, 'RUN_ERROR', JSON.stringify(errSecond));
    assert.equal(runError?.threadId, 'im/feishu-error-thread');
    assert.equal(runError?.runId, 'err-run-2');
  } finally {
    await runtime.dispose();
  }
});

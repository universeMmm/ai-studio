/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { bufferToStream, newWriteableBufferStream, streamToBuffer, VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../src/vs/base/common/cancellation.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { Range } from '../../../src/vs/editor/common/core/range.js';
import { createTextModel } from '../../../src/vs/editor/test/common/testTextModel.js';
import { resolveStudioAttachments } from '../../../src/vs/workbench/contrib/aiChat/browser/studioAttachments.js';
import { type IChatRequestVariableEntry, OmittedState } from '../../../src/vs/workbench/contrib/chat/common/attachments/chatVariableEntries.js';
import type { IFileService, IFileSystemProviderWithOpenReadWriteCloseCapability } from '../../../src/vs/platform/files/common/files.js';
import { readFileIntoStream } from '../../../src/vs/platform/files/common/io.js';
import type { AIMessage } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { estimateAgentInputTokens } from '../../../src/vs/platform/ai/common/contextCompaction.js';
import { mergeArchivedReasoning } from '../../../src/vs/platform/ai/common/conversationMemory.js';
import { createAgentDeps, createTestAgent } from './helpers/testMocks.js';
import { Event } from '../../../src/vs/base/common/event.js';
import { CustomModelProvider } from '../../../src/vs/workbench/contrib/chat/browser/chatManagement/customModelProvider.js';
import type { IStudioLLMProviderService } from '../../../src/vs/platform/ai/common/llmProvider.js';
import type { ILanguageModelsConfigurationService } from '../../../src/vs/workbench/contrib/chat/common/languageModelsConfiguration.js';

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);
const file = (path: string, kind: 'file' | 'directory' = 'file'): IChatRequestVariableEntry => ({ id: path, name: path.split('/').pop()!, kind, value: URI.file(path) });
const selection = (path: string, range: Range): IChatRequestVariableEntry => ({
	kind: 'file', id: path + range.toString(), name: path.split('/').pop()!, value: { uri: URI.file(path), range }
});
function fixture(contents: Record<string, string> = {}) {
	const reads: { path: string; length: number | undefined }[] = [];
	const files = {
		realpath: async (uri: URI) => uri,
		readFile: async (uri: URI, options?: { length?: number }) => {
			reads.push({ path: uri.fsPath, length: options?.length });
			const data = VSBuffer.fromString(contents[uri.fsPath] ?? 'file content');
			return { value: data.slice(0, options?.length) };
		},
	} as unknown as IFileService;
	return { files, reads };
}

suite('Explicit composer attachments', () => {
	test('model vision is declared explicitly instead of inferred from arbitrary names', async () => {
		const provider = new CustomModelProvider(upcastPartial<ILanguageModelsConfigurationService>({
			onDidChangeLanguageModelGroups: Event.None,
			getLanguageModelsProviderGroups: () => ['enabled', 'disabled', 'gpt-5.2'].map((name, i) => ({ vendor: 'ai-studio', name, settings: { [name]: { modelId: name, ...(i < 2 ? { vision: i === 0 } : {}) } } })),
		}), upcastPartial<IStudioLLMProviderService>({ onDidChange: Event.None }));
		try {
			assert.deepStrictEqual((await provider.provideLanguageModelChatInfo({}, CancellationToken.None)).map(model => model.metadata.capabilities?.vision), [true, false, false]);
		} finally { provider.dispose(); }
	});

	test('reads explicitly selected external skill and text, deduplicates and never traverses directories', async () => {
		const { files, reads } = fixture({ '/outside/SKILL.md': 'Use this fixture skill.', '/project/note.txt': 'Text fixture.' });
		const skill: IChatRequestVariableEntry = { ...file('/outside/SKILL.md'), kind: 'promptFile', value: URI.file('/outside/SKILL.md'), isRoot: true, automaticallyAdded: false, modelDescription: '' };
		const result = await resolveStudioAttachments([skill, file('/project/note.txt'), file('/project/note.txt'), file('/project/folder', 'directory'), { ...skill, id: 'automatic', automaticallyAdded: true }], files, CancellationToken.None);
		assert.deepStrictEqual(reads.map(read => read.path), ['/outside/SKILL.md', '/project/note.txt']);
		assert.ok(result.text.includes('Use this fixture skill.') && result.text.includes('Text fixture.'));
		assert.ok(result.text.includes('/project/folder') && result.text.includes('未自动读取目录内容'));
		assert.deepStrictEqual(result.warnings, []);
	});

	test('blocks sensitive paths and aliases before reading, including image references', async () => {
		const { files, reads } = fixture();
		files.realpath = async uri => uri.path.includes('alias') ? URI.file('/private/.env') : uri;
		const result = await resolveStudioAttachments([file('/repo/.env'), file('/repo/alias.txt'), { kind: 'image', id: 'image', name: 'alias.png', value: png, references: [{ kind: 'reference', reference: URI.file('/repo/alias.png') }] }], files, CancellationToken.None);
		assert.strictEqual(reads.length, 0);
		assert.strictEqual(result.images.length, 0);
		assert.strictEqual(result.warnings.length, 3);
		assert.ok(result.warnings.every(warning => warning.includes('敏感文件')));
	});

	test('caps reads and total text, reports truncation and binary path-only context', async () => {
		const { files, reads } = fixture({ '/a.txt': 'a'.repeat(100_000), '/b.txt': 'b'.repeat(100_000), '/c.txt': 'c'.repeat(100_000), '/document.pdf': '%PDF file' });
		const binary = await resolveStudioAttachments([file('/document.pdf')], files, CancellationToken.None);
		assert.ok(!binary.text.includes('%PDF'));
		assert.ok(binary.warnings[0].includes('仅发送文件路径'));
		const result = await resolveStudioAttachments([file('/a.txt'), file('/b.txt'), file('/c.txt')], files, CancellationToken.None);
		assert.ok(reads.every(read => read.length === 24 * 1024 + 1));
		assert.strictEqual(reads.filter(read => read.path === '/c.txt').length, 0);
		assert.strictEqual(result.warnings.length, 3);
		assert.ok(result.text.length < 50_000);
	});

	test('bounded file streams preserve the entire partial final chunk even after multiple short reads', async () => {
		const content = VSBuffer.fromString('123456789\n'.repeat(3000) + 'export const PAGE_SIZE = 50;\n');
		let closed = 0;
		const provider = upcastPartial<IFileSystemProviderWithOpenReadWriteCloseCapability>({
			open: async () => 1,
			read: async (_fd, position, data, offset, length) => {
				const part = content.buffer.subarray(position, position + Math.min(length, 1027));
				data.set(part, offset);
				return part.byteLength;
			},
			close: async () => { closed++; }
		});
		for (const [position, length, bufferSize] of [[0, 49154, 262144], [0, 24577, 262144], [17, 30025, 8192], [9, 0, 4096]]) {
			const stream = newWriteableBufferStream();
			const result = streamToBuffer(stream);
			await readFileIntoStream(provider, URI.file('/test.ts'), stream, chunk => chunk, { position, length, bufferSize }, CancellationToken.None);
			assert.ok((await result).equals(content.slice(position, position + length)));
		}
		assert.strictEqual(closed, 4);
	});

	test('extracts line 3001 before charging the actual selection against the shared text budget', async () => {
		const marker = 'export const PAGE_SIZE = 50;';
		const source = '123456789\n'.repeat(3000) + marker + '\n';
		assert.strictEqual(VSBuffer.fromString(source).byteLength, 30_029);
		const { files, reads } = fixture({ '/paging.ts': source, '/a.txt': 'a'.repeat(24 * 1024), '/b.txt': 'b'.repeat(24 * 1024 - marker.length) });
		const result = await resolveStudioAttachments([
			selection('/paging.ts', new Range(3001, 1, 3001, marker.length + 1)), file('/a.txt'), file('/b.txt'), file('/over.txt')
		], files, CancellationToken.None);
		assert.ok(result.text.includes(marker) && !result.text.includes('123456789'));
		assert.ok(result.text.endsWith('b'.repeat(24 * 1024 - marker.length)));
		assert.strictEqual(result.warnings.length, 1);
		assert.ok(result.warnings[0].includes('over.txt') && result.warnings[0].includes('上限'));
		assert.deepStrictEqual(reads.map(read => read.path), ['/paging.ts', '/a.txt', '/b.txt']);
	});

	test('uses the attached URI and live editor contents, preserving CRLF and UTF-16 columns without disk fallback', async () => {
		const uri = URI.file('/a/note.txt');
		const model = createTextModel('ignored\r\n😀未保存\r\n中文outside', null, {}, uri);
		const { files, reads } = fixture({ '/a/note.txt': 'stale disk text', '/b/note.txt': 'other root' });
		try {
			const result = await resolveStudioAttachments([
				selection('/a/note.txt', new Range(2, 3, 3, 3)),
				selection('/b/note.txt', new Range(1, 1, 1, 6)),
				selection('/a/note.txt', new Range(3, 1, 3, 100)),
			], files, CancellationToken.None, { getModel: resource => resource.toString() === model.uri.toString() ? model : null });
			assert.ok(result.text.includes('未保存\r\n中文') && result.text.endsWith('other'));
			assert.ok(!/ignored|😀|outside|stale|root/.test(result.text));
			assert.deepStrictEqual(reads.map(read => read.path), ['/b/note.txt']);
			assert.strictEqual(result.warnings.length, 1);
			assert.ok(result.warnings[0].includes('重新选择'));
		} finally { model.dispose(); }
	});

	test('streams BOM and CRLF text, rejects stale and split-surrogate ranges, and never sends neighboring markers', async () => {
		const { files, reads } = fixture();
		files.readFileStream = async (uri, options) => ({
			...await files.readFile(uri, options), value: bufferToStream(VSBuffer.fromString('\uFEFF😀左标记内容\r\n中文右标记')),
		});
		const result = await resolveStudioAttachments([
			selection('/file.ts', new Range(1, 6, 2, 3)), selection('/file.ts', new Range(1, 2, 1, 4)),
			selection('/file.ts', new Range(2, 1, 4, 1)), selection('/file.ts', new Range(1, 1, 1, 1)),
		], files, CancellationToken.None);
		assert.ok(result.text.endsWith('内容\r\n中文'));
		assert.ok(!/标记|😀/.test(result.text));
		assert.strictEqual(result.warnings.length, 3);
		assert.strictEqual(reads.length, 3);
	});

	test('mixed saved documents and unsaved selections retain order but only saved text enters session history', async () => {
		const uri = URI.file('/draft.ts');
		const draft = createTextModel('private-draft\r\nsecond-line', null, {}, uri);
		const { files, reads } = fixture({ '/draft.ts': 'old disk', '/a': 'first-saved', '/b': 'last-saved' });
		const models = { getModel: (resource: URI) => resource.toString() === uri.toString() ? draft : null, isDirty: (resource: URI) => resource.toString() === uri.toString() };
		const deps = createAgentDeps();
		const saved: string[] = [];
		const requests: string[] = [];
		const write = deps.fileService.writeFile.bind(deps.fileService);
		deps.fileService.writeFile = async (resource, data, options) => {
			saved.push(data.toString());
			return write(resource, data, options);
		};
		deps.contextService.buildContext = async input => [...input.memory.toMessages(), { role: 'user', content: input.instruction }];
		deps.aiModelService.streamChat = (messages, _tools, _options, callbacks) => {
			requests.push(JSON.stringify(messages));
			if (requests.length === 1) { callbacks.onToolUse('TaskList', {}, 'list'); callbacks.onDone('tool_use'); }
			else { callbacks.onToken('done'); callbacks.onDone('end_turn'); }
			return new AbortController();
		};
		const agent = createTestAgent(deps);
		try {
			const whole = await resolveStudioAttachments([file('/draft.ts')], files, CancellationToken.None, models);
			assert.ok(whole.text.endsWith(draft.getValue()));
			assert.strictEqual(whole.historyText, '');
			const mixed = await resolveStudioAttachments([file('/a'), selection('/draft.ts', new Range(1, 1, 1, 14)), file('/b')], files, CancellationToken.None, models);
			assert.match(mixed.text, /first-saved.*private-draft.*last-saved/s);
			assert.doesNotMatch(mixed.text, /old disk|second-line/);
			assert.match(mixed.historyText!, /first-saved.*last-saved/s);
			assert.deepStrictEqual(reads.map(read => read.path), ['/a', '/b']);
			await agent.run('question' + mixed.historyText, { sessionId: 'chat', requestId: 'one', sourceUserMessage: 'question', requestInstruction: 'question' + mixed.text });
			assert.strictEqual(requests.length, 2);
			assert.ok(requests.every(request => request.includes('private-draft')));
			assert.strictEqual(saved.length, 1);
			assert.ok(saved[0].includes('first-saved') && !saved[0].includes('private-draft'));
			assert.doesNotMatch(JSON.stringify(agent.steps), /private-draft/);
			await agent.run('next', { sessionId: 'chat', history: [{ requestId: 'one', userMessage: 'question', assistantMessage: 'done' }] });
			assert.doesNotMatch(requests[2], /private-draft/);
			assert.match(requests[2], /first-saved/);
		} finally { draft.dispose(); agent.dispose(); }
	});

	test('limits a long live selection and whole file without splitting UTF-8 characters', async () => {
		const text = 'x'.repeat(24 * 1024 - 1) + '中文'.repeat(50_000);
		const model = createTextModel(text);
		const { files } = fixture({ '/whole.txt': text });
		try {
			const result = await resolveStudioAttachments([
				selection('/live.txt', new Range(1, 1, 1, text.length + 1)), file('/whole.txt')
			], files, CancellationToken.None, { getModel: () => model });
			assert.strictEqual(result.warnings.length, 2);
			assert.strictEqual(result.text.split('x'.repeat(24 * 1024 - 1)).length, 3);
			assert.ok(!/[�中文]/.test(result.text));
		} finally { model.dispose(); }
	});

	test('keeps a Windows newline intact at the byte limit in files, closed selections and editor selections', async () => {
		const prefix = '中' + 'x'.repeat(24 * 1024 - 4);
		const content = prefix + '\r\nY';
		const model = createTextModel(content);
		const { files, reads } = fixture({ '/whole': content, '/closed': content });
		try {
			for (const entry of [file('/whole'), selection('/closed', new Range(1, 1, 2, 2)), selection('/live', new Range(1, 1, 2, 2))]) {
				const fragments: (string | undefined)[] = [];
				const result = await resolveStudioAttachments([entry], files, CancellationToken.None,
					{ getModel: uri => uri.path === '/live' ? model : null, isDirty: () => false }, undefined,
					(source, _uri, text) => {
						assert.strictEqual(source.treatment, 'truncated');
						assert.strictEqual(source.bytes, 24 * 1024 - 1);
						fragments.push(text);
					});
				assert.deepStrictEqual(fragments, [prefix]);
				assert.ok(result.text.endsWith(prefix));
			}
			assert.deepStrictEqual(reads.map(read => read.length), [24 * 1024 + 1, 4 * 1024 * 1024 + 1]);
		} finally { model.dispose(); }
	});

	test('leaves the last byte for a later attachment if a CRLF cannot fit, but preserves a standalone CR', async () => {
		const { files } = fixture({
			'/one': 'a'.repeat(24 * 1024 - 1) + '\rX', '/two': 'b'.repeat(24 * 1024 - 1), '/three': '\r\n', '/four': 'z'
		});
		for (const third of [file('/three'), selection('/three', new Range(1, 1, 2, 1))]) {
			const result = await resolveStudioAttachments([file('/one'), file('/two'), third, file('/four')], files, CancellationToken.None);
			assert.ok(result.text.includes('a\r') && result.text.endsWith('\nz') && !result.text.includes('three'));
			assert.strictEqual(result.warnings.length, 2);
			assert.match(result.warnings[1], /three.*上限/);
		}
	});

	test('passes only the clean, clipped editor selection to input verification, never a draft or an unsent tail', async () => {
		const prefix = '甲Z'.repeat(6144);
		const content = 'outside\r\n' + prefix + 'TAIL';
		const model = createTextModel(content);
		const { files, reads } = fixture();
		try {
			for (const dirty of [false, true, undefined]) {
				const fragments: (string | undefined)[] = [];
				const result = await resolveStudioAttachments([
					selection('/live.txt', new Range(2, 1, 2, prefix.length + 5)),
				], files, CancellationToken.None, { getModel: () => model, isDirty: dirty === undefined ? undefined : () => dirty },
				undefined, (source, _uri, text) => {
					assert.strictEqual(source.bytes, 24 * 1024);
					assert.strictEqual(source.treatment, 'truncated');
					fragments.push(text);
				});
				assert.ok(result.text.endsWith(prefix) && !/TAIL|outside/.test(result.text));
				assert.deepStrictEqual(fragments, [dirty === false ? prefix : undefined]);
			}
			assert.strictEqual(reads.length, 0);
		} finally { model.dispose(); }
	});

	test('retains the selection kind without reading or inventing a range for skipped inputs', async () => {
		const full = 'a'.repeat(24 * 1024);
		const { files, reads } = fixture({ '/one': full, '/two': full });
		const skipped: unknown[] = [];
		const range = new Range(2, 1, 2, 3);
		await resolveStudioAttachments([
			{ ...selection('/picker', range), omittedState: OmittedState.Full },
			file('/one'), file('/two'), selection('/over', range)
		], files, CancellationToken.None, undefined, undefined, (source, _resource, text) => {
			if (source.treatment === 'omitted') { skipped.push([source.variable, source.kind, source.line, source.endLine, text]); }
		});
		assert.deepStrictEqual(skipped, [[0, 'selection', undefined, undefined, undefined], [3, 'selection', undefined, undefined, undefined]]);
		assert.deepStrictEqual(reads.map(read => read.path), ['/one', '/two']);
	});

	test('preserves a spare byte when the next selected character cannot fit', async () => {
		const { files } = fixture({
			'/one': 'a'.repeat(24 * 1024), '/two': 'b'.repeat(24 * 1024 - 1), '/three': '中', '/four': 'z'
		});
		const result = await resolveStudioAttachments([
			file('/one'), file('/two'), selection('/three', new Range(1, 1, 1, 2)), file('/four')
		], files, CancellationToken.None);
		assert.ok(result.text.endsWith('\nz') && !result.text.includes('three'));
		assert.strictEqual(result.warnings.length, 1);
		assert.match(result.warnings[0], /three.*上限/);
	});

	test('stops an oversized stream at the local scan limit without sending an unrelated prefix', async () => {
		const { files } = fixture();
		const huge = 4 * 1024 * 1024 + 10;
		const stream = newWriteableBufferStream();
		let stopped = false;
		files.readFileStream = async (uri, options, token) => {
			token?.onCancellationRequested(() => { stopped = true; });
			stream.write(VSBuffer.fromString('x'.repeat(huge) + 'end'));
			return { ...await files.readFile(uri, options), value: stream };
		};
		const result = await resolveStudioAttachments([
			selection('/huge', new Range(1, huge + 1, 1, huge + 4))
		], files, CancellationToken.None);
		assert.strictEqual(stopped, true);
		assert.strictEqual(result.text, '');
		assert.match(result.warnings[0], /重新选择/);
	});

	test('cancels a stalled read even when its provider never ends the stream', async () => {
		const { files, reads } = fixture();
		const cts = new CancellationTokenSource();
		const stream = newWriteableBufferStream();
		files.readFileStream = async (uri, options) => {
			stream.write(VSBuffer.fromString('unfinished'));
			setTimeout(() => cts.cancel(), 0);
			return { ...await files.readFile(uri, options), value: stream };
		};
		try {
			await assert.rejects(resolveStudioAttachments([
				selection('/stalled', new Range(1, 1, 1, 5)), file('/next')
			], files, cts.token), /Canceled/);
			assert.deepStrictEqual(reads.map(read => read.path), ['/stalled']);
		} finally { cts.dispose(); }
	});

	test('screens aliases, non-local paths and binary selections before looking up an editor', async () => {
		const { files, reads } = fixture();
		files.realpath = async uri => uri.path.includes('alias') ? URI.file('/private/.env') : uri.path.includes('remote') ? URI.parse('https://example.invalid/test') : uri;
		const lookedUp: string[] = [];
		const result = await resolveStudioAttachments(
			['/a/.env', '/alias.txt', '/remote.txt', '/file.pdf'].map(path => selection(path, new Range(1, 1, 1, 3))),
			files, CancellationToken.None, { getModel: uri => { lookedUp.push(uri.fsPath); return null; } }
		);
		assert.strictEqual(result.warnings.length, 4);
		assert.ok(!result.text.includes('.env') && result.text.includes('仅引用路径'));
		assert.deepStrictEqual(lookedUp, []);
		assert.deepStrictEqual(reads, []);
	});

	test('warns once about an unavailable session reference without reading it or adding it to the request', async () => {
		const { files, reads } = fixture();
		const entry: IChatRequestVariableEntry = { kind: 'sessionReference', id: 'old', name: '旧会话', value: URI.parse('vscode-chat-session://local/old') };
		const result = await resolveStudioAttachments([entry, entry], files, CancellationToken.None);
		assert.strictEqual(result.text, '');
		assert.deepStrictEqual(reads, []);
		assert.strictEqual(result.warnings.length, 1);
		assert.match(result.warnings[0], /未加入.*粘贴/);
	});

	test('uses decoded image bytes MIME and omits unsupported or oversized images', async () => {
		const { files, reads } = fixture();
		const huge = new Uint8Array(5 * 1024 * 1024 + 1); huge.set(png);
		const result = await resolveStudioAttachments([
			{ kind: 'image', id: 'resized', name: 'source.gif', value: png },
			{ kind: 'image', id: 'url', name: 'remote', value: 'https://example.invalid/image.png' },
			{ kind: 'image', id: 'huge', name: 'huge.png', value: huge },
		], files, CancellationToken.None);
		assert.strictEqual(reads.length, 0);
		assert.strictEqual(result.images.length, 1);
		assert.deepStrictEqual(result.images[0].source, { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' });
		assert.strictEqual(result.warnings.length, 2);
	});

	test('only an unambiguous local image reference identifies the project without adding a path to the prompt or receipt', async () => {
		const { files, reads } = fixture();
		const image = (id: string, ...uris: URI[]): IChatRequestVariableEntry => ({
			kind: 'image', id, name: 'sample.png', value: png, references: uris.map(reference => ({ kind: 'reference', reference }))
		});
		const a = URI.file('/project-a/sample.png');
		const b = URI.file('/project-b/sample.png');
		const remote = URI.parse('vscode-remote://host/project-a/sample.png');
		const resources: (URI | undefined)[] = [];
		const result = await resolveStudioAttachments([
			image('single', a), image('duplicate', b, URI.parse(b.toString())), image('mixed', a, b),
			image('clipboard'), image('remote', remote), image('both', remote, b), image('shared', URI.parse('file://host/project-b/sample.png')),
		], files, CancellationToken.None, undefined, undefined, (source, resource) => {
			assert.doesNotMatch(JSON.stringify(source), /project-[ab]/);
			resources.push(resource);
		});
		assert.deepStrictEqual(resources, [a, b, undefined, undefined, undefined, undefined, undefined]);
		assert.strictEqual(result.images.length, resources.length);
		assert.doesNotMatch(JSON.stringify(result), /project-[ab]/);
		assert.deepStrictEqual(reads, []);
	});

	test('cancellation after async resolution prevents further reads and delivery', async () => {
		const { files, reads } = fixture();
		const cts = new CancellationTokenSource();
		files.realpath = async uri => { cts.cancel(); return uri; };
		try { await assert.rejects(resolveStudioAttachments([file('/one.txt'), file('/two.txt')], files, cts.token), /Canceled/); }
		finally { cts.dispose(); }
		assert.strictEqual(reads.length, 0);
	});

	test('real agent retains current images through tool continuation but never into the next turn', async () => {
		const deps = createAgentDeps();
		deps.contextService.buildContext = async input => [...input.memory.toMessages(), { role: 'user', content: input.instruction }];
		const requests: AIMessage[][] = [];
		deps.aiModelService.streamChat = (messages, _tools, _options, callbacks) => {
			requests.push(structuredClone(messages));
			if (requests.length === 1) { callbacks.onToolUse('TaskList', {}, 'tasks'); callbacks.onDone('tool_use'); }
			else { callbacks.onToken('done'); callbacks.onDone('end_turn'); }
			return new AbortController();
		};
		const agent = createTestAgent(deps);
		try {
			await agent.run('question with image', { sessionId: 'one', images: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }] });
			assert.ok(requests.slice(0, 2).every(messages => JSON.stringify(messages).includes('iVBORw0KGgo=')));
			await agent.run('next turn', { sessionId: 'two', history: [] });
			assert.ok(!JSON.stringify(requests[2]).includes('iVBORw0KGgo='));
		} finally { agent.dispose(); }
	});

	test('image transport bytes do not inflate text token estimates', () => {
		const image = (data: string): AIMessage[] => [{ role: 'user', content: [{ type: 'text', text: 'image' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] }];
		assert.strictEqual(estimateAgentInputTokens(image('short'), []), estimateAgentInputTokens(image('a'.repeat(1_000_000)), []));
		assert.ok(estimateAgentInputTokens(image('short'), []) >= 8192);
		const payload = (data: string): AIMessage[] => [{ role: 'assistant', content: [{ type: 'tool_use', id: 'write', name: 'write_file', input: { type: 'image', source: { type: 'base64', data } } }] }];
		assert.ok(estimateAgentInputTokens(payload('a'.repeat(1_000_000)), []) > estimateAgentInputTokens(payload('short'), []) + 100_000, 'image-shaped tool arguments are still text');
	});

	test('restores attached text only for unambiguous unchanged native request identity', () => {
		const archived = [{ requestId: 'one', sourceUserMessage: 'question', userMessage: 'question\nattached content', assistantMessage: 'answer', timestamp: 1 }];
		const history = [{ requestId: 'one', userMessage: 'question', assistantMessage: 'answer' }, { requestId: 'one', userMessage: 'edited', assistantMessage: 'answer' }, { requestId: 'two', userMessage: 'question', assistantMessage: 'answer' }];
		assert.deepStrictEqual(mergeArchivedReasoning(history, archived).map(turn => turn.userMessage), ['question\nattached content', 'edited', 'question']);
		assert.strictEqual(mergeArchivedReasoning(history, [...archived, ...archived])[0].userMessage, 'question');
	});
});

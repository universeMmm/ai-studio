/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CancellationToken } from '../../../src/vs/base/common/cancellation.js';
import { hash } from '../../../src/vs/base/common/hash.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { isEqualOrParent } from '../../../src/vs/base/common/resources.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import type { ICodeEditor } from '../../../src/vs/editor/browser/editorBrowser.js';
import { Selection } from '../../../src/vs/editor/common/core/selection.js';
import { EditorType } from '../../../src/vs/editor/common/editorCommon.js';
import { createTextModel } from '../../../src/vs/editor/test/common/testTextModel.js';
import { AIContextService } from '../../../src/vs/platform/ai/browser/aiContextService.js';
import { reviewLocalRules, reviewRootRule } from '../../../src/vs/platform/ai/browser/localRuleReview.js';
import { reviewProjectSettings } from '../../../src/vs/platform/ai/browser/projectSettingsReview.js';
import { type GitInputMatch, type GitInputQuery, gitInputPrefixVersionKey, isGitContextReceipt, isGitInputMatches, isGitInputPrefixBytes, isGitInputQueryList, isGitInputReceipt, maxGitInputPrefixBytes } from '../../../src/vs/platform/ai/common/gitInput.js';
import { InputRecorder, readInputRecord, type InputDocument } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { projectConfigPath } from '../../../src/vs/platform/ai/common/projectConfiguration.js';
import { prepareProjectSettings, type ProjectSettingsBinding } from '../../../src/vs/platform/ai/common/projectSettingsInput.js';
import { localRuleBinding, reviewGitContext, reviewInputCoverage, rootRuleBinding } from '../../../src/vs/platform/ai/common/startReview.js';
import { UserMemoryStore } from '../../../src/vs/platform/ai/common/userMemoryStore.js';
import { captureGitBaseline, captureGitInputs } from '../../../src/vs/platform/ai/node/gitBaseline.js';
import { FileService } from '../../../src/vs/platform/files/common/fileService.js';
import { DiskFileSystemProvider } from '../../../src/vs/platform/files/node/diskFileSystemProvider.js';
import { WorkspaceFolder } from '../../../src/vs/platform/workspace/common/workspace.js';
import { captureInitialGitInputs, gitContextDocumentsMatch, verifyGitContext } from '../../../src/vs/workbench/contrib/aiChat/browser/studioGitInputs.js';
import { StudioEditorContext } from '../../../src/vs/workbench/contrib/aiDiffApply/browser/studioEditorContext.js';
import type { IEditorService } from '../../../src/vs/workbench/services/editor/common/editorService.js';
import { createAgentDeps, createTestAgent } from './helpers/testMocks.js';

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const name = 'src/选中 File.ts';
const file = digest(name);
const range = [1, 3, 2, 2] as const;
const source = '\uFEFF👋甲\r\n乙下行\r\n';
const query = { file, range };

function binding(match: GitInputMatch | null, text: string) {
	assert.ok(match);
	assert.match(match.version, /^[a-f0-9]{64}$/);
	assert.deepEqual(match, { file: match.file, version: match.version, binding: digest(match.version + '\0' + text) });
	return match;
}

suite('Git input versions from a single tracked-file read', () => {
	let root: string;
	const path = (relative: string) => join(root, relative);
	const scope = () => ({ roots: [URI.file(root)], isCurrent: () => true });
	const capture = (queries: readonly GitInputQuery[] = [query]) => captureGitInputs(scope(), new AbortController().signal, queries);
	const git = (args: string[], input?: string | Buffer) => execFileSync('/usr/bin/git', args, {
		cwd: root, shell: false, timeout: 5000, stdio: 'pipe', input,
		env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' },
	}).toString().trim();

	async function stage(relative: string, text: string | Buffer) {
		await writeFile(path(relative), text);
		const oid = git(['hash-object', '-w', '--stdin'], text);
		git(['update-index', '--add', '--cacheinfo', '100644', oid, relative]);
	}

	setup(async function () {
		if (!['darwin', 'linux'].includes(process.platform)) { this.skip(); }
		root = await realpath(await mkdtemp(join(tmpdir(), 'studio 输入 fixture-')));
		git(['init', '--quiet', '--template=']);
		await mkdir(path('src'));
		await stage(name, source);
		await chmod(path(name), 0o644);
		const author = 'Fixture <fixture@example.invalid> 1234567890 +0000\n';
		const commit = git(['hash-object', '-t', 'commit', '-w', '--stdin'],
			'tree ' + git(['write-tree']) + '\nauthor ' + author + 'committer ' + author + '\nfixture\n');
		git(['update-ref', 'HEAD', commit]);
	});
	teardown(async () => { if (root) { await rm(root, { recursive: true, force: true }); } });

	test('binds the retrieved CRLF range in the agent system message, excluding a stale hit on the same file', async () => {
		const baseline = (await capture([])).baseline;
		assert.ok(baseline.ok);
		const recorder = new InputRecorder('session', 'retrieval');
		recorder.source({ kind: 'instruction', treatment: 'included' });
		recorder.data.baseline = baseline;
		const uri = URI.file(root);
		let reads = 0;
		const queries: GitInputQuery[] = [];
		recorder.expectGitInputs('read snippet', [], (inputs, slots) => verifyGitContext(uri, baseline, inputs, slots, async batch => {
			reads++;
			queries.push(...batch);
			return capture(batch);
		}));
		const deps = createAgentDeps();
		deps.workspaceContextService.getWorkspace = () => ({ id: 'fixture', folders: [new WorkspaceFolder({ uri, name: 'repo', index: 0 })] });
		const context = new AIContextService({ _serviceBrand: undefined, readActiveEditor: () => undefined }, deps.fileService, deps.logService,
			deps.workspaceContextService, new UserMemoryStore(deps.fileService, deps.logService));
		deps.contextService = context;
		Object.defineProperty(deps.indexService, 'isReady', { value: true });
		const text = '👋甲\r\n乙下行';
		const hit = { filePath: name, startLine: 1, endLine: 2, content: text + '\r', score: 1 };
		deps.indexService.search = async () => [hit, { ...hit, content: hit.content.replace('甲', '假') }];
		let prompt = '';
		deps.aiModelService.streamChat = (messages, tools, options, callbacks) => {
			prompt = String(messages[0].content);
			const trace = new ModelRequestTrace('openai', options.onRequestTrace!);
			trace.submitted(JSON.stringify({ messages, tools }));
			trace.response(200);
			callbacks.onToken('ok');
			callbacks.onDone('end_turn');
			return new AbortController();
		};
		const agent = createTestAgent(deps);
		try {
			await agent.run('read snippet', { inputRecorder: recorder });
			assert.ok(prompt.includes(text + '\r\n```') && prompt.includes('👋假'));
			assert.equal(reads, 1);
			const expected = { file, range: [1, 1, 2, 4] };
			assert.deepEqual(queries, [expected, expected]);
			const raw = JSON.stringify(recorder.data);
			assert.ok(!raw.includes(name) && !raw.includes(root) && !raw.includes('👋'));
			const saved = readInputRecord(JSON.parse(raw), 'session', 'retrieval');
			assert.ok(saved?.gitContext);
			assert.deepEqual(saved.gitContext.versions.map(item => item.source), [1]);
			assert.equal(saved.sources[1].bytes, Buffer.byteLength(text));
			const result = await capture(saved.gitContext.versions.map(item => item.query));
			assert.deepEqual(reviewGitContext(saved, result.baseline, result.matches), [
				{ kind: 'retrieval', state: 'same', source: 1, line: 1, endLine: 2, truncated: false },
			]);
		} finally { agent.dispose(); context.dispose(); }
	});

	test('detects an ignored project configuration appearing and changing only its tool restriction while the Git fingerprint stays identical', async () => {
		await stage('.gitignore', '/.ai-studio/\n');
		const initial = (await capture([])).baseline;
		assert.ok(initial.ok && initial.kind === 'fingerprint');
		const uri = URI.file(root);
		const folder = new WorkspaceFolder({ uri, name: 'repo', index: 0 });
		const { repository } = initial;
		const question = digest('Review the project');
		const prepare = async (text: string | null): Promise<ProjectSettingsBinding> => ({
			repository, question, root: hash(uri.toString()),
			...await prepareProjectSettings(repository, question, uri, text === null ? null : digest(text)),
		});
		const store = new DisposableStore();
		try {
			const { logService } = createAgentDeps();
			const files = store.add(new FileService(logService));
			store.add(files.registerProvider('file', store.add(new DiskFileSystemProvider(logService))));
			const compare = async (settings: ProjectSettingsBinding) => {
				assert.deepEqual((await capture([])).baseline, initial);
				return reviewProjectSettings(settings, files, folder, CancellationToken.None, () => true);
			};
			const absent = await prepare(null);
			assert.equal(await compare(absent), 'same');
			await mkdir(path('.ai-studio'));
			const config = path(projectConfigPath);
			const text = JSON.stringify({ version: 1, disabledTools: ['edit_file'] });
			await writeFile(config, text);
			assert.equal(git(['check-ignore', '--', projectConfigPath]), projectConfigPath);
			assert.equal(await compare(absent), 'different');
			const present = await prepare(text);
			assert.equal(await compare(present), 'same');
			// Even the byte length and the disabled tool count are unchanged.
			await writeFile(config, text.replace('edit_file', 'read_file'));
			assert.equal(await compare(present), 'different');
			await unlink(config);
			assert.equal(await compare(present), 'unavailable');
			assert.equal(await compare(absent), 'same');
		} finally { store.dispose(); }
	});

	test('checks local rules independently of a matching tracked rule without another model call or a new Git query', () => checkLocalRules(false));
	test('detects the first local rule even when the real Git baseline and the tracked rule still match', () => checkLocalRules(true));

	test('detects an ignored root rule when Git counts, tracked inputs and all saved fingerprints still match', () => checkLocalRules(true, 'root'));
	test('detects a newly effective ignored subdirectory rule even when the tracked fallback is unchanged', () => checkLocalRules(true, 'nested'));

	async function checkLocalRules(initiallyEmpty: boolean, ignored?: 'root' | 'nested') {
		const uri = URI.file(root);
		const nested = ignored === 'nested';
		const target = nested ? URI.joinPath(uri, name) : undefined;
		const dir = path('.ai-studio/rules');
		const local = join(dir, '10-本地.md');
		const text = '\uFEFF\r\n  PRIVATE_RULE_甲  \r\n';
		await stage('AGENTS.md', text);
		if (nested) { await stage('src/AGENTS.md', 'PRIVATE_CHILD_FALLBACK'); }
		if (ignored) {
			await stage('.gitignore', '/notes.cache\n/AISTUDIO.md\n/AGENT.md\n/CLAUDE.md\n/src/AGENT.md\n');
			await writeFile(path('notes.cache'), 'PRIVATE_NEW_RULE');
		}
		const initial = (await capture([])).baseline;
		assert.ok(initial.ok);
		if (ignored) { assert.equal(initial.ignored, 1); }
		if (!initiallyEmpty) {
			await mkdir(dir, { recursive: true });
			await writeFile(local, text);
			await writeFile(join(dir, '20-空 格.md'), '\tPRIVATE_RULE_乙\n');
			assert.deepEqual((await capture([])).baseline, initial);
		}

		const store = new DisposableStore();
		try {
			const deps = createAgentDeps();
			deps.workspaceContextService.getWorkspace = () => ({ id: 'fixture', folders: [new WorkspaceFolder({ uri, name: 'repo', index: 0 })] });
			const files = store.add(new FileService(deps.logService));
			store.add(files.registerProvider('file', store.add(new DiskFileSystemProvider(deps.logService))));
			// Never consult the host's home directory while assembling the test prompt.
			const real = files.realpath.bind(files);
			files.realpath = async target => isEqualOrParent(target, uri) ? real(target) : undefined;
			deps.contextService = store.add(new AIContextService({ _serviceBrand: undefined, readActiveEditor: () => undefined }, files,
				deps.logService, deps.workspaceContextService, new UserMemoryStore(deps.fileService, deps.logService)));
			const delivered: string[] = [];
			deps.aiModelService.streamChat = (messages, tools, options, callbacks) => {
				delivered.push(String(messages[0].content));
				const trace = new ModelRequestTrace('openai', options.onRequestTrace!);
				trace.submitted(JSON.stringify({ messages, tools }));
				trace.response(200);
				callbacks.onToken('ok');
				callbacks.onDone('end_turn');
				return new AbortController();
			};
			const docs: InputDocument[] = [];
			const recorder = new InputRecorder('session', 'rules', refs => docs.push(...refs));
			recorder.data.baseline = initial;
			recorder.source({ kind: 'instruction', treatment: 'included' });
			const instruction = nested ? '打开“' + name + '”' : 'Review these rules';
			const queries: GitInputQuery[] = [];
			recorder.expectGitInputs(instruction, [], (inputs, slots) => verifyGitContext(uri, initial, inputs, slots, async batch => {
				queries.push(...batch);
				return capture(batch);
			}), { text: instruction, version: digest(instruction), profile: 'local-profile' });
			await store.add(createTestAgent(deps)).run(instruction, { inputRecorder: recorder, project: { root: uri, trusted: true, target } });
			const heading = '\n### AGENTS.md (AGENTS.md)\nPRIVATE_RULE_甲\n';
			if (initiallyEmpty) {
				assert.ok(delivered[0].includes(heading));
				assert.doesNotMatch(delivered[0], /10-本地|20-空 格/);
			} else {
				assert.ok(delivered[0].includes('\n### 10-本地\nPRIVATE_RULE_甲\n\n### 20-空 格\nPRIVATE_RULE_乙\n' + heading));
			}
			if (nested) { assert.ok(delivered[0].includes('PRIVATE_CHILD_FALLBACK')); }
			assert.deepEqual(queries.map(query => query.file), nested ? [digest('AGENTS.md'), digest('src/AGENTS.md')] : [digest('AGENTS.md')]);
			const raw = JSON.stringify(recorder.data);
			assert.doesNotMatch(raw, /10-本地|空 格|PRIVATE|AGENTS|\.ai-studio|选中 File|src\//);
			const record = readInputRecord(JSON.parse(raw), 'session', 'rules');
			const rules = localRuleBinding(record);
			assert.ok(record && rules && await gitContextDocumentsMatch(uri, record, docs));
			assert.equal(record.localRules?.v, initiallyEmpty ? 2 : 1);
			assert.equal(reviewInputCoverage(record, initial, []).automatic.included, 0);
			const compare = async () => {
				const result = await capture(queries);
				assert.deepEqual(result.baseline, initial);
				assert.deepEqual(reviewGitContext(record, result.baseline, result.matches).map(item => item.state), nested ? ['same', 'same'] : ['same']);
				return reviewLocalRules(rules, uri, docs, files, CancellationToken.None, () => true);
			};
			assert.equal(await compare(), 'same');
			if (ignored) {
				const rootRule = rootRuleBinding(record);
				assert.ok(rootRule);
				const review = () => reviewRootRule(rootRule, uri, 'local-profile', 'session', docs, files, CancellationToken.None, () => true);
				const read = files.readFile.bind(files);
				const reads: string[] = [];
				files.readFile = async (target, ...args) => { reads.push(target.path); return read(target, ...args); };
				assert.equal(await review(), 'same');
				let previous = 'notes.cache';
				for (const name of nested ? ['src/AGENT.md', 'notes.cache'] : ['AISTUDIO.md', 'CLAUDE.md', 'AGENT.md', 'notes.cache']) {
					await rename(path(previous), path(name));
					previous = name;
					assert.equal(await compare(), 'same');
					assert.deepEqual(await review(), name === 'AGENT.md' ? 'different' : name === 'notes.cache' ? 'same' : { changed: [name] });
				}
				assert.deepEqual(reads, []);
				assert.equal(delivered.length, 1);
				assert.doesNotMatch(delivered[0], /PRIVATE_NEW_RULE/);
				return;
			}
			if (initiallyEmpty) { await mkdir(dir, { recursive: true }); }
			await writeFile(local, initiallyEmpty ? text : text.replace('  \r\n', ' \t\r\n'));
			assert.equal(await compare(), 'different');
			await unlink(local);
			assert.equal(await compare(), initiallyEmpty ? 'same' : 'unavailable');
			assert.equal(delivered.length, 1);
		} finally { store.dispose(); }
	}

	test('a live cursor shares one authorized read, reaches the wire as metadata and survives reload until its file changes', async () => {
		const uri = URI.file(root);
		const model = createTextModel(source, null, {}, URI.joinPath(uri, name));
		const selection = new Selection(2, 3, 2, 3);
		const editor = upcastPartial<ICodeEditor>({
			getEditorType: () => EditorType.ICodeEditor, getModel: () => model, getSelection: () => selection, getSelections: () => [selection],
		});
		const editors = upcastPartial<IEditorService>({ activeTextEditorControl: editor });
		const deps = createAgentDeps();
		deps.workspaceContextService.getWorkspace = () => ({ id: 'fixture', folders: [new WorkspaceFolder({ uri, name: 'repo', index: 0 })] });
		const context = new AIContextService(new StudioEditorContext(editors), deps.fileService, deps.logService,
			deps.workspaceContextService, new UserMemoryStore(deps.fileService, deps.logService));
		deps.contextService = context;
		const instruction = 'inspect active position';
		let prompt = '';
		deps.aiModelService.streamChat = (messages, tools, options, callbacks) => {
			prompt = String(messages[0].content);
			const trace = new ModelRequestTrace('openai', options.onRequestTrace!);
			trace.submitted(JSON.stringify({ messages, tools }));
			trace.response(200);
			callbacks.onToken('ok');
			callbacks.onDone('end_turn');
			return new AbortController();
		};
		const agent = createTestAgent(deps);
		try {
			const reads: (readonly GitInputQuery[])[] = [];
			const lookup = (queries: readonly GitInputQuery[]) => { reads.push(queries); return capture(queries); };
			const first = await captureInitialGitInputs(uri, [], () => editors, lookup);
			const baseline = first.baseline;
			assert.ok(baseline?.ok && first.cursor);
			const documents: InputDocument[] = [];
			const recorder = new InputRecorder('session', 'cursor', refs => documents.push(...refs));
			recorder.source({ kind: 'instruction', treatment: 'included' });
			recorder.data.baseline = baseline;
			recorder.expectGitInputs(instruction, [], (inputs, slots) => verifyGitContext(uri, baseline, inputs, slots, lookup, first.cursor),
				{ text: instruction, version: digest(instruction) });
			await agent.run(instruction, { inputRecorder: recorder });
			assert.match(prompt, /Cursor: line 2, col 3\n/);
			assert.doesNotMatch(prompt, /Selection:|👋|乙下行/);
			assert.deepEqual(reads, [[{ file, cursor: [2, 3] }]]);
			const persisted = JSON.stringify(recorder.data);
			assert.ok(!persisted.includes(root) && !persisted.includes(name) && !persisted.includes('乙下行') && !persisted.includes('binding'));
			const saved = readInputRecord(JSON.parse(persisted), 'session', 'cursor');
			assert.ok(saved?.gitContext && await gitContextDocumentsMatch(uri, saved, documents));
			const observe = async () => {
				const result = await capture(saved.gitContext!.versions.map(item => item.query));
				return reviewGitContext(saved, result.baseline, result.matches);
			};
			assert.deepEqual(await observe(), [{ source: 1, kind: 'editor', state: 'same', line: 2, endLine: 2, cursorColumn: 3, truncated: false }]);
			await writeFile(path(name), source.replace('甲', '丙'));
			assert.equal((await observe())[0].state, 'different');
			await unlink(path(name));
			assert.equal((await observe())[0].state, 'unavailable');
		} finally { agent.dispose(); context.dispose(); model.dispose(); }
	});

	test('matches only the exact relative path, strips BOM and preserves UTF-16 offsets and CRLF', async () => {
		const queries: GitInputQuery[] = [
			{ file: digest(name.toLowerCase()) }, { file }, query, { file: digest(path(name)) }, query,
			{ file, range: [1, 2, 1, 3] }, { file, range: [1, 1, 1, 2] }, { file, range: [2, 1, 2, 6] },
			{ file, range: [4, 1, 4, 2] }, { file, range: [1, 1, 3, 1] },
		];
		const before = await readFile(path('.git/index'));
		const result = await capture(queries);
		assert.ok(result.baseline.ok);
		assert.deepEqual(result.baseline, await captureGitBaseline(scope(), new AbortController().signal));
		assert.ok(isGitInputMatches(result.matches, queries));
		const matches = result.matches;
		const whole = binding(matches[1], source.slice(1));
		const selected = binding(matches[2], '甲\r\n乙');
		const spanning = binding(matches[9], source.slice(1));
		assert.notEqual(whole.version, spanning.version);
		assert.notEqual(whole.version, selected.version);
		assert.deepEqual(matches, [null, whole, selected, null, selected, null, null, null, null, spanning]);
		assert.deepEqual(await readFile(path('.git/index')), before);
		const serialized = JSON.stringify(result);
		for (const privateValue of [root, name, '乙下行', digest('甲\r\n乙'), digest(source)]) {
			assert.ok(!serialized.includes(privateValue));
		}
	});

	test('a cursor is an automatic position only, never a selection, a PDF or an attachment prefix', () => {
		const cursor = [1, 3] as const;
		const point = { file, cursor };
		const version = digest('version');
		const match = { file, version, binding: digest('file') };
		const context = { v: 1, attempt: 1, versions: [{ source: 1, query: point, version, cursorScope: digest('turn') }] };
		assert.ok(!isGitContextReceipt({ ...context, versions: [{ source: 1, query: point, version }] }));
		assert.ok(!isGitContextReceipt({ ...context, versions: [{ ...context.versions[0], cursorScope: 'file.ts' }] }));
		assert.ok(isGitInputQueryList([point, query]));
		assert.ok(isGitContextReceipt(context, 15));
		assert.ok(!isGitContextReceipt(context, 16));
		assert.ok(!isGitInputReceipt({ v: 1, attempt: 1, versions: [{ variable: 0, query: point, version }] }));
		assert.ok(isGitInputMatches([match], [point]));
		assert.ok(!isGitInputMatches([{ ...match, prefix: { bytes: maxGitInputPrefixBytes, binding: version } }], [point]));
		assert.ok(!isGitInputQueryList([{ file, range: [1, 3, 1, 3] }]));
		for (const invalid of [null, [], [1], [1, 1, 1], [1, 2, 1, 3], [1, 0], [0, 1], [1, -1], [1, 1.1], [1, undefined],
			[1, NaN], [1, 4 * 1024 * 1024 + 2], ['1', 1], [true, 1], Array(2), Object.assign([1, 3], { path: name })]) {
			assert.ok(!isGitInputQueryList([{ file, cursor: invalid }]));
		}
		for (const invalid of [{ ...point, range }, { ...point, pdf: { start: 1, end: 1 } }, { ...point, prefixBytes: 1 },
			{ ...point, path: name }, { ...point, range: undefined }, Object.assign(Object.create({ cursor }), { file })]) {
			assert.ok(!isGitInputQueryList([invalid]));
			assert.ok(!isGitContextReceipt({ v: 1, attempt: 1, versions: [{ source: 1, query: invalid, version }] }));
		}
	});

	test('binds each cursor to the decoded file and its own UTF-16 position without splitting CRLF or a surrogate', async () => {
		const cursor: [number, number] = [1, 3];
		const point = (line: number, column: number) => ({ file, cursor: [line, column] as const });
		const queries = [{ file, cursor }, point(1, 3), point(1, 1), point(1, 4), point(2, 4), point(3, 1),
			point(1, 2), point(1, 5), point(2, 5), point(3, 2), point(4, 1), { file }, query];
		const index = await readFile(path('.git/index'));
		const pending = capture(queries);
		cursor[1] = 2;
		const { baseline, matches } = await pending;
		assert.ok(baseline.ok);
		assert.deepEqual(matches[0], matches[1]);
		const text = source.slice(1);
		const points = matches.slice(1, 6).map(match => binding(match, text));
		assert.deepEqual(matches.slice(6, 11), Array(5).fill(null));
		const whole = binding(matches[11], text);
		const selection = binding(matches[12], '甲\r\n乙');
		assert.equal(new Set([...points, whole, selection].map(entry => entry.version)).size, 7);
		const raw = JSON.stringify(matches);
		for (const privateValue of [name, root, '乙下行', digest(source), digest(text)]) { assert.ok(!raw.includes(privateValue)); }
		assert.deepEqual(await readFile(path('.git/index')), index);
	});

	test('a cursor on an empty file survives only at 1:1 and rechecks the entire current file without giving a prefix', async () => {
		const first = { file, cursor: [1, 1] as const };
		const read = async () => (await capture([first])).matches[0];
		await writeFile(path(name), '');
		const queries = [first, { file, cursor: [1, 2] as const }, { file, cursor: [2, 1] as const }];
		const empty = await capture(queries);
		const initial = binding(empty.matches[0], '');
		assert.deepEqual(empty.matches, [initial, null, null]);
		const long = 'x'.repeat(maxGitInputPrefixBytes + 1);
		await writeFile(path(name), long);
		const current = binding(await read(), long);
		assert.notEqual(current.version, initial.version);
		await writeFile(path(name), long + '!');
		assert.notEqual(binding(await read(), long + '!').version, current.version);
		await writeFile(path(name), long);
		await chmod(path(name), 0o600);
		assert.notEqual(binding(await read(), long).version, current.version);
		await writeFile(path('replacement'), long);
		await chmod(path('replacement'), 0o644);
		await rename(path('replacement'), path(name));
		assert.notEqual(binding(await read(), long).version, current.version);
		await unlink(path(name));
		assert.equal(await read(), null);
	});

	test('cursor checks cannot resolve binary, malformed, excluded, untracked or unapproved inputs', async () => {
		await stage('doc.pdf', '%PDF-1.7');
		await stage('data.ts', Buffer.from([0xff]));
		await stage('binary.txt', 'first\n\0binary');
		await stage('.gitignore', 'ignored.ts\n');
		await writeFile(path('ignored.ts'), source);
		await writeFile(path('copy.ts'), source);
		const queries = ['doc.pdf', 'data.ts', 'binary.txt', 'ignored.ts', 'copy.ts', '../unrelated.ts', name]
			.map(relative => ({ file: digest(relative), cursor: [1, 1] as const }));
		const result = await capture(queries);
		assert.ok(result.baseline.ok);
		assert.deepEqual(result.matches, [...Array(6).fill(null), binding(result.matches[6], source.slice(1))]);
		assert.deepEqual(await captureGitInputs(scope(), AbortSignal.abort(), queries), { baseline: { ok: false, reason: 'cancelled' }, matches: [] });
		assert.deepEqual(await captureGitInputs({ ...scope(), isCurrent: () => false }, new AbortController().signal, queries),
			{ baseline: { ok: false, reason: 'scope' }, matches: [] });
	});

	test('uses exact UTF-8 prefixes after stripping the BOM and selecting the requested UTF-16 range', async () => {
		const mutable = { ...query, prefixBytes: 3 };
		const pending = capture([
			{ file }, { file, prefixBytes: 4 }, { file, prefixBytes: 3 }, query, mutable,
			...[5, 6, 8, 9].map(prefixBytes => ({ ...query, prefixBytes })),
		]);
		mutable.prefixBytes = 5;
		const { baseline, matches } = await pending;
		assert.ok(baseline.ok);
		const whole = binding(matches[0], source.slice(1));
		const wave = binding(matches[1], '👋');
		assert.equal(wave.version, digest(gitInputPrefixVersionKey(whole.version, 4)));
		assert.equal(matches[2], null); // Within the four-byte emoji.
		const selected = binding(matches[3], '甲\r\n乙');
		const first = binding(matches[4], '甲');
		const second = binding(matches[5], '甲\r\n');
		assert.equal(first.version, digest(gitInputPrefixVersionKey(selected.version, 3)));
		assert.equal(second.version, digest(gitInputPrefixVersionKey(selected.version, 5)));
		assert.equal(new Set([first.version, second.version, selected.version]).size, 3);
		// Inside 乙, the complete selection, and past the end of the selection.
		assert.deepEqual(matches.slice(6), [null, null, null]);
	});

	test('precomputes only the largest complete UTF-8 prefix at the default budget and binds the unread tail', async () => {
		const limit = maxGitInputPrefixBytes;
		const lead = 'x'.repeat(limit - 3);
		const text = lead + '😀' + 'PRIVATE_TAIL';
		await writeFile(path(name), 'abc' + text);
		const selected: GitInputQuery = { file, range: [1, 4, 1, text.length + 4] };
		const queries: GitInputQuery[] = [
			{ file }, { file, prefixBytes: limit },
			selected, { ...selected, prefixBytes: limit - 3 }, { ...selected, prefixBytes: limit },
			{ file, range: [1, 1, 1, limit + 1] },
		];
		const first = await capture(queries);
		assert.ok(first.baseline.ok && isGitInputMatches(first.matches, queries));
		const [whole, fullPrefix, rangeMatch, rangePrefix, invalid, exact] = first.matches;
		assert.ok(whole && rangeMatch);
		for (const [match, partial, content, part] of [[whole, fullPrefix, 'abc' + text, 'abc' + lead], [rangeMatch, rangePrefix, text, lead]] as const) {
			const bytes = Buffer.byteLength(part);
			const expected = binding(partial, part);
			assert.equal(expected.version, digest(gitInputPrefixVersionKey(match.version, bytes)));
			assert.deepEqual(match, {
				file, version: match.version, binding: digest(match.version + '\0' + content),
				prefix: { bytes, binding: expected.binding },
			});
		}
		assert.equal(invalid, null);
		binding(exact, 'abc' + lead);
		const serialized = JSON.stringify(first);
		for (const privateValue of [root, name, 'PRIVATE_TAIL', 'xxxx', digest(lead), digest(text)]) {
			assert.ok(!serialized.includes(privateValue));
		}
		await writeFile(path(name), 'abc' + text.slice(0, -1) + 'Z');
		const changed = await capture(queries);
		assert.notEqual(binding(changed.matches[3], lead).version, rangePrefix?.version);
		assert.notEqual(changed.matches[2]?.prefix?.binding, rangeMatch.prefix?.binding);
	});

	test('precomputes a revealable prefix before CRLF while preserving exact byte queries from older records', async () => {
		const limit = maxGitInputPrefixBytes;
		const lead = '甲' + 'x'.repeat(limit - 4);
		await writeFile(path(name), lead + '\r\nY');
		const queries = [{ file }, { file, prefixBytes: limit - 1 }, { file, prefixBytes: limit }];
		const { matches } = await capture(queries);
		assert.ok(isGitInputMatches(matches, queries));
		const [whole, current, legacy] = matches;
		assert.deepEqual(whole?.prefix, { bytes: limit - 1, binding: binding(current, lead).binding });
		binding(legacy, lead + '\r');
	});

	test('rejects malformed prefix counts and disallows nested or out-of-budget bindings', () => {
		const limit = maxGitInputPrefixBytes;
		assert.equal(limit, 24 * 1024);
		const match = { file, version: digest('version'), binding: digest('selection') };
		const prefix = { bytes: limit, binding: digest('partial') };
		assert.ok(isGitInputQueryList([{ ...query, prefixBytes: 1 }, { file, prefixBytes: limit }]));
		assert.ok(isGitInputMatches([{ ...match, prefix }], [query]));
		assert.equal(isGitInputMatches([{ ...match, prefix }], [{ ...query, prefixBytes: 4 }]), false);
		for (const value of [0, -1, 1.5, NaN, Infinity, limit + 1, null, undefined, true, '3', []]) {
			assert.equal(isGitInputPrefixBytes(value), false);
			assert.equal(isGitInputQueryList([{ ...query, prefixBytes: value }]), false);
		}
		for (const value of [null, undefined, false, { ...prefix, bytes: limit - 4 }, { ...prefix, bytes: limit + 1 },
			{ ...prefix, binding: 'invalid' }, { ...prefix, content: source }, { binding: prefix.binding }, Object.create(prefix)]) {
			assert.equal(isGitInputMatches([{ ...match, prefix: value }], [query]), false);
		}
	});

	test('binds mode, full content and file identity even when selected text stays unchanged', async () => {
		const first = await capture();
		const original = binding(first.matches[0], '甲\r\n乙');
		// Backdating before birth also rewrites birthtime on APFS.
		const later = Date.now() / 1000 + 60;
		await utimes(path(name), later, later);
		assert.deepEqual(await capture(), first);
		await chmod(path(name), 0o755);
		assert.notEqual(binding((await capture()).matches[0], '甲\r\n乙').version, original.version);
		await chmod(path(name), 0o644);
		await writeFile(path(name), source + 'outside the selected range');
		assert.notEqual(binding((await capture()).matches[0], '甲\r\n乙').version, original.version);
		await writeFile(path('replacement'), source, { mode: 0o644 });
		await chmod(path('replacement'), 0o644);
		await rename(path('replacement'), path(name));
		const replaced = await capture();
		assert.ok(first.baseline.ok && replaced.baseline.ok);
		assert.notEqual(replaced.baseline.sourceIdentity, first.baseline.sourceIdentity);
		assert.deepEqual(replaced.baseline, { ...first.baseline, sourceIdentity: replaced.baseline.sourceIdentity });
		assert.notEqual(binding(replaced.matches[0], '甲\r\n乙').version, original.version);
	});

	test('uses saved bytes for staged additions and never falls back to a deleted source, index or ignored file', async () => {
		await stage('added.ts', 'staged version');
		await writeFile(path('added.ts'), 'saved version');
		await stage('.gitignore', 'ignored.ts\n');
		await writeFile(path('ignored.ts'), 'excluded contents');
		await mkdir(path('.ai-studio'));
		await writeFile(path('.ai-studio/history'), 'old conversation');
		await unlink(path(name));
		const queries = [name, 'added.ts', 'ignored.ts', '.ai-studio/history', '../outside.ts'].map(relative => ({ file: digest(relative) }));
		const { baseline, matches } = await capture(queries);
		assert.ok(baseline.ok);
		assert.ok(isGitInputMatches(matches, queries));
		assert.deepEqual(matches, [null, binding(matches[1], 'saved version'), null, null, null]);
		assert.equal(git(['rev-parse', ':' + name]), git(['rev-parse', 'HEAD:' + name]));
		await assert.rejects(readFile(path(name)), { code: 'ENOENT' });
	});

	test('invalid UTF-8 and binary content outside the requested range also prevent a match', async () => {
		await stage('document.pdf', '%PDF-1.7');
		await stage('image.ts', 'first\n\0binary');
		await stage('invalid.ts', Buffer.concat([Buffer.from('first\n'), Buffer.from([0xff])]));
		const queries = ['document.pdf', 'image.ts', 'invalid.ts'].map(relative => ({ file: digest(relative), range: [1, 1, 1, 2] as const }));
		const { baseline, matches } = await capture([...queries, query]);
		assert.ok(baseline.ok);
		assert.deepEqual(matches, [null, null, null, binding(matches[3], '甲\r\n乙')]);
	});

	test('accepts explicit physical PDF pages only, without a text range, prefix binding or automatic receipt', () => {
		const pdf = { start: 2, end: 21 };
		const selection = { file, pdf };
		const version = digest('version');
		assert.ok(isGitInputQueryList([selection, query]));
		assert.ok(!isGitInputReceipt({ v: 1, attempt: 1, versions: [{ variable: 0, query: selection, version }] }));
		assert.ok(isGitInputReceipt({ v: 1, attempt: 1, versions: [{ variable: 0, query: selection, version, pdfScope: digest('scope') }] }));
		assert.ok(!isGitInputReceipt({ v: 1, attempt: 1, versions: [{ variable: 0, query, version, pdfScope: digest('scope') }] }));
		assert.equal(isGitContextReceipt({ v: 1, attempt: 1, versions: [{ source: 0, query: selection, version }] }), false);
		assert.equal(isGitInputMatches([{ file, version, binding: digest('bytes'), prefix: { bytes: maxGitInputPrefixBytes, binding: digest('partial') } }], [selection]), false);
		for (const invalid of [null, undefined, [], '2', { start: 0, end: 1 }, { start: 2, end: 1 }, { start: 1, end: 21 },
			{ start: 1, end: 1.5 }, { ...pdf, path: name }, Object.create(pdf)]) {
			assert.equal(isGitInputQueryList([{ file, pdf: invalid }]), false);
		}
		for (const invalid of [{ ...selection, text: source }, { ...selection, range }, { ...selection, prefixBytes: 1 },
			{ ...selection, prefixBytes: undefined }, Object.assign(Object.create({ pdf }), { file })]) {
			assert.equal(isGitInputQueryList([invalid]), false);
		}
	});

	test('binds the chosen pages and exact binary PDF source even across equal-size writes and identical replacements', async () => {
		const document = 'src/选择.PDF';
		const bytes = Buffer.concat([Buffer.from('%PDF-1.7\nPRIVATE_BODY'), Buffer.from([0, 0xff, 0x80])]);
		await stage(document, bytes);
		const pages = { start: 2, end: 2 };
		const key = digest(document);
		const queries = [
			{ file: key, pdf: pages }, { file: key, pdf: { start: 1, end: 2 } }, { file: key, pdf: { start: 2, end: 3 } },
			{ file: key }, { file: key, range }, { file, pdf: pages }, query,
		];
		const pending = capture(queries);
		pages.start = 1;
		const initial = await pending;
		pages.start = 2;
		assert.ok(initial.baseline.ok && isGitInputMatches(initial.matches, queries));
		const [first, wider, later, ...rest] = initial.matches;
		const original = binding(first, digest(bytes));
		assert.equal(new Set([original.version, binding(wider, digest(bytes)).version, binding(later, digest(bytes)).version]).size, 3);
		assert.deepEqual(rest, [null, null, null, binding(rest[3], '甲\r\n乙')]);
		const raw = JSON.stringify(initial);
		for (const value of [root, document, 'PRIVATE_BODY', digest(bytes)]) { assert.ok(!raw.includes(value)); }
		const recheck = async () => (await capture([queries[0]])).matches[0];
		assert.deepEqual(await recheck(), original);
		const changed = Buffer.from(bytes);
		changed[changed.length - 1] ^= 1;
		await writeFile(path(document), changed);
		assert.notEqual(binding(await recheck(), digest(changed)).version, original.version);
		await writeFile(path(document), bytes);
		assert.deepEqual(await recheck(), original);
		await writeFile(path('replacement'), bytes);
		await rename(path('replacement'), path(document));
		assert.notEqual(binding(await recheck(), digest(bytes)).version, original.version);
		await unlink(path(document));
		assert.equal(await recheck(), null);
	});

	test('ignores identical untracked and excluded PDF copies without shifting mixed inputs', async () => {
		const raw = Buffer.from('%PDF-1.7\nPRIVATE_BODY');
		const pages = { start: 1, end: 1 };
		await stage('source.pdf', raw);
		await stage('.gitignore', 'ignored.pdf\n');
		await writeFile(path('ignored.pdf'), raw);
		await writeFile(path('copy.pdf'), raw);
		const pdf = (relative: string) => ({ file: digest(relative), pdf: pages });
		const { baseline, matches } = await capture([pdf('ignored.pdf'), pdf('source.pdf'), query, pdf('copy.pdf')]);
		assert.ok(baseline.ok && baseline.ignored === 1 && baseline.untracked === 1);
		assert.deepEqual(matches, [null, binding(matches[1], digest(raw)), binding(matches[2], '甲\r\n乙'), null]);
	});

	test('bounds the read per file across 16 queries and snapshots mutable query positions', async () => {
		// Split a UTF-8 scalar across the 64 KiB read boundary. Sixteen reads
		// of this single 4 MiB file would exceed the global 32 MiB budget.
		const prefix = 'a'.repeat(65535) + '😀\n';
		const text = prefix + 'b'.repeat(4 * 1024 * 1024 - Buffer.byteLength(prefix));
		await writeFile(path(name), text);
		const bounds: [number, number, number, number] = [1, 65536, 2, 1];
		const requests: GitInputQuery[] = Array.from({ length: 16 }, (_, i) => ({ file, range: [2, 1, 2, i + 2] as const }));
		requests[0] = { file, range: bounds };
		requests[1] = { file, prefixBytes: 5 };
		requests[2] = { file, cursor: [2, text.length - prefix.length + 1] };
		const pending = capture(requests);
		bounds[1] = 1;
		requests.length = 0;
		const { baseline, matches } = await pending;
		assert.ok(baseline.ok);
		assert.equal(matches.length, 16);
		binding(matches[0], '😀\n');
		binding(matches[1], 'aaaaa');
		binding(matches[2], text);
		for (let i = 3; i < matches.length; i++) { binding(matches[i], 'b'.repeat(i + 1)); }
	});

	test('rejects invalid input before accessing the project and never publishes partial matches', async () => {
		const extra = { file, path: name };
		const unsafe: GitInputQuery[][] = [[{ file: name }], [extra], [{ file, range: [2, 2, 2, 1] }], Array(17).fill(query),
			[{ file, prefixBytes: 0 }], [{ ...query, prefixBytes: maxGitInputPrefixBytes + 1 }],
			[{ file, cursor: [1, 0] }], [{ ...query, cursor: [1, 1] }],
			[{ file, pdf: { start: 0, end: 1 } }], [{ ...query, pdf: { start: 1, end: 1 } }]];
		for (const requests of unsafe) {
			const result = await captureGitInputs({ ...scope(), isCurrent: () => assert.fail('invalid input reached project') }, new AbortController().signal, requests);
			assert.deepEqual(result, { baseline: { ok: false, reason: 'unsafe' }, matches: [] });
		}
		assert.deepEqual(await capture([]), { baseline: await captureGitBaseline(scope(), new AbortController().signal), matches: [] });
		assert.deepEqual(await captureGitInputs(scope(), AbortSignal.abort(), [query]), { baseline: { ok: false, reason: 'cancelled' }, matches: [] });
		assert.deepEqual(await captureGitInputs({ ...scope(), isCurrent: () => false }, new AbortController().signal, [query]),
			{ baseline: { ok: false, reason: 'scope' }, matches: [] });
		await stage('z.ts', 'processed after the first input');
		await writeFile(path('z.ts'), Buffer.alloc(4 * 1024 * 1024 + 1));
		assert.deepEqual(await capture(), { baseline: { ok: false, reason: 'tooLarge' }, matches: [] });
	});
});

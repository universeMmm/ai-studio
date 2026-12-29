/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken } from '../../../src/vs/base/common/cancellation.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { loadAgentInstructions } from '../../../src/vs/platform/ai/browser/aiContextService.js';
import { reviewRootRule } from '../../../src/vs/platform/ai/browser/localRuleReview.js';
import type { AIMessage } from '../../../src/vs/platform/ai/common/aiTypes.js';
import { inputDocumentIdentity, InputRecorder, readInputRecord, type InputDocument } from '../../../src/vs/platform/ai/common/inputRecord.js';
import { ModelRequestTrace } from '../../../src/vs/platform/ai/common/modelRequestTrace.js';
import { rootRuleBinding } from '../../../src/vs/platform/ai/common/startReview.js';
import { SYSTEM_PROMPT } from '../../../src/vs/platform/ai/common/systemPrompt.js';
import { FileService } from '../../../src/vs/platform/files/common/fileService.js';
import { DiskFileSystemProvider } from '../../../src/vs/platform/files/node/diskFileSystemProvider.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { MockFileService } from './helpers/testMocks.js';

const root = URI.file('/work/PRIVATE_项目');
const primary = URI.joinPath(root, 'AGENT.md');
const legacy = URI.joinPath(root, 'CLAUDE.md');
const profile = 'PRIVATE_PROFILE';
const text = 'PRIVATE_QUESTION';
const baseline = {
	ok: true, kind: 'fingerprint', repository: 'b'.repeat(64), commit: 'c'.repeat(40), index: 'd'.repeat(64),
	fingerprint: 'e'.repeat(64), tracked: 2, staged: 0, changed: 1, ignored: 0,
} as const;
const options = { model: 'fixture', maxTokens: 512, temperature: 0, thinking: false, cacheSystemPrompt: true, maxContextTokens: 32000 };

async function prepare(files: FileService, folder = root, mode?: 'blocked' | 'multi' | 'offset' | 'anonymous' | 'untrusted', target?: URI) {
	const documents: InputDocument[] = [];
	const recorder = new InputRecorder('session', 'turn', docs => documents.push(...docs));
	recorder.data.baseline = baseline;
	recorder.source({ kind: 'instruction', treatment: 'included' });
	recorder.expectGitInputs(text, [], undefined, { text, version: 'a'.repeat(64), profile: mode === 'anonymous' ? undefined : profile });
	const system: AIMessage = { role: 'system', content: SYSTEM_PROMPT };
	const user: AIMessage = { role: 'user', content: text };
	const { instructions } = await loadAgentInstructions(files, new NullLogService(), mode === 'multi' ? [folder, URI.file('/other')] : [folder], {
		root: folder, target, trusted: mode !== 'untrusted', canVerifyLocalRules: () => mode !== 'blocked'
	}, recorder, system, { allowed: () => false });
	system.content = SYSTEM_PROMPT + (mode === 'offset' ? ' ' : '') + instructions;
	recorder.bindInstruction(user);
	await recorder.prepareGitContext(system);
	const send = (provider: 'openai' | 'anthropic' = 'openai', raw = system.content) => {
		const trace = new ModelRequestTrace(provider, recorder.observe('chat', { messages: [system, user], tools: [], options }));
		trace.submitted(JSON.stringify(provider === 'openai' ? { messages: [{ role: 'system', content: raw }, user] }
			: { system: [{ type: 'text', text: raw }], messages: [user] }));
		trace.response(200);
		const serialized = JSON.stringify(recorder.data);
		assert.doesNotMatch(serialized, /(?:AGENTS?|AISTUDIO|CLAUDE)\.md|PRIVATE_|file:\/\//);
		const record = readInputRecord(JSON.parse(serialized), 'session', 'turn');
		assert.ok(record);
		return record;
	};
	return { send, documents, system: system.content };
}

suite('Project AGENT.md precedence and dispatched bytes', () => {
	let files: MockFileService;
	const write = (uri: URI, value: string) => files.writeFile(uri, VSBuffer.fromString(value));
	setup(async () => {
		files = new MockFileService();
		await write(legacy, 'PRIVATE_LEGACY');
	});
	teardown(() => files.dispose());

	test('checks each ancestor even when a target originally had no directory rules, without reading it or any new rule', async () => {
		const target = URI.joinPath(root, 'PRIVATE_child/lib/main.ts');
		await files.createFolder(URI.joinPath(root, 'PRIVATE_child/lib'));
		const original = await prepare(files, root, undefined, target);
		const binding = rootRuleBinding(original.send('anthropic'));
		assert.ok(binding?.v === 4 && binding.directory && binding.witness === null);
		assert.equal(binding.directory.versions.length, 4);
		const review = (targets: URI[] = [target]) => reviewRootRule(binding, root, profile, 'session', original.documents, files, CancellationToken.None, () => true, targets);
		const stat = files.stat.bind(files);
		const accessed: string[] = [];
		files.stat = async uri => { accessed.push(uri.path); return stat(uri); };
		files.readFile = async () => { throw assert.fail('Unexpected body read'); };
		assert.equal(await review([]), 'unavailable');
		assert.equal(await review([URI.joinPath(root, 'PRIVATE_child/lib/other.ts')]), 'unavailable');
		assert.ok(!accessed.some(path => path.includes('PRIVATE_child')));
		assert.equal(await review(), 'same');
		const first = URI.joinPath(root, 'PRIVATE_child/AGENTS.md');
		const second = URI.joinPath(root, 'PRIVATE_child/lib/AGENT.md');
		await write(first, 'PRIVATE_FIRST');
		await write(second, '');
		const changed = { changed: ['PRIVATE_child/AGENTS.md', 'PRIVATE_child/lib/AGENT.md'] };
		assert.deepEqual(await review(), changed);
		await write(URI.joinPath(root, 'PRIVATE_child/lib/AGENTS.md'), 'superseded');
		accessed.length = 0;
		assert.deepEqual(await review(), changed);
		assert.ok(!accessed.some(path => path.endsWith('/main.ts') || path.endsWith('/lib/AGENTS.md')));
		await files.del(first);
		await files.del(second);
		assert.deepEqual(await review(), { changed: ['PRIVATE_child/lib/AGENTS.md'] });
	});

	test('requires the submitted rule document and rejects incorrect, excessive or path-bearing directory receipts', async () => {
		const target = URI.joinPath(root, 'PRIVATE_child/main.ts');
		await write(URI.joinPath(root, 'PRIVATE_child/AGENTS.md'), 'PRIVATE_CHILD');
		const original = await prepare(files, root, undefined, target);
		const record = original.send();
		const binding = rootRuleBinding(record);
		assert.ok(binding?.v === 4 && binding.directory && binding.directoryFile && binding.witness !== null);
		const inspect = (docs: InputDocument[]) => reviewRootRule(binding, root, profile, 'session', docs, files, CancellationToken.None, () => true, [target]);
		assert.equal(await inspect(original.documents), 'same');
		const index = binding.directoryFile.document;
		const replaced = original.documents.slice();
		replaced[index] = { ...replaced[index], uri: URI.joinPath(root, 'alternate/AGENTS.md') };
		assert.equal(await inspect(replaced), 'unavailable');
		assert.equal(await inspect([]), 'unavailable');
		const { scope, versions } = binding.directory;
		for (const directory of [{ scope, versions: [] }, { scope, versions: versions.slice(0, 1) }, { scope, versions: [...versions, ...versions] },
			{ scope, versions, path: 'file:///outside' }, { scope, versions: ['bad', versions[0]] },
			{ scope, versions: Array.from({ length: 66 }, (_, i) => String(i).padStart(64, '0')) }]) {
			assert.equal(readInputRecord({ ...record, rootRule: { ...record.rootRule, directory } }, 'session', 'turn'), undefined);
		}
		for (const witness of [true, 0, -1, 9999, undefined]) {
			assert.equal(readInputRecord({ ...record, rootRule: { ...record.rootRule, witness } }, 'session', 'turn'), undefined);
		}
	});

	test('an empty primary suppresses the child fallback, and a change during fallback lookup or loss of permission cannot certify a match', async () => {
		const target = URI.joinPath(root, 'src/main.ts');
		const preferred = URI.joinPath(root, 'src/AGENT.md');
		const fallback = URI.joinPath(root, 'src/AGENTS.md');
		await write(fallback, 'PRIVATE_CHILD');
		await write(preferred, '');
		const blank = await prepare(files, root, undefined, target);
		const proof = rootRuleBinding(blank.send());
		assert.ok(proof?.v === 4 && proof.directory);
		const inspect = () => reviewRootRule(proof, root, profile, 'session', blank.documents, files, CancellationToken.None, () => true, [target]);
		await write(fallback, 'ignored');
		assert.equal(await inspect(), 'same');
		await files.del(preferred);
		assert.deepEqual(await inspect(), { changed: ['src/AGENT.md'] });
		const original = await prepare(files, root, undefined, target);
		const binding = rootRuleBinding(original.send());
		assert.ok(binding?.v === 4 && binding.directoryFile);
		let race = true;
		let allowed = true;
		const stat = files.stat.bind(files);
		files.stat = async uri => {
			assert.ok(allowed);
			const result = await stat(uri);
			if (uri.path === fallback.path) {
				if (race) { await write(preferred, 'new'); race = false; }
				else { allowed = false; }
			}
			return result;
		};
		const review = () => reviewRootRule(binding, root, profile, 'session', original.documents, files, CancellationToken.None, () => allowed);
		assert.equal(await review(), 'unavailable');
		await files.del(preferred);
		assert.equal(await review(), 'unavailable');
		assert.equal(allowed, false);
	});

	for (const name of ['AISTUDIO.md', 'AGENTS.md', 'CLAUDE.md']) {
		test('flags a new or removed ' + name + ' without opening its contents from the history', async () => {
			await files.del(legacy);
			const target = URI.joinPath(root, name);
			const before = await prepare(files);
			const empty = rootRuleBinding(before.send());
			assert.ok(empty);
			const check = (binding = empty, documents = before.documents) =>
				reviewRootRule(binding, root, profile, 'session', documents, files, CancellationToken.None, () => true);
			assert.equal(await check(), 'same');
			await write(target, 'PRIVATE_OTHER');
			const after = await prepare(files);
			const added = rootRuleBinding(after.send('anthropic'));
			assert.ok(added);
			let reads = 0;
			files.readFile = async () => { reads++; throw new Error(); };
			assert.deepEqual(await check(), { changed: [name] });
			assert.equal(await check(added, after.documents), 'same');
			await files.del(target);
			assert.deepEqual(await check(added, after.documents), { changed: [name] });
			assert.equal(await check(), 'same');
			assert.equal(reads, 0);
		});
	}

	test('old size-bound receipts retain the primary check without inferring observations for other files', async () => {
		await write(primary, '- PRIVATE_PRIMARY');
		const { send, documents } = await prepare(files);
		const record = send();
		assert.ok(record.rootRule?.v === 3);
		const { source, version, scope, bytes, attempt, diskBytes } = record.rootRule;
		const prior = readInputRecord({ ...record, rootRule: { v: 2, source, version, scope, bytes, attempt, diskBytes } }, 'session', 'turn');
		const binding = rootRuleBinding(prior);
		assert.ok(binding?.v === 2);
		const review = () => reviewRootRule(binding, root, profile, 'session', documents, files, CancellationToken.None, () => true);
		await write(URI.joinPath(root, 'AISTUDIO.md'), 'PRIVATE_OTHER');
		assert.equal(await review(), 'same');
		await write(primary, '- PRIVATE_CHANGED');
		assert.equal(await review(), 'different');
	});

	test('no missing-file proof when a body was skipped or a stat is denied', async () => {
		const target = URI.joinPath(root, 'AISTUDIO.md');
		const stat = files.stat.bind(files);
		const read = files.readFile.bind(files);
		for (const skipped of [false, true]) {
			if (skipped) { await write(target, 'PRIVATE_OTHER'); }
			files.stat = async uri => {
				if (!skipped && uri.path === target.path) { throw new Error('no permission'); }
				return stat(uri);
			};
			files.readFile = async (uri, ...args) => {
				if (uri.path === target.path) { throw new Error('no permission'); }
				return read(uri, ...args);
			};
			const { send, documents } = await prepare(files);
			const binding = rootRuleBinding(send());
			assert.ok(binding?.v === 3);
			assert.equal(binding.additional, null);
			files.stat = stat;
			files.readFile = read;
			assert.equal(await reviewRootRule(binding, root, profile, 'session', documents, files, CancellationToken.None, () => true), 'unavailable');
		}
	});

	test('stops if the primary changes during the final check of other root files', async () => {
		await write(primary, 'PRIVATE_ORIGINAL');
		const { send, documents } = await prepare(files);
		const binding = rootRuleBinding(send());
		assert.ok(binding?.v === 3);
		const stat = files.stat.bind(files);
		let replaced = false;
		files.stat = async uri => {
			if (!replaced && uri.path.endsWith('/AISTUDIO.md')) {
				replaced = true;
				await write(primary, 'PRIVATE_REPLACED_DURING_REVIEW');
			}
			return stat(uri);
		};
		assert.equal(await reviewRootRule(binding, root, profile, 'session', documents, files, CancellationToken.None, () => true), 'unavailable');
		assert.ok(replaced);
	});

	test('an empty AGENT.md excludes changes to both legacy names but keeps AISTUDIO.md active', async () => {
		await write(primary, '');
		const { send, documents } = await prepare(files);
		const binding = rootRuleBinding(send());
		assert.ok(binding);
		await files.del(legacy);
		await write(URI.joinPath(root, 'AGENTS.md'), 'PRIVATE_INACTIVE');
		const check = () => reviewRootRule(binding, root, profile, 'session', documents, files, CancellationToken.None, () => true);
		const stat = files.stat.bind(files);
		const probed: string[] = [];
		files.stat = async uri => { probed.push(uri.path); return stat(uri); };
		assert.equal(await check(), 'same');
		await write(URI.joinPath(root, 'AISTUDIO.md'), 'PRIVATE_ADDITIONAL');
		assert.deepEqual(await check(), { changed: ['AISTUDIO.md'] });
		assert.ok(!probed.some(path => /\/(?:AGENTS|CLAUDE)\.md$/.test(path)));
	});

	test('a newly created primary supersedes unchanged legacy content without reading either document in review', async () => {
		const { send, documents, system } = await prepare(files);
		assert.match(system, /PRIVATE_LEGACY/);
		const binding = rootRuleBinding(send());
		assert.ok(binding);
		assert.equal(binding.version, null);
		assert.equal(binding.source, null);
		const review = () => reviewRootRule(binding, root, profile, 'session', documents, files, CancellationToken.None, () => true);
		let reads = 0;
		files.readFile = async () => { reads++; throw new Error(); };
		assert.equal(await review(), 'same');
		await write(primary, 'PRIVATE_LEGACY');
		assert.equal(await review(), 'different');
		await write(primary, '');
		assert.equal(await review(), 'different');
		assert.equal(reads, 0);
	});

	for (const provider of ['openai', 'anthropic'] as const) {
		test(provider + ' validates the raw file when the trimmed text is the same', async () => {
			await write(primary, '\uFEFF- PRIVATE_PRIMARY\r\n');
			const { send, system, documents } = await prepare(files);
			assert.doesNotMatch(system, /PRIVATE_LEGACY/);
			const record = send(provider);
			const binding = rootRuleBinding(record);
			assert.ok(binding?.file);
			assert.equal(binding.bytes, Buffer.byteLength('- PRIVATE_PRIMARY'));
			assert.equal(binding.diskBytes, Buffer.byteLength('\uFEFF- PRIVATE_PRIMARY\r\n'));
			const review = () => reviewRootRule(binding, root, profile, 'session', documents, files, CancellationToken.None, () => true);
			assert.equal(await review(), 'same');
			await write(primary, '- PRIVATE_PRIMARY\n');
			assert.equal(await review(), 'different');
			await files.del(primary);
			assert.equal(await review(), 'different');
		});
	}

	test('empty primary suppresses legacy until removed', async () => {
		await write(primary, '');
		const { send, system, documents } = await prepare(files);
		assert.doesNotMatch(system, /PRIVATE_LEGACY/);
		const binding = rootRuleBinding(send());
		assert.ok(binding?.version);
		assert.equal(binding.source, null);
		const review = () => reviewRootRule(binding, root, profile, 'session', documents, files, CancellationToken.None, () => true);
		assert.equal(await review(), 'same');
		await files.del(primary);
		assert.equal(await review(), 'different');
	});

	test('a different on-disk length does not authorize a read of replacement contents', async () => {
		const readFile = files.readFile.bind(files);
		for (const initial of ['', '\uFEFF \r\n', '  仅本项目  \r\n']) {
			await write(primary, initial);
			const { send, documents } = await prepare(files);
			const proof = rootRuleBinding(send());
			assert.ok(proof?.version);
			const review = () => reviewRootRule(proof, root, profile, 'session', documents, files, CancellationToken.None, () => true);
			let reads = 0;
			files.readFile = async (...args) => { reads++; return readFile(...args); };
			assert.equal(await review(), 'same');
			assert.equal(reads, initial ? 1 : 0);
			await write(primary, initial + 'NEW_PRIVATE_CONTENT');
			assert.equal(await review(), 'different');
			assert.equal(reads, initial ? 1 : 0);
			files.readFile = readFile;
		}
	});

	test('a concurrent replacement cannot increase the read budget and changed metadata invalidates the review', async () => {
		const initial = '  规则  \n';
		await write(primary, initial);
		const { send, documents } = await prepare(files);
		const proof = rootRuleBinding(send());
		assert.ok(proof?.file);
		const readFile = files.readFile.bind(files);
		let limit: number | undefined;
		files.readFile = async (uri, options, token) => {
			limit = options?.limits?.size;
			const read = await readFile(uri, options, token);
			return { ...read, ctime: read.ctime + 1 };
		};
		assert.equal(await reviewRootRule(proof, root, profile, 'session', documents, files, CancellationToken.None, () => true), 'unavailable');
		assert.equal(limit, Buffer.byteLength(initial));
	});

	test('older receipts still load without a size and never turn a missing or blank file into a content read', async () => {
		const readFile = files.readFile.bind(files);
		for (const initial of [undefined, '', '   ', '  规则\r\n']) {
			if (initial !== undefined) { await write(primary, initial); }
			const { send, documents } = await prepare(files);
			const record = send();
			assert.ok(record.rootRule);
			const { source, version, scope, bytes, attempt } = record.rootRule;
			const legacy = readInputRecord({ ...record, rootRule: { v: 1, source, version, scope, bytes, attempt } }, 'session', 'turn');
			assert.ok(legacy);
			const binding = rootRuleBinding(legacy);
			assert.ok(binding);
			assert.equal(binding.v, 1);
			let reads = 0;
			files.readFile = async (...args) => { reads++; return readFile(...args); };
			const review = () => reviewRootRule(binding, root, profile, 'session', documents, files, CancellationToken.None, () => true);
			assert.equal(await review(), initial === '   ' ? 'unavailable' : 'same');
			if (!initial?.trim()) {
				await write(primary, 'PRIVATE_NEW_CONTENT');
				assert.equal(await review(), initial === '   ' ? 'unavailable' : 'different');
				assert.equal(reads, 0);
			} else { assert.equal(reads, 1); }
			files.readFile = readFile;
		}
	});

	test('a re-bound range cannot claim a different excerpt of identical rule bytes', async () => {
		await write(primary, '\uFEFF  规则\n');
		const { send, documents } = await prepare(files);
		const binding = rootRuleBinding(send());
		assert.ok(binding?.file);
		const document = documents[binding.file.document];
		const range = { ...document.ranges[0], startColumn: 1 };
		const file = { ...binding.file, identity: inputDocumentIdentity(document.uri, range) };
		const other = [{ ...document, ranges: [range] }];
		assert.equal(await reviewRootRule({ ...binding, file }, root, profile, 'session', other, files, CancellationToken.None, () => true), 'unavailable');
	});

	test('a profile mismatch, modified documents or a lost grant stops all reads', async () => {
		await write(primary, 'PRIVATE_PRIMARY');
		const { send, documents } = await prepare(files);
		const binding = rootRuleBinding(send());
		assert.ok(binding?.file);
		let active = true;
		const read = files.readFile.bind(files);
		let reads = 0;
		files.readFile = async (...args) => { reads++; active = false; return read(...args); };
		const review = (docs = documents, user = profile, session = 'session') =>
			reviewRootRule(binding, root, user, session, docs, files, CancellationToken.None, () => active);
		assert.equal(await review(documents, 'other'), 'unavailable');
		assert.equal(await review(documents, profile, 'other'), 'unavailable');
		assert.equal(await review([]), 'unavailable');
		assert.equal(await review(documents.map(doc => ({ ...doc, uri: legacy }))), 'unavailable');
		assert.equal(reads, 0);
		assert.equal(await review(), 'unavailable');
		assert.equal(await review(), 'unavailable');
		assert.equal(reads, 1);
	});

	test('a real temporary root refuses a replacement symlink even to identical data', async function () {
		if (process.platform === 'win32') { this.skip(); }
		const directory = await realpath(await mkdtemp(join(tmpdir(), 'studio-root-rule-')));
		const store = new DisposableStore();
		try {
			const log = new NullLogService();
			const disk = store.add(new FileService(log));
			store.add(disk.registerProvider('file', store.add(new DiskFileSystemProvider(log))));
			const target = join(directory, 'AGENT.md');
			const other = join(directory, 'identical.md');
			await writeFile(target, 'same rule\n');
			await writeFile(other, 'same rule\n');
			const { send, documents } = await prepare(disk, URI.file(directory));
			const binding = rootRuleBinding(send());
			assert.ok(binding?.file);
			const review = () => reviewRootRule(binding, URI.file(directory), profile, 'session', documents, disk, CancellationToken.None, () => true);
			assert.equal(await review(), 'same');
			const additional = join(directory, 'AISTUDIO.md');
			await symlink(other, additional);
			assert.equal(await review(), 'unavailable');
			await rm(additional);
			await writeFile(additional, 'new');
			assert.deepEqual(await review(), { changed: ['AISTUDIO.md'] });
			await rm(additional);
			await rm(target);
			await symlink(other, target);
			let reads = 0;
			disk.readFile = async () => { reads++; throw new Error(); };
			assert.equal(await review(), 'unavailable');
			assert.equal(reads, 0);
		} finally {
			store.dispose();
			await rm(directory, { recursive: true, force: true });
		}
	});

	test('an unverified or replaced prompt has no proof and malformed receipts never load', async () => {
		await write(primary, 'PRIVATE_PRIMARY');
		for (const mode of ['blocked', 'multi', 'offset', 'anonymous', 'untrusted'] as const) {
			assert.equal((await prepare(files, root, mode)).send().rootRule, undefined, mode);
		}
		const { send, system } = await prepare(files);
		assert.equal(send('openai', system.replace('PRIVATE_PRIMARY', 'REPLACED')).rootRule, undefined);
		const record = (await prepare(files)).send();
		assert.ok(record.rootRule);
		for (const mutation of [{ v: 4 }, { v: 2 }, { v: 1 }, { additional: undefined }, { additional: [] }, { additional: ['bad'] },
			{ additional: ['a'.repeat(64), 'b'.repeat(64)] }, { diskBytes: -1 }, { diskBytes: 1 }, { diskBytes: 1.5 },
			{ diskBytes: 262145 }, { diskBytes: undefined }, { attempt: 2 }, { source: 0 }, { source: null }, { version: null }, { scope: 'bad' }, { bytes: 0 }, { path: '/tmp/other' }]) {
			assert.equal(readInputRecord({ ...record, rootRule: { ...record.rootRule, ...mutation } }, 'session', 'turn'), undefined);
		}
	});
});

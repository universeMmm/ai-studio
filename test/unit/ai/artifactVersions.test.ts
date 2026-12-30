/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { Emitter, Event } from '../../../src/vs/base/common/event.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { isWindows } from '../../../src/vs/base/common/platform.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { artifactByteLimit, artifactFormat, artifactLocation, readArtifact, validArtifactBytes } from '../../../src/vs/platform/ai/common/artifactVersions.js';
import { appliedFileHunk } from '../../../src/vs/platform/ai/common/fileProposal.js';
import { InMemoryStorageService } from '../../../src/vs/platform/storage/common/storage.js';
import type { IWorkspace, IWorkspaceFolder } from '../../../src/vs/platform/workspace/common/workspace.js';
import { StudioArtifactService } from '../../../src/vs/workbench/contrib/aiChat/browser/studioArtifactService.js';
import { MockFileService } from './helpers/testMocks.js';

const home = URI.file(isWindows ? 'C:\\data' : '/data');
const root = URI.joinPath(home, 'project');
const session = 'local-chat://session/one';
const summary = '输出/报告.md';

function document(relativePath = summary) {
	return { ...appliedFileHunk(URI.joinPath(root, relativePath).fsPath, '', 'done', { kind: 'write', content: 'done' }, true), workspaceRoot: root.fsPath, relativePath };
}

suite('Task artifact versions', () => {
	const disposables = new DisposableStore();
	let files: MockFileService;
	let storage: InMemoryStorageService;
	let service: StudioArtifactService;
	let trusted: boolean;
	let permanentlyDeleted: boolean;
	let changeTrust: Emitter<boolean>;
	let deleted: Emitter<{ sessionResources: URI[]; reason: 'cleared' }>;

	type Services = ConstructorParameters<typeof StudioArtifactService>;

	function open(profile = 'default'): StudioArtifactService {
		return disposables.add(new StudioArtifactService(files, upcastPartial<Services[1]>({ workspaceStorageHome: URI.joinPath(home, 'archives') }),
			upcastPartial<Services[2]>({ getWorkspace: () => upcastPartial<IWorkspace>({ id: 'workspace' }), getWorkspaceFolder: () => upcastPartial<IWorkspaceFolder>({ uri: root }), onDidChangeWorkspaceFolders: Event.None }),
			storage, upcastPartial<Services[4]>({ currentProfile: upcastPartial<Services[4]['currentProfile']>({ id: profile }), onDidChangeCurrentProfile: Event.None }),
			upcastPartial<Services[5]>({ isWorkspaceTrusted: () => trusted, onDidChangeTrust: changeTrust.event }),
			upcastPartial<Services[6]>({ onDidDisposeSession: deleted.event, isLocalSessionDeleted: () => permanentlyDeleted })));
	}

	setup(async () => {
		trusted = true;
		permanentlyDeleted = false;
		changeTrust = disposables.add(new Emitter());
		deleted = disposables.add(new Emitter());
		files = disposables.add(new MockFileService());
		storage = disposables.add(new InMemoryStorageService());
		await storage.initialize();
		await files.createFolder(root);
		service = open();
	});
	teardown(() => disposables.clear());

	test('simultaneous writes preserve the exact bytes, group across requests, and never reuse a deleted version', async () => {
		const first = service.beginTurn(session, 'first');
		const second = service.beginTurn(session, 'second');
		const data = VSBuffer.fromString('一\r\n');
		const a = first.file('one', document(), 'write', data);
		data.buffer.fill(0);
		await Promise.all([a, second.file('two', document(), 'edit', VSBuffer.fromString('二')), second.file('three', document('other/报告.md'), 'command', VSBuffer.fromString('三'))]);
		const [v1, v2, other] = service.list(session);
		assert.equal(v1.id, v2.id);
		assert.notEqual(other.id, v1.id);
		assert.equal((await service.read(v1)).toString(), '一\r\n');
		assert.equal((await service.read(v2)).toString(), '二');
		assert.deepEqual(service.list(session, 'first'), [v1]);
		await service.remove(v2);
		await assert.rejects(service.read(v2));
		service.dispose();
		const restored = open();
		assert.deepEqual(open('another').list(session), []);
		await restored.beginTurn(session, 'third').file('four', document(), 'edit', VSBuffer.fromString('四'));
		assert.deepEqual(restored.list(session).map(item => item.version), [1, 1, 3]);
		assert.equal(restored.list(session)[2].id, v1.id);
	});

	test('untrusted, editor-only, external, hidden and executable inputs are excluded', async () => {
		const turn = service.beginTurn(session, 'request');
		const bytes = VSBuffer.fromString('content');
		for (const hunk of [{ ...document(), editorModel: 'dirty' }, { ...document(), external: true as const }, document('.ai-studio/cache.txt'), document('run.sh'), document('secrets.txt'), document('page.svg'), document('notes.ipynb')]) {
			assert.deepEqual(await turn.file('one', hunk, 'write', bytes), {});
		}
		await turn.file('two', document(), 'write', bytes);
		const [item] = service.list(session);
		assert.equal(item.toolCallId, 'two');
		trusted = false;
		changeTrust.fire(false);
		await assert.rejects(service.read(item));
		assert.deepEqual(service.list(session), []);
		trusted = true;
		changeTrust.fire(true);
		assert.ok((await turn.file('three', document(), 'write', bytes)).artifactIssue);
		assert.equal(service.list(session).length, 1);
	});

	test('same-format local exports are exclusive and missing archives never fall back to a workspace file', async () => {
		const bytes = VSBuffer.fromString('stable');
		await service.beginTurn(session, 'request').file('one', document(), 'write', bytes);
		const [item] = service.list(session);
		const target = URI.joinPath(root, summary);
		await files.createFolder(URI.joinPath(root, '输出'));
		await files.writeFile(target, VSBuffer.fromString('edited'));
		assert.equal((await service.source(item))?.toString(), target.toString());
		assert.equal(await service.sourceMatches(item), false);
		for (const unsafe of [target, URI.joinPath(root, 'tool.js'), URI.joinPath(root, '.env.md'), URI.parse('https://example.org/x.md')]) {
			await assert.rejects(service.exportVersion(item, unsafe));
		}
		assert.equal((await files.readFile(target)).value.toString(), 'edited');
		const copy = URI.joinPath(root, 'copy.md');
		await service.exportVersion(item, copy);
		assert.equal((await files.readFile(copy)).value.toString(), 'stable');
		const bin = URI.joinPath(home, 'archives', 'workspace', 'ai-studio-artifacts', 'default', item.key + '.bin');
		await files.del(bin);
		await assert.rejects(service.read(item), /缺失/);
		await service.remove(item);
		assert.deepEqual(service.list(session), []);
		assert.equal((await files.readFile(target)).value.toString(), 'edited');
	});

	test('deleting the chat revokes existing versions and prevents late results restoring them', async () => {
		const turn = service.beginTurn(session, 'request');
		await turn.file('one', document(), 'write', VSBuffer.fromString('test'));
		const [item] = service.list(session);
		deleted.fire({ sessionResources: [URI.parse(session)], reason: 'cleared' });
		assert.deepEqual(service.list(session), [item]);
		permanentlyDeleted = true;
		deleted.fire({ sessionResources: [URI.parse(session)], reason: 'cleared' });
		await assert.rejects(service.read(item));
		assert.ok((await turn.file('late', document(), 'edit', VSBuffer.fromString('late'))).artifactIssue);
		assert.deepEqual(open().list(session), []);
	});

	test('permanent deletion while the profile was inactive also revokes persisted references', async () => {
		await service.beginTurn(session, 'request').file('one', document(), 'write', VSBuffer.fromString('test'));
		service.dispose();
		permanentlyDeleted = true;
		const reopened = open();
		assert.deepEqual(reopened.list(session), []);
		assert.ok((await reopened.beginTurn(session, 'request').file('late', document(), 'edit', VSBuffer.fromString('late'))).artifactIssue);
		permanentlyDeleted = false;
		assert.deepEqual(open().list(session), []);
	});

	test('oversize documents, unsupported pixels and invalid encodings fail independently of tool state', async () => {
		const turn = service.beginTurn(session, 'request');
		assert.ok((await turn.file('one', document(), 'write', VSBuffer.alloc(artifactByteLimit('markdown') + 1))).artifactIssue);
		assert.ok((await turn.image('two', 'invalid.png', 'image/png', VSBuffer.fromString('<svg/>'))).artifactIssue);
		const header = VSBuffer.wrap(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 32, 1, 0, 0, 0, 2]));
		assert.equal(validArtifactBytes('image', 'image/png', header), false);
		assert.equal(validArtifactBytes('text', 'text/plain', VSBuffer.wrap(Uint8Array.of(0xff))), false);
		assert.equal(validArtifactBytes('text', 'text/plain', VSBuffer.fromString('x\0y')), false);
		assert.deepEqual(service.list(session), []);
	});

	test('rejects malformed persisted owner, name, digest, key and path fields', async () => {
		await service.beginTurn(session, 'request').file('one', document(), 'write', VSBuffer.fromString('valid'));
		const [item] = service.list(session);
		for (const bad of [{ name: 'other.md' }, { key: '../unsafe' }, { version: 0 }, { digest: '0000' }, { mime: 'text/html' }, { requestId: '' }, { root: 'file:///root/../private' }, { relativePath: '../报告.md' }]) {
			assert.equal(readArtifact({ ...item, ...bad }), undefined);
		}
		for (const path of ['../x.md', '/x.md', 'C:/x.md', 'a\\x.md', 'CON.md', 'd/.env/x.md', 'safe/\u202ex.md']) {
			assert.equal(artifactLocation(root.toString(), path), undefined);
		}
		assert.equal(artifactFormat('notes.md.exe'), undefined);
	});
});

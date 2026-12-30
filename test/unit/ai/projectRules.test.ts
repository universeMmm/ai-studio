/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { isEqualOrParent, relativePath } from '../../../src/vs/base/common/resources.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { ProjectRules } from '../../../src/vs/platform/ai/common/projectRules.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { MockFileService } from './helpers/testMocks.js';

suite('Scoped project rules', () => {
	const root = URI.file('/work/甲');
	const sibling = URI.file('/work/乙');
	const home = URI.file('/home/user');
	const target = URI.joinPath(root, 'src/lib/new.ts');
	const folders = [sibling, root];
	let files: MockFileService;
	let rules: ProjectRules;

	setup(() => {
		files = new MockFileService();
		rules = new ProjectRules(root.fsPath, files, new NullLogService(), home.fsPath);
	});
	teardown(() => files.dispose());

	async function write(path: string, text: string, base = root) {
		await files.writeFile(URI.joinPath(base, path), VSBuffer.fromString(text));
	}

	test('global defaults then legacy project rules and AGENTS from root to the selected directory, with no unrelated ancestors', async () => {
		await write('AISTUDIO.md', 'STUDIO');
		await write('CLAUDE.md', 'CLAUDE');
		await write('../CLAUDE.md', 'OUTSIDE');
		await write('.ai-studio/CLAUDE.md', 'PERSONAL', home);
		await write('.ai-studio/rules/z.md', 'LAST');
		await write('.ai-studio/rules/a.md', 'FIRST');
		await write('.ai-studio/rules/notes.txt', 'NON_RULE');
		await write('AGENTS.md', 'ROOT');
		await write('src/AGENTS.md', 'SRC');
		await write('src/lib/AGENTS.md', 'LIB');
		await write('src/lib/docs/AGENTS.md', 'DEEPER');
		await write('src/other/AGENTS.md', 'OTHER');
		await write('AGENTS.md', 'SIBLING', sibling);
		const sources: string[] = [];
		const block = await rules.load({ folders, target, onRule: (_uri, _root, raw) => sources.push(raw) });
		assert.deepEqual(sources, ['PERSONAL', 'STUDIO', 'CLAUDE', 'FIRST', 'LAST', 'ROOT', 'SRC', 'LIB']);
		assert.match(block, /src\/lib\/AGENTS\.md\)\nLIB/);
		assert.doesNotMatch(block, /OUTSIDE|DEEPER|OTHER|SIBLING|NON_RULE/);
		assert.match(await rules.load(), /OUTSIDE/);
		await write('src/lib/AGENTS.md', 'CHANGED');
		assert.match(await rules.load({ folders, target }), /CHANGED/);
		assert.doesNotMatch(await rules.load({ folders }), /CHANGED/);
	});

	test('AGENT.md applies global defaults before the selected project and nearest directory for every participant', async () => {
		await write('.ai-studio/AGENT.md', 'GLOBAL_ONLY', home);
		await write('.ai-studio/CLAUDE.md', 'OLD_HOME', home);
		await write('AGENT.md', 'PROJECT_ONLY');
		await write('CLAUDE.md', 'OLD_PROJECT');
		await write('AGENTS.md', 'OLD_ROOT');
		await write('src/AGENTS.md', 'COMPAT_SOURCE');
		await write('src/lib/AGENT.md', 'NEAREST');
		await write('src/lib/AGENTS.md', 'OLD_LEAF');
		await write('src/unrelated/AGENT.md', 'UNRELATED');
		await write('AGENT.md', 'OTHER_PROJECT', sibling);
		const reads: string[] = [];
		const read = files.readFile.bind(files);
		files.readFile = async (uri, ...args) => {
			const result = await read(uri, ...args);
			reads.push(result.value.toString());
			return result;
		};
		const parts: { raw: string; offset: number }[] = [];
		const block = await rules.load({ folders, target, onRule: (_uri, _root, raw, _disk, offset) => parts.push({ raw, offset }) });
		assert.deepEqual(reads, ['GLOBAL_ONLY', 'PROJECT_ONLY', 'COMPAT_SOURCE', 'NEAREST']);
		assert.deepEqual(parts.map(item => item.raw), reads);
		for (const { raw, offset } of parts) { assert.ok(block.startsWith(raw, offset)); }
		assert.match(block, /## Global Rules[\s\S]+GLOBAL_ONLY[\s\S]+## Project Rules[\s\S]+PROJECT_ONLY/);
		assert.match(block, /AGENT\.md \(src\/lib\/AGENT\.md\)\nNEAREST/);
		assert.match(block, /explicit user instructions[\s\S]+nearest[\s\S]+global/i);
		assert.doesNotMatch(block, /OLD_|CLAUDE|UNRELATED|OTHER_PROJECT/);
		assert.doesNotMatch(await rules.load({ folders }), /NEAREST|COMPAT_SOURCE/);
	});

	test('an empty, redirected or inaccessible AGENT.md cannot reactivate obsolete files', async () => {
		for (const base of [root, URI.joinPath(home, '.ai-studio')]) {
			await write('AGENT.md', '  ', base);
			await write('CLAUDE.md', 'OBSOLETE', base);
			await write('AGENTS.md', 'OBSOLETE', base);
		}
		assert.equal(await rules.load({ folders }), '');
		files.realpath = async uri => uri.path.endsWith('/AGENT.md') ? URI.joinPath(sibling, 'AGENT.md') : uri;
		assert.equal(await rules.load({ folders }), '');
		const stat = files.stat.bind(files);
		files.stat = async uri => {
			if (uri.path.endsWith('/AGENT.md')) { throw new Error('denied'); }
			return stat(uri);
		};
		assert.equal(await rules.load({ folders }), '');
	});

	test('a linked root works, but links only resolve to approved documents and contribute a single source per real file', async () => {
		const physical = URI.file('/physical/project');
		await write('AISTUDIO.md', 'ONE', physical);
		await write('AGENTS.md', 'TWO', physical);
		await write('.ai-studio/sessions/saved.md', 'PRIVATE', physical);
		await write('AGENTS.md', 'SIBLING', sibling);
		await write('unrelated.md', 'OUTSIDE', home);
		const links = new Map([
			['CLAUDE.md', URI.joinPath(physical, 'AISTUDIO.md')],
			['src/AGENTS.md', URI.joinPath(sibling, 'AGENTS.md')],
			['src/lib/AGENTS.md', URI.joinPath(physical, '.ai-studio/sessions/saved.md')],
			['.ai-studio/rules', home],
		]);
		files.realpath = async uri => {
			if (!isEqualOrParent(uri, root)) { return uri; }
			const path = relativePath(root, uri)!;
			return links.get(path) ?? URI.joinPath(physical, path);
		};
		const reads: string[] = [];
		const read = files.readFile.bind(files);
		files.readFile = async (uri, ...args) => {
			reads.push(uri.path);
			return read(uri, ...args);
		};
		const sources: string[] = [];
		const block = await rules.load({ folders, target, onRule: uri => sources.push(uri.path) });
		assert.deepEqual(sources, ['/work/甲/AISTUDIO.md', '/work/甲/AGENTS.md']);
		assert.equal(block.match(/ONE/g)?.length, 1);
		assert.doesNotMatch(block, /PRIVATE|OUTSIDE|SIBLING/);
		assert.equal(reads.filter(path => path.endsWith('AISTUDIO.md')).length, 1);
		assert.ok(!reads.some(path => path.includes('saved.md') || path.includes('unrelated.md') || path.includes('乙')));
	});

	test('nested folders and an opened home directory cannot cross project boundaries', async () => {
		await write('AGENTS.md', 'ROOT');
		await write('src/AGENTS.md', 'NESTED');
		await write('src/lib/AGENTS.md', 'CHILD');
		await write('.ai-studio/CLAUDE.md', 'HOME_AS_PROJECT', home);
		const nested = URI.joinPath(root, 'src');
		const isolated = await rules.load({ folders: [...folders, home, nested], target });
		assert.match(isolated, /ROOT/);
		assert.doesNotMatch(isolated, /NESTED|CHILD|HOME_AS_PROJECT/);
		const alias = URI.file('/linked-src');
		files.realpath = async uri => uri.path === alias.path ? nested : uri;
		assert.doesNotMatch(await rules.load({ folders: [...folders, alias], target }), /NESTED|CHILD/);
		for (const invalid of [URI.joinPath(sibling, 'x.ts'), target.with({ query: 'x' }), target.with({ path: root.path + '/src/../src/x.ts' })]) {
			assert.doesNotMatch(await rules.load({ folders, target: invalid }), /NESTED|CHILD/);
		}
	});

	test('unverifiable or redirected rule files do not reach the prompt or source list', async () => {
		await write('AGENTS.md', 'ORIGINAL');
		await write('CLAUDE.md', 'UNVERIFIED');
		let changed = false;
		files.realpath = async uri => {
			if (uri.path.endsWith('CLAUDE.md')) { throw new Error('unavailable'); }
			if (uri.path.endsWith('AGENTS.md')) {
				if (changed) { return URI.joinPath(sibling, 'AGENTS.md'); }
				changed = true;
			}
			return uri;
		};
		const block = await rules.load({ folders, onRule: () => assert.fail('no sources expected') });
		assert.equal(block, '');
	});
});

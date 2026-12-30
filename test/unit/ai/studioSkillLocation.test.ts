/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { URI } from '../../../src/vs/base/common/uri.js';
import { personalSkillLocation } from '../../../src/vs/workbench/contrib/aiChat/browser/studioSkillLocation.js';

suite('Studio personal skill locations', () => {
	const home = URI.joinPath(URI.file(tmpdir()), 'user');
	const project = URI.joinPath(home, 'repos', 'app');
	const folder = URI.joinPath(home, 'Library', '工作 技能');
	const files = { realpath: async (uri: URI) => uri };

	test('returns a portable home-relative location for the native skill locator', async () => {
		assert.equal(await personalSkillLocation(files, home, folder, [project]), '~/Library/工作 技能');
	});

	test('rejects a project, project parents, project sources and symlinks to a project', async () => {
		const inside = URI.joinPath(project, '.agents', 'skills');
		for (const choice of [project, URI.joinPath(home, 'repos'), inside]) {
			assert.equal(await personalSkillLocation(files, home, choice, [project]), undefined);
		}
		const alias = { realpath: async (uri: URI) => uri === folder ? inside : uri };
		assert.equal(await personalSkillLocation(alias, home, folder, [project]), undefined);
		const linkedProject = { realpath: async (uri: URI) => uri === project ? folder : uri };
		assert.equal(await personalSkillLocation(linkedProject, home, folder, [project]), undefined);
	});

	test('rejects invalid and nonportable selections before registration', async () => {
		for (const choice of [
			home, folder.with({ scheme: 'vscode-remote' }), folder.with({ authority: 'host' }), folder.with({ query: 'q' }),
			URI.joinPath(home, '..', 'other'), URI.joinPath(home, 'group[*]'), URI.joinPath(home, 'skills '),
		]) {
			assert.equal(await personalSkillLocation(files, home, choice, []), undefined, choice.toString());
		}
		assert.equal(await personalSkillLocation({ realpath: async () => undefined }, home, folder, []), undefined);
	});
});

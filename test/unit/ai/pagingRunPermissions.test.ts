/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { Emitter, Event } from '../../../src/vs/base/common/event.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { capturePagingRunPermissions } from '../../../src/vs/platform/ai/common/pagingRunPermissions.js';
import type { IConfigurationChangeEvent, IConfigurationService, IConfigurationValue } from '../../../src/vs/platform/configuration/common/configuration.js';
import type { IWorkspaceFolder } from '../../../src/vs/platform/workspace/common/workspace.js';

suite('Paging run permissions', () => {
	let lifetime: DisposableStore;
	setup(() => { lifetime = new DisposableStore(); });
	teardown(() => lifetime.dispose());

	const tools = ['read_file', 'write_file', 'edit_file', 'run_command'];
	const folder = (path: string) => upcastPartial<IWorkspaceFolder>({ uri: URI.file(path) });
	function fixture() {
		const changed = lifetime.add(new Emitter<IConfigurationChangeEvent>());
		const local: Record<string, string> = {};
		const policy: Record<string, string> = {};
		const configuration = upcastPartial<IConfigurationService>({
			inspect: <T>() => ({ userLocalValue: local, policyValue: policy } as IConfigurationValue<T>),
			onDidChangeConfiguration: changed.event,
		});
		const state = { trusted: true, revoked: 0 };
		const workspace = { id: 'first', folders: [folder('/project')] };
		const capture = () => capturePagingRunPermissions(configuration,
			{ isWorkspaceTrusted: () => state.trusted, onDidChangeTrust: Event.None },
			{ getWorkspace: () => workspace, onDidChangeWorkspaceFolders: Event.None },
			lifetime, () => state.revoked++);
		return { state, workspace, local, policy, capture, changed };
	}

	test('binds effective rules for all four tools, including defaults and policy overrides', () => {
		const { local, policy, capture } = fixture();
		local.read_file = local.edit_file = 'allow';
		policy.edit_file = 'confirm';
		const grant = capture()!;
		assert.deepEqual(grant.rules, [
			{ tool: 'read_file', rule: 'allow' }, { tool: 'write_file', rule: 'default' },
			{ tool: 'edit_file', rule: 'confirm' }, { tool: 'run_command', rule: 'default' },
		]);
		local.edit_file = 'confirm';
		local.other = 'deny';
		assert.ok(grant.current());
		local.write_file = 'allow';
		assert.equal(grant.current(), false);
	});

	test('rejects untrusted starts, denied or malformed local rules and policy denials', () => {
		const { state, local, policy, capture } = fixture();
		state.trusted = false;
		assert.equal(capture(), undefined);
		state.trusted = true;
		local.run_command = 'invalid';
		assert.equal(capture(), undefined);
		local.run_command = 'allow';
		policy.run_command = 'deny';
		assert.equal(capture(), undefined);
	});

	test('a silent rule change between attempts permanently revokes this run', () => {
		for (const tool of tools) {
			const { local, policy, capture, state } = fixture();
			local[tool] = 'allow';
			const grant = capture()!;
			assert.ok(grant.current());
			policy[tool] = 'confirm';
			assert.equal(grant.current(), false);
			assert.ok(grant.signal.aborted);
			delete policy[tool];
			assert.equal(grant.current(), false);
			assert.equal(state.revoked, 1);
		}
	});

	test('checks trust, workspace identity and sandbox exclusions without relying on events', () => {
		const { state, workspace, capture } = fixture();
		const first = capture()!;
		workspace.folders[0] = folder('/other');
		assert.equal(first.current(), false);
		const second = capture()!;
		workspace.id = 'second';
		assert.equal(second.current(), false);
		const third = capture()!;
		state.trusted = false;
		assert.equal(third.current(), false);
	});

	test('observed revocation during preparation aborts pending work even after restoration', () => {
		const { local, capture, changed, state } = fixture();
		const grant = capture()!;
		const event = upcastPartial<IConfigurationChangeEvent>({ affectsConfiguration: key => key === 'ai.toolPermissions' });
		local.edit_file = 'deny';
		changed.fire(event);
		assert.ok(grant.signal.aborted);
		delete local.edit_file;
		changed.fire(event);
		assert.equal(grant.current(), false);
		assert.equal(state.revoked, 1);
	});
});

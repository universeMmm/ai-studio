/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import type { VSBuffer } from '../../../../../base/common/buffer.js';
import { isWindows } from '../../../../../base/common/platform.js';
import { URI } from '../../../../../base/common/uri.js';
import { upcastPartial } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ConfigurationTarget } from '../../../../../platform/configuration/common/configuration.js';
import type { IEnvironmentService } from '../../../../../platform/environment/common/environment.js';
import type { IFileService, IFileStatWithMetadata } from '../../../../../platform/files/common/files.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import type { IRemoteAgentService } from '../../../../services/remote/common/remoteAgentService.js';
import { McpSandboxService, releaseMcpSandboxRuntime, usesMcpSandboxRuntime } from '../../common/mcpSandboxService.js';
import { type McpServerDefinition, McpServerTransportType } from '../../common/mcpTypes.js';

suite('Studio MCP local launch settings', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();
	function fixture(temp = true) {
		const files = new Map<string, string>();
		const environment = upcastPartial<IEnvironmentService & { tmpDir?: URI }>({ tmpDir: temp ? URI.file('/temporary') : undefined });
		const sandbox = disposables.add(new McpSandboxService(upcastPartial<IFileService>({
			createFile: async (uri: URI, data, options) => {
				assert.strictEqual(options?.overwrite, false);
				assert.ok(!files.has(uri.path));
				files.set(uri.path, (data as VSBuffer).toString());
				return upcastPartial<IFileStatWithMetadata>({});
			},
			del: async (uri: URI) => { files.delete(uri.path); },
		}), environment, disposables.add(new NullLogService()), upcastPartial({}), upcastPartial<IRemoteAgentService>({ getEnvironment: async () => null })));
		const launch = (id: string, sandboxEnabled = true) => {
			const server: McpServerDefinition = {
				id, cacheNonce: 'synthetic', label: 'Same name', sandboxEnabled,
				launch: {
					type: McpServerTransportType.Stdio, command: 'synthetic', args: [], env: {}, envFile: undefined, cwd: '/workspace/' + id,
					sandbox: { network: { allowedDomains: [id + '.invalid'] }, filesystem: { denyWrite: ['/sealed/' + id] } },
				},
			};
			return sandbox.launchInSandboxIfEnabled(server, server.launch, undefined, ConfigurationTarget.USER_LOCAL);
		};
		return { files, launch };
	}

	test('no runtime receipt for disabled, missing or unsupported settings', async () => {
		const { launch, files } = fixture(false);
		assert.strictEqual(usesMcpSandboxRuntime(await launch('A', false)), false);
		assert.strictEqual(usesMcpSandboxRuntime(await launch('B')), false);
		assert.strictEqual(files.size, 0);
	});

	test('concurrent settings at the same scope never acquire another directory or replace a live file', async () => {
		const { launch, files } = fixture();
		const [a, b] = await Promise.all([launch('A'), launch('B')]);
		if (isWindows) {
			assert.strictEqual(usesMcpSandboxRuntime(a) || usesMcpSandboxRuntime(b), false);
			assert.strictEqual(files.size, 0);
			return;
		}
		assert.strictEqual(files.size, 2);
		const settings = (id: string) => JSON.parse([...files.values()].find(value => value.includes('/workspace/' + id))!);
		for (const [id, other, wrapped] of [['A', 'B', a], ['B', 'A', b]] as const) {
			assert.ok(usesMcpSandboxRuntime(wrapped));
			assert.ok(!usesMcpSandboxRuntime({ ...wrapped }));
			const config = settings(id);
			assert.ok(config.filesystem.allowWrite.includes('/workspace/' + id));
			assert.ok(!config.filesystem.allowWrite.includes('/workspace/' + other));
			assert.deepStrictEqual(config.filesystem.denyWrite, ['/sealed/' + id]);
			assert.ok(config.network.allowedDomains.includes(id + '.invalid'));
			assert.ok(!config.network.allowedDomains.includes(other + '.invalid'));
		}
		releaseMcpSandboxRuntime(a);
		releaseMcpSandboxRuntime(a);
		assert.strictEqual(files.size, 1);
		assert.ok(!usesMcpSandboxRuntime(a) && usesMcpSandboxRuntime(b));
		assert.ok(settings('B'));
		releaseMcpSandboxRuntime(b);
		assert.strictEqual(files.size, 0);
	});
});

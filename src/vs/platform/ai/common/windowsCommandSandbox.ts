/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { encodeBase64, VSBuffer } from '../../../base/common/buffer.js';
import { generateUuid } from '../../../base/common/uuid.js';
import type { IWindowsMxcConfig } from '../../sandbox/common/terminalSandboxMxcRuntime.js';
import type { WindowsSandboxVersion } from './commandSandbox.js';

/** The fixed startup test and real commands use the same containment and
 * process policy. Never pass the script through the outer shell parser. */
export function windowsCommandConfig(config: IWindowsMxcConfig, shell: string, version: WindowsSandboxVersion) {
	const command = config.process.commandLine;
	const bytes = new Uint8Array(command.length * 2);
	const view = new DataView(bytes.buffer);
	for (let i = 0; i < command.length; i++) { view.setUint16(i * 2, command.charCodeAt(i), true); }
	const executable = /\s/.test(shell) ? `"${shell}"` : shell;
	const commandLine = `${executable} -NoProfile -NonInteractive -EncodedCommand ${encodeBase64(VSBuffer.wrap(bytes))}`;
	const containerId = 'ai-studio-' + generateUuid();
	const container = { name: containerId, leastPrivilege: false, capabilities: [] };
	return {
		...config, version, containerId,
		process: { ...config.process, commandLine },
		// On 0.4 the process backend uses AppContainer. 0.5 requires
		// BaseContainer and its Windows system library.
		...(version === '0.4.0-alpha' ? { appContainer: container } : {
			processContainer: {
				...container,
				ui: { isolation: 'container', desktopSystemControl: false, systemSettings: 'none', ime: false },
			},
		}),
		network: { defaultPolicy: 'block' as const, enforcementMode: 'capabilities' },
		ui: { ...config.ui, disable: true },
	};
}

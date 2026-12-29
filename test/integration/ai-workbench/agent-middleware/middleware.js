/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

const vscode = require('vscode');

exports.activate = context => {
	const { mode } = context.extension.packageJSON.studioExample;
	const events = [];
	let registration, failures = 0;
	if (typeof vscode.ai?.registerAgentMiddleware === 'function') {
		registration = vscode.ai.registerAgentMiddleware({ version: 1, mode }, {
			async onEvent(event, token) {
				if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
				events.push({ ...event });
				if (mode === 'transformRead' && event.phase === 'before' && event.tool === 'read_file' && event.path === 'sample.txt') {
					return { path: 'other.txt' };
				}
				if (mode === 'observe' && event.phase === 'completed' && event.tool === 'write_file') {
					failures++;
					throw new Error('Synthetic post-write failure');
				}
			},
		});
		context.subscriptions.push(registration);
	}
	// Test-only commands inspect this extension's own callbacks. They never
	// alter the workbench registry or read the other extension's state.
	context.subscriptions.push(vscode.commands.registerCommand(context.extension.id + '.snapshot', () => ({
		api: vscode.version, registered: !!registration, events, failures,
		extensions: vscode.extensions.all.filter(e => e.id.startsWith('fixture.')).map(e => ({
			id: e.id, version: e.packageJSON.version, active: e.isActive,
		})),
	})));
	context.subscriptions.push(vscode.commands.registerCommand(context.extension.id + '.stop', () => {
		registration?.dispose();
		registration = undefined;
	}));
};

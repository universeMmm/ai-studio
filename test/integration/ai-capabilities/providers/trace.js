/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Test-only entry point copied beside each example. Keep the real registration,
// cancellation token, invocation, I/O and result, but allow a result to be held
// after I/O so that the host must stop waiting for an uncooperative extension.
const vscode = require('vscode');
const fs = require('node:fs');
const { traceFile } = require('./package.json');
const source = require('./extension.js');

// Keep evidence outside the copy being uninstalled. Neither reading the
// trace nor releasing the held result should require a still-exported command.
const record = event => fs.appendFileSync(traceFile, JSON.stringify(event) + '\n');
function hold() {
	const file = traceFile + '.release';
	return new Promise(resolve => {
		const ready = () => {
			if (fs.existsSync(file)) {
				fs.unwatchFile(file, ready);
				resolve();
			}
		};
		fs.watchFile(file, { interval: 50, persistent: false }, ready);
		ready();
	});
}

exports.activate = context => {
	let registration;
	const invoke = source.tool.invoke.bind(source.tool);
	source.tool.invoke = async (options, token) => {
		const { query } = options.input;
		const exposed = Object.keys(options).filter(key => key !== 'input' && options[key] !== undefined);
		record({ phase: 'invoke', query, exposed });
		const subscription = token.onCancellationRequested(() => record({ phase: 'cancel', query }));
		try {
			const result = await invoke(options, token);
			if (query.startsWith('hold-')) {
				record({ phase: 'held', query });
				await hold();
				record({ phase: 'returned', query });
			}
			return result;
		} finally { subscription.dispose(); }
	};
	const register = (timeoutMs = 5000) => {
		if (registration) { throw new Error('Already registered'); }
		source.definition.timeoutMs = timeoutMs;
		registration = source.activate(context);
	};
	context.subscriptions.push(vscode.commands.registerCommand(context.extension.id + '.control', (action, timeoutMs) => {
		switch (action) {
			case 'dispose':
				registration.dispose();
				registration = undefined;
				break;
			case 'register': register(timeoutMs); break;
			default: throw new Error('Unknown fixture action');
		}
	}));
	register();
};

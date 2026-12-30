/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Only the desktop test copies this entry point. Registration, transport and
// cancellation stay in the independently loadable example.
const vscode = require('vscode');
const example = require('./extension.js');

exports.activate = async context => {
	let registration = await example.activate(context);
	context.subscriptions.push(vscode.commands.registerCommand(context.extension.id + '.setOnline', async online => {
		if (online === !!registration) { throw new Error('Unexpected provider state'); }
		if (online) {
			registration = await example.activate(context);
		} else {
			registration.dispose();
			registration = undefined;
		}
	}));
};

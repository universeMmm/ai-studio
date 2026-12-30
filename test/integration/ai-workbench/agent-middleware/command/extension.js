/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

const vscode = require('vscode');

exports.activate = context => {
	// This extension only requires a stable command API.
	context.subscriptions.push(vscode.commands.registerCommand('fixture.studio-legacy.echo', value => 'COMMAND_RESULT_' + value));
};

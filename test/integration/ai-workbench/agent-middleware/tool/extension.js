/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

const vscode = require('vscode');

exports.activate = context => {
	context.subscriptions.push(vscode.lm.registerTool('studio_compat_echo', {
		async invoke(options, token) {
			if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
			const text = await vscode.commands.executeCommand('fixture.studio-legacy.echo', options.input.value);
			return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(text)]);
		},
	}));
};

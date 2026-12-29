/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

const vscode = require('vscode');
const { promisify } = require('node:util');
const run = promisify(require('node:child_process').execFile);

exports.definition = {
	name: 'search',
	description: '检查本地 Git 版本是否包含指定文字。',
	capabilities: ['execute'],
	timeoutMs: 5000,
	inputSchema: {
		type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 80 } },
		required: ['query'], additionalProperties: false,
	},
};

exports.tool = {
	async invoke({ input }, token) {
		const controller = new AbortController();
		const listener = token.onCancellationRequested(() => controller.abort());
		try {
			if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
			// The executable, arguments and working directory are fixed. The query only filters stdout.
			const { stdout } = await run('git', ['--version'], {
				cwd: __dirname, shell: false, windowsHide: true, timeout: 3000, maxBuffer: 4096, signal: controller.signal,
			});
			const result = stdout.trim().includes(input.query) ? stdout.trim() : '未匹配';
			return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(result)]);
		} finally { listener.dispose(); }
	},
};

exports.activate = context => {
	const registration = vscode.ai.registerToolProvider(exports.definition, exports.tool);
	context.subscriptions.push(registration);
	return registration;
};

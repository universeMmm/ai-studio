/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

const vscode = require('vscode');
const http = require('node:http');
const { catalogPort } = require('./package.json');

exports.definition = {
	name: 'search',
	description: '查询本机示例目录。',
	capabilities: ['read', 'network'],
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
			const reply = await new Promise((resolve, reject) => {
				const request = http.get({
					hostname: '127.0.0.1', port: catalogPort, agent: false, signal: controller.signal,
					path: '/catalog?q=' + encodeURIComponent(input.query),
				}, response => {
					if (response.statusCode !== 200) {
						response.resume();
						reject(new Error('本机目录不可用'));
						return;
					}
					let text = '';
					response.setEncoding('utf8');
					response.on('error', reject);
					response.on('data', chunk => {
						text += chunk;
						if (text.length > 1024) { response.destroy(new Error('目录响应过长')); }
					});
					response.on('end', () => resolve(text));
				});
				request.on('error', reject);
			});
			return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(reply)]);
		} finally { listener.dispose(); }
	},
};

exports.activate = context => {
	const registration = vscode.ai.registerToolProvider(exports.definition, exports.tool);
	context.subscriptions.push(registration);
	return registration;
};

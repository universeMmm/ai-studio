/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

const vscode = require('vscode');
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');

exports.definition = {
	name: 'search',
	description: '查询只读示例数据库。',
	capabilities: ['read'],
	timeoutMs: 5000,
	inputSchema: {
		type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 80 } },
		required: ['query'], additionalProperties: false,
	},
};

exports.tool = {
	invoke({ input }, token) {
		if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
		const db = new DatabaseSync(path.join(__dirname, 'catalog.sqlite'), { readOnly: true });
		try {
			const row = db.prepare('SELECT label FROM catalog WHERE name = ?').get(input.query);
			return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(row?.label ?? '未找到')]);
		} finally { db.close(); }
	},
};

exports.activate = context => {
	const registration = vscode.ai.registerToolProvider(exports.definition, exports.tool);
	context.subscriptions.push(registration);
	return registration;
};

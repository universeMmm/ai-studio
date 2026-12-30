/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

const vscode = require('vscode');
const http = require('node:http');
const { once } = require('node:events');

exports.activate = async context => {
	const { port, provider } = context.extension.packageJSON.studioExample;
	// Only a deterministic local test marker. A production extension would obtain
	// its own credential through sign-in, never from the workbench's model form.
	const secretId = provider.target + ':' + port;
	await context.secrets.store(secretId, 'synthetic-' + context.extension.id + '-' + port);

	async function* exchange(route, body, token) {
		const credential = await context.secrets.get(secretId);
		if (!credential || token.isCancellationRequested) { throw new vscode.CancellationError(); }
		const request = http.request({
			hostname: '127.0.0.1', port, agent: false, path: route, method: body ? 'POST' : 'GET',
			headers: { 'content-type': 'application/json', authorization: 'Bearer ' + credential },
		});
		const ready = once(request, 'response');
		let response;
		const listener = token.onCancellationRequested(() => {
			response?.destroy();
			request.destroy();
		});
		try {
			request.end(body ? JSON.stringify(body) : undefined);
			[response] = await ready;
			if (response.statusCode !== 200) { throw new Error('Local provider rejected the request'); }
			response.setEncoding('utf8');
			let pending = '';
			for await (const chunk of response) {
				pending += chunk;
				if (pending.length > 65536) { throw new Error('Oversized local frame'); }
				const lines = pending.split('\n');
				pending = lines.pop();
				for (const line of lines) {
					if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
					yield JSON.parse(line);
				}
			}
			if (pending) { throw new Error('Incomplete local frame'); }
		} finally {
			listener.dispose();
			response?.destroy();
			request.destroy();
		}
	}

	const registration = vscode.ai.registerLLMProvider(provider, {
		async provideModels(token) {
			for await (const frame of exchange('/models', undefined, token)) { return frame.models; }
			throw new Error('Missing model catalog');
		},
		async provideChatResponse(request, progress, token) {
			for await (const frame of exchange('/chat', request, token)) {
				if (frame.stop) { return frame.stop; }
				progress.report(frame);
			}
			throw new Error('Missing local stream terminator');
		},
	});
	context.subscriptions.push(registration);
	return registration;
};

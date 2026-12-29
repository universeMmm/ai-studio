/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { DeferredPromise } from '../../../src/vs/base/common/async.js';
import { generateUuid } from '../../../src/vs/base/common/uuid.js';
import { delegationAnswer, delegationOperation } from '../../../src/vs/code/electron-main/studioPeerProtocol.js';
import { StudioPeerDelegations, type LocalDelegate } from '../../../src/vs/workbench/contrib/aiChat/browser/studioPeerDelegations.js';

const workspace = 'a'.repeat(32);
const client = { id: generateUuid(), name: '甲' };
const child: LocalDelegate = { sessionId: 'session-local', requestId: 'request-local', executionId: 'run-local', id: generateUuid(), type: 'Explore', name: 'alpha' };
const list = { kind: 'delegations', workspace, client };
const packet = { kind: 'delegationMessage', workspace, id: child.id, messageId: generateUuid(), text: '只看入口文件' };
const delivery = { ...packet, client };

function fixture() {
	const state = { active: [child], trusted: true, confirmed: 0, delivered: 0 };
	const opened = new DeferredPromise<void>();
	const decision = new DeferredPromise<boolean>();
	const inbox = new StudioPeerDelegations(
		() => state.active,
		async id => state.trusted && id === client.id,
		async (sender, name, text) => {
			state.confirmed++;
			assert.deepEqual([sender, name, text], [client.name, child.name, packet.text]);
			await opened.complete();
			return decision.p;
		},
		async (target, text, messageId) => {
			state.delivered++;
			assert.deepEqual([target, text, messageId], [child, packet.text, packet.messageId]);
			return true;
		},
	);
	return { inbox, state, opened, decision };
}

suite('Cross-window delegation relay', () => {
	test('the main process accepts exactly one recipient and one message with no caller-supplied origin', () => {
		assert.deepEqual(delegationOperation(packet, workspace), packet);
		assert.deepEqual(delegationOperation({ kind: 'delegations', workspace }, workspace), { kind: 'delegations', workspace });
		assert.ok(delegationOperation({ ...packet, text: '字'.repeat(4096) }, workspace));
		for (const change of [
			{ kind: 'send' }, { id: '*' }, { id: 'alpha' }, { id: 10 }, { messageId: '42' }, { messageId: '' },
			{ text: '字'.repeat(4097) }, { text: '  ' }, { text: null }, { text: { type: 'shutdown_response' } },
			{ session: 'session-local' }, { request: 'request-local' }, { client }, { source: '甲' },
		]) {
			assert.equal(delegationOperation({ ...packet, ...change }, workspace), undefined);
		}
	});

	test('project choices and receipts cannot include the local session, prompt, path, result or endpoint', () => {
		const extra = { cwd: '/private/dir', text: 'private result', prompt: 'private prompt', endpoint: 'https://host' };
		assert.deepEqual(delegationAnswer('delegations', [{ ...child, ...extra }]), [{ id: child.id, type: 'Explore', name: 'alpha' }]);
		for (const name of ['https://host/private', '/private/dir', 'C:\\Users\\someone', generateUuid(), 'a'.repeat(65), 'a\u202eb']) {
			assert.deepEqual(delegationAnswer('delegations', [{ ...child, name }]), [{ id: child.id, type: 'Explore', name: 'Explore' }]);
		}
		assert.deepEqual(delegationAnswer('delegations', [{ ...child, type: 'unknown' }, { ...child, id: '*' }]), []);
		assert.equal(delegationAnswer('delegationMessage', { ...extra, status: 'delivered' }), undefined);
		assert.equal(delegationAnswer('delegationMessage', 'delivered'), 'delivered');
		assert.equal(delegationAnswer('delegationSource', 'trusted'), false);
	});

	test('lost receipts reuse the same pending decision and successful delivery without a second prompt', async () => {
		const { inbox, state, opened, decision } = fixture();
		assert.equal(await inbox.serve(delivery), 'unavailable');
		assert.deepEqual(await inbox.serve(list), [{ id: child.id, type: 'Explore', name: 'alpha' }]);
		const first = inbox.serve(delivery);
		await opened.p;
		const repeated = inbox.serve({ ...delivery });
		assert.equal(await inbox.serve({ ...delivery, text: 'other' }), 'unavailable');
		assert.equal(await inbox.serve({ ...delivery, id: generateUuid() }), 'unavailable');
		assert.equal(await inbox.serve({ ...delivery, client: { ...client, id: generateUuid() } }), 'unavailable');
		assert.equal(state.confirmed, 1);
		assert.equal(state.delivered, 0);
		await decision.complete(true);
		assert.deepEqual(await Promise.all([first, repeated]), ['delivered', 'delivered']);
		state.active = [];
		assert.equal(await inbox.serve(delivery), 'delivered');
		assert.equal(await inbox.serve({ ...delivery, messageId: generateUuid() }), 'unavailable');
		assert.equal(state.confirmed, 1);
		assert.equal(state.delivered, 1);
	});

	test('decline is terminal and does not redeliver a prompt on retry', async () => {
		const { inbox, state, decision } = fixture();
		await inbox.serve(list);
		await decision.complete(false);
		assert.equal(await inbox.serve(delivery), 'declined');
		assert.equal(await inbox.serve(delivery), 'declined');
		assert.equal(state.confirmed, 1);
		assert.equal(state.delivered, 0);
	});

	for (const changed of ['id', 'sessionId', 'requestId', 'executionId', 'closed', 'trust']) {
		test('an approval cannot transfer after a change to ' + changed, async () => {
			const { inbox, state, opened, decision } = fixture();
			await inbox.serve(list);
			const answer = inbox.serve(delivery);
			await opened.p;
			if (changed === 'closed') { state.active = []; }
			else if (changed === 'trust') { state.trusted = false; }
			else { state.active = [{ ...child, [changed]: generateUuid() }]; }
			await decision.complete(true);
			assert.equal(await answer, 'unavailable');
			assert.equal(state.delivered, 0);
		});
	}
});

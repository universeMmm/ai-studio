/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ExpectedError } from '../../../../../base/common/errors.js';
import type { URI } from '../../../../../base/common/uri.js';
import { type IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import type { IWorkspace } from '../../../../../platform/workspace/common/workspace.js';
import { LocalChatSessionUri } from '../model/chatUri.js';

type Storage = Pick<IStorageService, 'get' | 'store' | 'remove'>;

function key(resource: URI): string | undefined {
	try {
		const id = LocalChatSessionUri.parseLocalSessionId(resource);
		if (id && LocalChatSessionUri.forSession(id).toString() === resource.toString()) { return 'ai-studio.sessionRules.v1.' + resource.path.slice(1); }
	} catch { /* not a local conversation */ }
	return undefined;
}

/** A session survives view disposal, but deleting its history removes the
 * rules with it. The storage scope is the same one as the local chat. */
export function forgetSessionRules(storage: Storage, scope: StorageScope, resource: URI): void {
	const name = key(resource);
	if (name) { storage.remove(name, scope); }
}

export function sessionRuleSnapshot(storage: Storage, workspace: IWorkspace, profile: string, resource: URI) {
	const name = key(resource);
	if (!name || !profile) { return undefined; }
	const scope = !workspace.configuration && !workspace.folders.length ? StorageScope.APPLICATION : StorageScope.WORKSPACE;
	const read = () => storage.get(name, scope);
	const raw = read();
	let value = '';
	if (raw !== undefined) {
		try {
			const data = JSON.parse(raw);
			if (data?.profile !== profile || data.session !== resource.toString() || typeof data.value !== 'string' || data.value.length > 16384
				|| !/^(?:- [^\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]{1,512}\n)+$/u.test(data.value)) { return undefined; }
			value = data.value;
		} catch { return undefined; }
	}
	return {
		value, scope, key: name, location: '仅当前会话', current: () => read() === raw,
		async save(text: string, check: () => void): Promise<void> {
			check();
			if (read() !== raw) { throw new ExpectedError('会话规则已经变化，请重新发送。'); }
			if (text) { storage.store(name, { profile, session: resource.toString(), value: text }, scope, StorageTarget.MACHINE); }
			else { storage.remove(name, scope); }
		},
	};
}

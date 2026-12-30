/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { isEqual } from '../../../../base/common/resources.js';
import type { URI } from '../../../../base/common/uri.js';
import type { IProjectMemoryService } from '../../../../platform/ai/browser/projectMemoryService.js';
import { ProjectMemoryStore, type ProjectMemoryOrigin, type ProjectMemorySnapshot } from '../../../../platform/ai/common/projectMemoryStore.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';

export class StudioProjectMemoryService extends Disposable implements IProjectMemoryService {
	declare readonly _serviceBrand: undefined;
	private readonly changed = this._register(new Emitter<URI>());
	readonly onDidChange = this.changed.event;

	constructor(
		@IUserDataProfileService private readonly profiles: IUserDataProfileService,
		@IFileService private readonly files: IFileService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@IWorkspaceTrustManagementService private readonly trust: IWorkspaceTrustManagementService,
	) { super(); }

	private store(current?: () => boolean): ProjectMemoryStore {
		const home = this.profiles.currentProfile.globalStorageHome;
		return new ProjectMemoryStore(this.files, home, root =>
			isEqual(home, this.profiles.currentProfile.globalStorageHome) && this.trust.isWorkspaceTrusted()
			&& isEqual(root, this.workspace.getWorkspaceFolder(root)?.uri) && (!current || current()));
	}

	has(root: URI): Promise<boolean> {
		return this.store().has(root);
	}

	read(root: URI, expected?: ProjectMemoryOrigin, current?: () => boolean): Promise<ProjectMemorySnapshot> {
		return this.store(current).read(root, expected);
	}

	async save(root: URI, revision: string, value: { text: string; id?: string; sessionId?: string }, current?: () => boolean): Promise<ProjectMemorySnapshot> {
		const snapshot = await this.store(current).save(root, revision, value);
		this.changed.fire(root);
		return snapshot;
	}

	async remove(root: URI, revision: string, id: string): Promise<ProjectMemorySnapshot> {
		const snapshot = await this.store().remove(root, revision, id);
		this.changed.fire(root);
		return snapshot;
	}
}

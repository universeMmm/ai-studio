/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { cancelOnDispose } from '../../../base/common/cancellation.js';
import { CancellationError } from '../../../base/common/errors.js';
import { Disposable, DisposableMap, DisposableStore, toDisposable } from '../../../base/common/lifecycle.js';
import { isUUID } from '../../../base/common/uuid.js';
import { IStudioAgentMiddlewareService, parseStudioMiddlewareDefinition, StudioMiddlewareDefinition } from '../../../platform/ai/common/agentMiddleware.js';
import { ExtensionIdentifier } from '../../../platform/extensions/common/extensions.js';
import { IWorkbenchExtensionEnablementService, IWorkbenchExtensionManagementService } from '../../services/extensionManagement/common/extensionManagement.js';
import { extHostNamedCustomer, IExtHostContext } from '../../services/extensions/common/extHostCustomers.js';
import { IExtensionService } from '../../services/extensions/common/extensions.js';
import { ExtHostContext, ExtHostStudioAgentMiddlewareShape, MainContext, MainThreadStudioAgentMiddlewareShape } from '../common/extHost.protocol.js';
import { invokeStudioMiddleware } from '../common/studioMiddlewareProtocol.js';
import { onDidWithdrawStudioExtension } from './studioExtensionLifecycle.js';

@extHostNamedCustomer(MainContext.MainThreadStudioAgentMiddleware)
export class MainThreadStudioAgentMiddleware extends Disposable implements MainThreadStudioAgentMiddlewareShape {
	private readonly proxy: ExtHostStudioAgentMiddlewareShape;
	private readonly registrations = this._register(new DisposableMap<string, DisposableStore>());
	private readonly owners = new Map<string, string>();
	private readonly revoked = new Set<string>();

	constructor(
		private readonly context: IExtHostContext,
		@IStudioAgentMiddlewareService private readonly service: IStudioAgentMiddlewareService,
		@IExtensionService private readonly extensions: IExtensionService,
		@IWorkbenchExtensionEnablementService enablement: IWorkbenchExtensionEnablementService,
		@IWorkbenchExtensionManagementService management: IWorkbenchExtensionManagementService,
	) {
		super();
		this.proxy = context.getProxy(ExtHostContext.ExtHostStudioAgentMiddleware);
		this._register(onDidWithdrawStudioExtension(enablement, management, owner => {
			this.revoked.add(owner);
			this.remove(owner);
		}));
		this._register(extensions.onDidChangeExtensions(({ removed }) => {
			for (const extension of removed) { this.remove(ExtensionIdentifier.toKey(extension.identifier)); }
		}));
	}

	private remove(owner: string): void {
		const registration = this.owners.get(owner);
		if (registration) { this.registrations.deleteAndDispose(registration); }
	}

	async $registerAgentMiddleware(extensionId: string, registration: string, value: StudioMiddlewareDefinition): Promise<void> {
		const definition = parseStudioMiddlewareDefinition(value);
		const owner = ExtensionIdentifier.toKey(extensionId);
		if (this._store.isDisposed || this.revoked.has(owner)) { throw new CancellationError(); }
		if (!isUUID(registration) || this.registrations.has(registration) || this.owners.has(owner)) {
			throw new Error('Invalid agent middleware registration.');
		}
		// Check the registry independently of the extension host, including which
		// host kind was actually assigned to this extension.
		const extension = this.extensions.extensions.find(candidate => ExtensionIdentifier.equals(candidate.identifier, owner));
		if (!extension?.enabledApiProposals?.includes('aiAgentMiddleware')
			|| this.extensions.getExtensionsStatus()[extension.identifier.value]?.runningLocation?.kind !== this.context.extensionHostKind) {
			throw new Error('Invalid agent middleware owner.');
		}
		const store = new DisposableStore();
		const lifetime = cancelOnDispose(store);
		this.registrations.set(registration, store);
		this.owners.set(owner, registration);
		store.add(toDisposable(() => this.owners.delete(owner)));
		try {
			const disposable = this.service.register(owner, definition, {
				onEvent: (event, token) => invokeStudioMiddleware(definition, event, token, lifetime,
					(data, cancellation) => this.proxy.$onAgentEvent(registration, data, cancellation)),
			});
			if (store.isDisposed) { disposable.dispose(); throw new CancellationError(); }
			store.add(disposable);
		} catch (error) {
			this.registrations.deleteAndDispose(registration);
			throw error;
		}
	}

	async $unregisterAgentMiddleware(registration: string): Promise<void> {
		this.registrations.deleteAndDispose(registration);
	}
}

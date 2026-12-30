/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type * as vscode from 'vscode';
import { CancellationToken, CancellationTokenSource } from '../../../base/common/cancellation.js';
import { CancellationError, onUnexpectedExternalError } from '../../../base/common/errors.js';
import { IDisposable, toDisposable } from '../../../base/common/lifecycle.js';
import { generateUuid } from '../../../base/common/uuid.js';
import { parseStudioMiddlewareDefinition, StudioMiddlewareChange, StudioMiddlewareEvent } from '../../../platform/ai/common/agentMiddleware.js';
import { ExtensionIdentifier, IExtensionDescription } from '../../../platform/extensions/common/extensions.js';
import type { ExtensionDescriptionRegistry } from '../../services/extensions/common/extensionDescriptionRegistry.js';
import type { Proxied } from '../../services/extensions/common/proxyIdentifier.js';
import { ExtHostStudioAgentMiddlewareShape, IMainContext, MainContext, MainThreadStudioAgentMiddlewareShape } from './extHost.protocol.js';
import { invokeStudioMiddleware } from './studioMiddlewareProtocol.js';

type MiddlewareRegistry = Pick<ExtensionDescriptionRegistry, 'onDidChange' | 'getExtensionDescription'>;

export class ExtHostStudioAgentMiddleware implements ExtHostStudioAgentMiddlewareShape {
	private readonly proxy: Proxied<MainThreadStudioAgentMiddlewareShape>;
	private readonly registrations = new Map<string, (event: StudioMiddlewareEvent, token: CancellationToken) => Promise<void | StudioMiddlewareChange>>();
	private readonly owners = new Set<string>();

	constructor(context: IMainContext) {
		this.proxy = context.getProxy(MainContext.MainThreadStudioAgentMiddleware);
	}

	registerAgentMiddleware(extension: IExtensionDescription, value: vscode.AIAgentMiddlewareDefinition,
		middleware: vscode.AIAgentMiddleware, registry: MiddlewareRegistry): IDisposable {
		if (!extension.enabledApiProposals?.includes('aiAgentMiddleware')) {
			throw new Error('This extension requires the aiAgentMiddleware proposal.');
		}
		const owner = ExtensionIdentifier.toKey(extension.identifier);
		const definition = parseStudioMiddlewareDefinition(value);
		const onEvent = middleware?.onEvent;
		if (typeof onEvent !== 'function') { throw new Error('Agent middleware requires an onEvent handler.'); }
		const handler = onEvent.bind(middleware);
		if (registry.getExtensionDescription(owner) !== extension) { throw new CancellationError(); }
		if (this.owners.has(owner)) { throw new Error('Agent middleware is already registered for this extension.'); }
		const registration = generateUuid();
		const lifetime = new CancellationTokenSource();
		this.owners.add(owner);
		this.registrations.set(registration, (event, token) => invokeStudioMiddleware(definition, event, token, lifetime.token, handler));
		const close = (notify: boolean) => {
			if (!this.registrations.delete(registration)) { return; }
			this.owners.delete(owner);
			listener.dispose();
			try {
				if (notify) { void this.proxy.$unregisterAgentMiddleware(registration).catch(onUnexpectedExternalError); }
			} finally {
				lifetime.dispose(true);
			}
		};
		const listener = registry.onDidChange(() => {
			if (registry.getExtensionDescription(owner) !== extension) { close(true); }
		});
		try {
			void this.proxy.$registerAgentMiddleware(owner, registration, definition).catch(error => {
				close(false);
				onUnexpectedExternalError(error);
			});
		} catch (error) {
			close(false);
			throw error;
		}
		return toDisposable(() => close(true));
	}

	async $onAgentEvent(registration: string, event: StudioMiddlewareEvent, token: CancellationToken): Promise<void | StudioMiddlewareChange> {
		const handler = this.registrations.get(registration);
		if (!handler) { throw new CancellationError(); }
		return handler(event, token);
	}
}

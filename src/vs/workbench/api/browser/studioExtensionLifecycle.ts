/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { combinedDisposable, IDisposable } from '../../../base/common/lifecycle.js';
import { ExtensionIdentifier } from '../../../platform/extensions/common/extensions.js';
import type { IWorkbenchExtensionEnablementService, IWorkbenchExtensionManagementService } from '../../services/extensionManagement/common/extensionManagement.js';

/** Activated extensions can remain loaded until reload. Withdraw Studio providers immediately. */
export function onDidWithdrawStudioExtension(
	enablement: IWorkbenchExtensionEnablementService,
	management: IWorkbenchExtensionManagementService,
	withdraw: (owner: string) => void,
): IDisposable {
	return combinedDisposable(
		enablement.onEnablementChanged(extensions => {
			for (const extension of extensions) {
				if (!enablement.isEnabled(extension)) { withdraw(ExtensionIdentifier.toKey(extension.identifier.id)); }
			}
		}),
		management.onDidUninstallExtension(event => {
			if (!event.error) { withdraw(ExtensionIdentifier.toKey(event.identifier.id)); }
		}),
		management.onDidChangeProfile(({ removed }) => {
			for (const extension of removed) { withdraw(ExtensionIdentifier.toKey(extension.identifier.id)); }
		}),
	);
}

/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Opaque observations within one provider and workspace scope. The location
 * includes the selected root, parent chain and name. These are comparison
 * values only: neither the observation nor a match grants access to a file.
 */
export type AIFileRevision =
	| { readonly kind: 'absent'; readonly location: string }
	| { readonly kind: 'file'; readonly location: string; readonly identity: string; readonly version: string };

export type AIFileObservation =
	| { readonly status: 'observed'; readonly revision: AIFileRevision }
	| { readonly status: 'unavailable'; readonly reason: 'unsupportedProvider' | 'unsupportedPlatform' | 'invalidTarget' | 'sensitive' | 'parentUnavailable' | 'unsupportedObject' | 'tooLarge' | 'unstable' | 'cancelled' | 'io' };

export type AIFileRevisionChange = 'unchanged' | 'versionChanged' | 'identityChanged' | 'appeared' | 'removed';

/** Only versionChanged is a candidate for refreshing a preview in the same scope.
 * A trusted editor save that replaces an object needs separate continuity evidence. */
export function compareAIFileRevisions(before: AIFileRevision, after: AIFileRevision): AIFileRevisionChange {
	if (before.location !== after.location) { return 'identityChanged'; }
	if (before.kind === 'absent') { return after.kind === 'absent' ? 'unchanged' : 'appeared'; }
	if (after.kind === 'absent') { return 'removed'; }
	if (before.identity !== after.identity) { return 'identityChanged'; }
	return before.version === after.version ? 'unchanged' : 'versionChanged';
}

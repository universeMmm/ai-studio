/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { equals } from '../../../base/common/objects.js';
import type { AttemptSide } from './attemptComparison.js';
import { type GitInputMatch, type GitInputQuery, isGitInputMatches, isGitInputQueryList } from './gitInput.js';
import { isSensitiveFile } from './sensitiveFiles.js';
import { isVerifiableStart, type VerifiedStart } from './turnContents.js';
import { isWindowsFileRelative } from './windowsFilePath.js';

/** The only source selector is the digest of the tracked file. The host
 * resolves it from its own enumeration. No caller supplies absolute paths,
 * check commands, copy destinations or a proposed edit to the source. */
export interface TurnPairStart {
	readonly type: 'create';
	/** Both copies use the very same selection when the model is the variable. */
	readonly compareModels?: true;
	readonly baseline: VerifiedStart;
	/** Original and current selections, followed by the complete file. */
	readonly queries: readonly GitInputQuery[];
	readonly matches: readonly GitInputMatch[];
}

export type TurnPairOperation = TurnPairStart | { readonly type: 'inspect' | 'review' | 'release' | 'revoke' }
	| { readonly type: 'skip'; readonly side: AttemptSide }
	| { readonly type: 'patch'; readonly side: AttemptSide; readonly text: string; readonly revision: string };

export type TurnPairLocation = 'source' | AttemptSide;
export type TurnPairVersions = Readonly<Record<TurnPairLocation, {
	readonly baseline: VerifiedStart;
	readonly revision: string;
}>>;
export type TurnPairResponse =
	| { readonly ok: true; readonly roots: Record<TurnPairLocation, string>; readonly definitions: string; readonly versions: TurnPairVersions; readonly sourceEdited?: true }
	| { readonly ok: false; readonly reason: 'unavailable' | 'busy' | 'changed' | 'incomplete' | 'closed'; readonly retained?: readonly string[] };

export function isTurnPairStart(value: unknown): value is TurnPairStart {
	const start = value as TurnPairStart;
	if (!start || start.type !== 'create' || Reflect.ownKeys(start).length !== (start.compareModels === true ? 5 : 4)
		|| (Object.hasOwn(start, 'compareModels') && start.compareModels !== true) || !isVerifiableStart(start.baseline)
		|| !isGitInputQueryList(start.queries) || start.queries.length !== 3 || !isGitInputMatches(start.matches, start.queries)) { return false; }
	const [original, current, full] = start.queries;
	return !!original.range && !!current.range && (start.compareModels === true) === equals(original.range, current.range)
		&& (!start.compareModels || equals(start.matches[0], start.matches[1]))
		&& Object.keys(full).length === 1 && start.queries.every(query => query.file === full.file && query.prefixBytes === undefined)
		&& start.matches.every((match, index) => !!match && (index === 2 || !match.prefix));
}

/** Keep the selected source separate from the frozen tests and configuration.
 * The first live runner supports one ordinary JavaScript/TypeScript source. */
export function isTurnPairSource(path: string): boolean {
	return isWindowsFileRelative(path) && !isSensitiveFile(path) && /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path)
		&& !/(?:^|\/)(?:\.|node_modules\/|__tests__\/|tests?\/)|(?:^|[./_-])(?:spec|tests?)(?:[./_-]|$)/i.test(path)
		&& !/(?:^|\/)[^/]*\.config\.[^/]+$/i.test(path);
}

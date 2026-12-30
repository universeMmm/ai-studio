/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isSensitiveFile } from './sensitiveFiles.js';
import type { TeamRequester } from './teamSubagents.js';

export interface DeleteTarget {
	readonly teamRequester?: TeamRequester;
	readonly root: string;
	readonly path: string;
	readonly bytes: number;
}

export type DeleteApprovalHandler = (toolCallId: string, target: DeleteTarget, signal: AbortSignal) => Promise<boolean>;

/** Direct removal is for a single ordinary source file under an authorized root.
 * A model cannot request a directory, a glob, an internal file or a path alias. */
export function isSourceTarget(path: string): boolean {
	return path.length <= 4096 && !isSensitiveFile(path) && !/[\\:*?"<>|\p{Cc}\p{Cf}\u2028\u2029]/u.test(path)
		&& path.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.') && part === part.trim())
		&& /\.(?:[cm]?[jt]sx?|pyi?|rb|php|rs|go|java|kt|kts|scala|swift|m|mm|c|cc|cpp|cxx|h|hh|hpp|cs|fs|vb|html?|css|less|scss|sass|vue|svelte|lua|dart|sql|sh|bash|zsh|r|jl|exs?|erl|hs|zig|clj|groovy|pl)$/i.test(path);
}

/** Match a complete imperative in the original user text only. Any other wording
 * goes through a per-file decision, including quotations, conditions and negation. */
export function namedDeletionTargets(text: string): string[] {
	if (text.length > 8192 || /[\r\n\p{Cf}]/u.test(text)) { return []; }
	const match = /^(?:(?:请\s*)?(?:删除|移除)\s*(?:(?:文件|源文件)(?:\s+|(?=[`"'「“])))?|(?:please\s+)?(?:delete|remove)\s+(?:(?:the\s+)?files?\s+)?)(.+?)[。.]?$/iu.exec(text.trim());
	if (!match) { return []; }
	const paths = match[1].split(/\s*[,，、]\s*|\s+and\s+|\s+和\s+/i).map(item => {
		const quoted = /^(?:`([^`]+)`|"([^"]+)"|'([^']+)'|「([^」]+)」|“([^”]+)”)$/.exec(item);
		return quoted ? quoted.slice(1).find(Boolean)! : /^[a-zA-Z0-9_@+./-]+$/.test(item) ? item : '';
	});
	return paths.length <= 32 && paths.every(isSourceTarget) ? [...new Set(paths)] : [];
}

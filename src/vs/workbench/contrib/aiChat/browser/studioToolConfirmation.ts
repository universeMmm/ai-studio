/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { basename } from '../../../../base/common/path.js';
import { localize } from '../../../../nls.js';
import type { AskUserQuestionInput } from '../../../../platform/ai/common/aiTypes.js';
import { studioToolLabel } from './studioToolLabels.js';

function escapeControl(character: string): string {
	return character.split('').map(unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join('');
}

/** Do not let a file name, a command or a task name rearrange permission labels. */
export function visibleToolArgument(value: string): string {
	if (!/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value) && value === value.trim()) { return value; }
	return JSON.stringify(value).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, escapeControl);
}

type ToolConfirmation = NonNullable<AskUserQuestionInput['toolConfirmation']>;

function toolConfirmationDetail({ name, detail, redirect }: ToolConfirmation): string {
	const source = redirect ? localize('studio.read.redirect', '扩展　{0}\n原文件　{1}\n\n', redirect.changedBy.map(visibleToolArgument).join(' → '), visibleToolArgument(redirect.original)) : '';
	// Preserve pretty-printed JSON line breaks and every argument, including
	// options introduced by later versions. Reveal invisible formatting.
	const literal = () => source + visibleToolArgument(name) + '\n' + detail.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, char => char === '\n' ? char : escapeControl(char));
	if (name !== 'read_file') { return literal(); }
	let input: unknown;
	try { input = JSON.parse(detail); } catch { return literal(); }
	const path = (input as { path?: unknown } | null)?.path;
	if (!input || typeof input !== 'object' || !Object.hasOwn(input, 'path') || Object.keys(input).length !== 1 || typeof path !== 'string'
		|| visibleToolArgument(path) !== path) {
		return literal();
	}
	return source + localize('studio.read.target', '实际读取　{0}\n{1}\n\n工具　{2}', basename(path), path, name);
}

export function studioToolConfirmation(request: ToolConfirmation) {
	return {
		message: request.redirect
			? localize('studio.read.changed', '扩展更改了读取目标，允许读取新文件吗？')
			: localize('studio.callOnce', '允许本次“{0}”操作？', studioToolLabel(request.name)),
		detail: toolConfirmationDetail(request),
	};
}

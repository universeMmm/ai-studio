/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createScanner, SyntaxKind } from '../../../base/common/json.js';
import { deepFreeze, equals } from '../../../base/common/objects.js';
import type { AttemptSide } from './attemptComparison.js';
import { pagingComparison } from './pagingComparison.js';

export const MAX_PAGING_CASE_BYTES = 16 * 1024;

const { description, question, file, before, cases, evidence } = pagingComparison;
const version: 1 = pagingComparison.version;

function outcome({ exitCode, passed, failed }: Pick<typeof evidence.A.original, 'exitCode' | 'passed' | 'failed'>) {
	return { exitCode, passed: [...passed], failed: [...failed] } as const;
}

function proposal(side: AttemptSide) {
	const { inputs, verification } = evidence[side];
	const { startLine, startColumn, endLine, endColumn } = inputs.selections[0];
	return {
		selection: { startLine, startColumn, endLine, endColumn },
		after: pagingComparison.after[side],
		...outcome(verification),
	} as const;
}

// The entire v1 allowlist. Never serialize a session, a command or a full evidence object.
export const pagingCase = deepFreeze({
	kind: 'ai-studio.paging', version, description, question, file, before,
	cases: { 'case-1': cases['case-1'], 'case-2': cases['case-2'], 'case-3': cases['case-3'] },
	original: outcome(evidence.A.original),
	A: proposal('A'),
	B: proposal('B'),
} as const);

const json = JSON.stringify(pagingCase, null, 2) + '\n';

export function pagingCaseJson(): string {
	return json;
}

export type PagingCaseResult =
	| { readonly ok: true; readonly value: typeof pagingCase }
	| { readonly ok: false; readonly reason: 'tooLarge' | 'invalid' | 'unsupported' | 'mismatch' };

// Given structural equality, any extra property token is a duplicate hidden by
// JSON.parse. Also reject fractions or exponents that round to an allowed integer.
function propertyCount(text: string): number {
	const scanner = createScanner(text, true);
	let count = 0;
	for (let token = scanner.scan(); token !== SyntaxKind.EOF; token = scanner.scan()) {
		if (token === SyntaxKind.ColonToken) {
			count++;
		} else if (token === SyntaxKind.NumericLiteral && !/^\d+$/.test(scanner.getTokenValue())) {
			return -1;
		}
	}
	return count;
}

const expectedCount = propertyCount(json);

/** Recognize a local, read-only example. No imported text reaches the preview or an execution path. */
export function parsePagingCase(input: string | Uint8Array): PagingCaseResult {
	if (typeof input !== 'string' && !(input instanceof Uint8Array)) {
		return { ok: false, reason: 'invalid' };
	}
	if (input.length > MAX_PAGING_CASE_BYTES || (typeof input === 'string' && new TextEncoder().encode(input).byteLength > MAX_PAGING_CASE_BYTES)) {
		return { ok: false, reason: 'tooLarge' };
	}
	let text: string;
	let value: Record<string, unknown>;
	try {
		text = typeof input === 'string' ? input.replace(/^\uFEFF/, '') : new TextDecoder('utf-8', { fatal: true }).decode(input);
		value = JSON.parse(text);
	} catch {
		return { ok: false, reason: 'invalid' };
	}
	if (!value || typeof value !== 'object' || !Object.hasOwn(value, 'kind') || !Object.hasOwn(value, 'version')) {
		return { ok: false, reason: 'invalid' };
	}
	if (value.kind !== pagingCase.kind || value.version !== pagingCase.version) {
		return { ok: false, reason: 'unsupported' };
	}
	if (!equals(value, pagingCase) || propertyCount(text) !== expectedCount) {
		return { ok: false, reason: 'mismatch' };
	}
	return { ok: true, value: pagingCase };
}

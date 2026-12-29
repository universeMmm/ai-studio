/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Classify only complete, direct test invocations. Task titles, shell fragments
// and process output are not evidence that a test was requested.
const testCommands = new Set([
	'npm test', 'npm run test', 'pnpm test', 'pnpm run test', 'yarn test', 'yarn run test',
	'node --test', 'cargo test', 'go test', 'go test ./...', 'pytest', 'python -m pytest', 'python3 -m pytest',
]);

export function isDirectTestCommand(command: string): boolean {
	return testCommands.has(command.trim().replace(/[ \t]+/g, ' '));
}

/** A test with arguments needs the same stale-draft checks. This looser
 * match must never be used to certify that a direct test ran. */
export function startsWithTestCommand(command: string): boolean {
	return /^(?:(?:npm|pnpm|yarn) (?:run )?test|node (?:--test|(?:\.\/)?verify\.[cm]?js)|cargo test|go test|(?:python3? -m )?pytest)(?: |$)/u.test(command.trim().replace(/[ \t]+/g, ' '));
}

/** Transient primary-tool evidence. Commands, paths and messages are not
 * suitable for direct storage in a shared run summary. */
export type ToolCheck = {
	readonly kind: 'command';
	readonly cwd: string;
	readonly sandbox: string;
	readonly command: string;
	readonly exitCode: number;
	readonly test: boolean;
	readonly taskId?: string;
} | {
	readonly kind: 'diagnostics';
	readonly path?: string;
	readonly truncated: boolean;
	readonly items: readonly {
		readonly path: string;
		readonly line: number;
		readonly column: number;
		readonly severity: 'error' | 'warning' | 'info';
		readonly message: string;
		readonly source?: string;
	}[];
};

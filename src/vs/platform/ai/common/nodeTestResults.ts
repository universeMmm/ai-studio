/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isAbsolute, relative, resolve } from '../../../base/common/path.js';
import { isSensitiveFile } from './sensitiveFiles.js';
import type { ToolCheck } from './toolCheck.js';

type Command = Extract<ToolCheck, { kind: 'command' }>;
export interface TestResult {
	readonly name: string;
	readonly failed: boolean;
	readonly location?: { readonly path: string; readonly line: number; readonly column: number };
}

/** Output can only suggest a location. Opening it requires a fresh workspace and disk check. */
function location(text: string, cwd: string): TestResult['location'] {
	const match = /^(.+):([1-9]\d{0,7}):([1-9]\d{0,7})$/u.exec(text);
	if (!match || !isAbsolute(cwd) || !/\.[cm]?[jt]s$/i.test(match[1])
		|| /[\p{Cc}\p{Cf}]|(^|[\\/])\.\.([\\/]|$)|^[/\\]{2}/u.test(match[1])) { return; }
	const path = resolve(cwd, match[1]);
	const child = relative(cwd, path);
	if (!child || isAbsolute(child) || /^(?:\.\.[/\\]|\.\.$)|[:?#]/.test(child) || isSensitiveFile(child)) { return; }
	return { path, line: Number(match[2]), column: Number(match[3]) };
}

/** A display aid for the direct Node test runner, never execution evidence.
 * Only flat, uniquely named, complete TAP or spec results are comparable.
 * Declined commands, mixed output and ambiguous formats retain the raw view. */
export function nodeTestResults(check: Command, output: string): readonly TestResult[] | undefined {
	if (!check.test || !/^node[ \t]+--test$/.test(check.command.trim()) || output.length > 16384
		|| (check.exitCode !== 0 && check.exitCode !== 1)) { return; }
	const text = check.exitCode ? output.replace(/^(?:Sandboxed command|Command) failed \(exit 1\): /, '') : output;
	const lines = text.trimEnd().split(/\r?\n/);
	const tap = lines[0] === 'TAP version 13';
	const summary = lines.findIndex(line => /^(?:#|ℹ) tests \d+$/.test(line));
	if (summary < 1 || summary + 8 > lines.length || tap && summary + 8 !== lines.length) { return; }
	const counts = ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo', 'duration_ms'].map((metric, i) => {
		const prefix = (tap ? '# ' : 'ℹ ') + metric + ' ';
		const value = lines[summary + i].slice(prefix.length);
		return lines[summary + i].startsWith(prefix) && (metric === 'duration_ms' ? /^\d+(?:\.\d+)?$/ : /^\d+$/).test(value) ? Number(value) : NaN;
	});
	const [total, suites, passed, failed, cancelled, skipped, todo] = counts;
	if (!counts.every(Number.isFinite) || !total || total > 32 || suites || cancelled || skipped || todo
		|| passed + failed !== total || (failed > 0) !== (check.exitCode !== 0)) { return; }
	const results: TestResult[] = [];
	const names = new Set<string>();
	let cursor = tap ? 1 : 0;
	for (let i = 1; i <= total; i++) {
		const line = lines[cursor++];
		const row = tap ? /^(not ok|ok) (\d+) - (.+)$/u.exec(lines[cursor++] ?? '') : /^(✖|✔) (.+) \(\d+(?:\.\d+)?ms\)$/u.exec(line ?? '');
		if (!row || tap && (Number(row[2]) !== i || line !== '# Subtest: ' + row[3])) { return; }
		const name = tap ? row[3] : row[2];
		if (names.has(name) || name.length > 200 || !name.trim() || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(name)) { return; }
		names.add(name);
		const failure = row[1] === (tap ? 'not ok' : '✖');
		let source: TestResult['location'];
		if (tap) {
			if (lines[cursor++] !== '  ---') { return; }
			let duration = false;
			let located = false;
			while (cursor < summary && lines[cursor] !== '  ...') {
				const item = lines[cursor++];
				if (item && !item.startsWith('  ')) { return; }
				if (item.startsWith('  duration_ms:')) {
					if (duration || !/^  duration_ms: \d+(?:\.\d+)?$/.test(item)) { return; }
					duration = true;
				}
				if (failure && item.startsWith('  location:')) {
					const at = /^  location: '(.+)'$/.exec(item);
					source = !located && at ? location(at[1], check.cwd) : undefined;
					located = true;
				}
			}
			if (!duration || lines[cursor++] !== '  ...') { return; }
		}
		results.push({ name, failed: failure, location: source });
	}
	if (tap && lines[cursor++] !== '1..' + total || cursor !== summary || results.filter(r => r.failed).length !== failed) { return; }
	if (!tap) {
		const tail = lines.slice(summary + 8);
		if (!failed && tail.length || failed && (tail[0] !== '' || tail[1] !== '✖ failing tests:')) { return; }
		const matched = new Set<string>();
		for (let i = 2; i < tail.length; i++) {
			if (!tail[i] || tail[i].startsWith('  ')) { continue; }
			if (!tail[i].startsWith('test at ')) { return; }
			const name = /^✖ (.+) \(\d+(?:\.\d+)?ms\)$/u.exec(tail[i + 1] ?? '')?.[1];
			if (!name) { return; }
			const index = results.findIndex(r => r.name === name && r.failed);
			if (index < 0 || matched.has(name)) { return; }
			matched.add(name);
			results[index] = { ...results[index], location: location(tail[i].slice(8), check.cwd) };
			i++;
		}
		if (matched.size !== failed) { return; }
	}
	return results;
}

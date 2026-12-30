/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { resolve } from '../../../base/common/path.js';
import { isWindows } from '../../../base/common/platform.js';
import { isDirectTestCommand, startsWithTestCommand } from './toolCheck.js';
import { classifyTool } from './toolPolicy.js';
import type { AgentToolCall, ToolOutcome } from './toolRuntime.js';

/** Local observation only. Never forward arguments, paths or process output. */
export interface TeamCommandReceipt {
	readonly kind: 'test' | 'inspection' | 'command';
	readonly exitCode: number;
}

// These checks classify observed results only. Never use them for permissions
// or infer how many tests a project-specific script actually exercised.
function inspectCommand(input: unknown, exitCode: number | undefined, windows: boolean) {
	if (typeof input !== 'string' || exitCode === undefined || !Number.isSafeInteger(exitCode) || exitCode < 0) { return; }
	const command = input.trim().replace(/[ \t]+/g, ' ');
	if (!command) { return; }
	// In PowerShell the native test runner's status is explicitly propagated.
	// An arbitrary shell chain can return zero even if the check failed.
	const single = windows ? command.replace(/ *; *exit \$LASTEXITCODE$/iu, '') : command;
	const compound = /[;&|<>$\x60()\r\n]/u.test(single);
	// Compare executable basenames so an absolute path or a quoted program
	// name does not turn a version query into verification. Do not reparse
	// or execute the normalized form.
	const program = /^(?:"([^"]+)"|'([^']+)'|([^ ]+))(?: |$)/u.exec(single);
	const executable = (program?.[1] ?? program?.[2] ?? program?.[3] ?? '').split(/[\\/]/).at(-1)!.replace(/\.(?:exe|cmd|bat)$/iu, '');
	const args = single.slice(program?.[0].length).replace(/['"]/gu, '');
	const invocation = executable + (args ? ' ' + args : '');
	const inspection = !compound && (
		/^(?:echo|printf|pwd|ls|dir|cat|date|whoami|uname|true|:|exit|which|where|write-host|write-output|get-location|get-childitem|get-content|get-date)$/iu.test(executable)
		|| /^(?:#|(?:npm|yarn|pnpm) (?:list|ls|view|version|help)(?: |$)|(?:npm|yarn|pnpm) run$)/iu.test(invocation)
		|| /^git (?:-C [^ ]+ )?(?:status|log|show|branch|rev-parse|ls-files|version|help)(?: |$)/iu.test(invocation)
		|| /^git (?:-C [^ ]+ )?diff(?: |$)/iu.test(invocation) && !/ (?:--exit-code|--quiet|--check)(?: |$)/u.test(invocation)
		|| / (?:--version|--help|-h)(?: |$)/u.test(invocation)
		|| /^(?:node|npm|pnpm|yarn|npx|bun|deno|ruby|python3?|cargo|rustc|java|dotnet) (?:-v|-version)$/iu.test(invocation)
		|| /^go version(?: |$)/iu.test(invocation)
	);
	const indirect = compound || !executable || /^(?:sh|bash|zsh|fish|cmd|powershell|pwsh|eval|source|env|command)$/iu.test(executable)
		|| /^(?:node|python3?|ruby|perl|deno|bun) (?:-e|-p|-c|--eval|--print|eval)(?: |$|=)/iu.test(invocation);
	const receipt: TeamCommandReceipt = { kind: isDirectTestCommand(command) ? 'test' : inspection ? 'inspection' : 'command', exitCode };
	return { receipt, indirect };
}

export function teamCommandReceipt(input: unknown, exitCode: number | undefined): TeamCommandReceipt | undefined {
	return inspectCommand(input, exitCode, isWindows)?.receipt;
}

interface Outcome {
	readonly outcome: ToolOutcome;
	readonly code?: 'studio.commandNotRun';
	readonly text?: string;
	readonly exitCode?: number;
	readonly editorOnly?: true;
}

// Exit 1 is also a normal “no matches” result for a direct search. Never
// extend this exception to a pipeline, a subprocess or a file capture.
function noMatches(command: string): boolean {
	return /^(?:rg|grep|git[ \t]+grep|which|command[ \t]+-v)[ \t]+[^;&|`$()<>\\\r\n]+$/u.test(command)
		&& !/(?:^|\s)--pre(?:=|\s)/u.test(command);
}

function commandFailure(command: string, capture: boolean, result: Outcome): string {
	// This code is issued only before dispatch. The host supplies a localized
	// reason such as a missing sandbox dependency. Never pass process text.
	if (result.code === 'studio.commandNotRun' && result.exitCode === undefined) { return result.text || '命令未执行。'; }
	if (result.outcome === 'denied') {
		return capture ? '命令或输出写入未获允许。' : '命令未获允许，未执行。';
	}
	if (result.exitCode === 0 && capture) { return '命令输出写入失败。'; }
	const label = startsWithTestCommand(command) ? '测试失败' : '命令执行失败';
	return label + (Number.isSafeInteger(result.exitCode) ? '（退出码 ' + result.exitCode + '）。' : '。');
}

/** Only the current member's host observations can clear its failed work.
 * Keys are transient. Never include arguments, paths or stderr in a handoff. */
export class TeamToolResults {
	private readonly pending = new Map<string, { reason: string; notRun?: 'test' | 'command' }>();
	private verification: 'direct' | 'inspection' | 'indirect' | undefined;

	constructor(private readonly root: string | undefined, private readonly windows = isWindows) { }

	record(call: AgentToolCall, result: Outcome, committed = false): TeamCommandReceipt | undefined {
		if (call.name === 'run_command') {
			const { command, stdoutFile, taskId } = call.input;
			const capture = Object.hasOwn(call.input, 'stdoutFile');
			const key = JSON.stringify(['command', command, capture, stdoutFile, taskId]);
			const direct = typeof command === 'string' ? command.trim().replace(/[ \t]+/g, ' ') : '';
			const observed = inspectCommand(command, result.exitCode, this.windows);
			if (result.outcome === 'success') {
				if (result.exitCode === 0 && (!capture || committed && !result.editorOnly)) { this.pending.delete(key); }
				if (observed?.receipt.exitCode === 0) {
					if (observed.receipt.kind === 'inspection') { this.verification ??= 'inspection'; }
					else { this.verification = observed.indirect ? 'indirect' : 'direct'; }
				}
			} else if (!(result.outcome === 'error' && result.exitCode === 1 && !capture && noMatches(direct))) {
				const notRun = result.code === 'studio.commandNotRun' && result.exitCode === undefined;
				this.pending.set(key, {
					reason: commandFailure(direct, capture, result),
					notRun: notRun ? startsWithTestCommand(direct) ? 'test' : 'command' : undefined,
				});
			}
			return observed?.receipt;
		}
		const { scope, capability } = classifyTool(call.name);
		if (scope !== 'workspace' || capability !== 'write') { return; }
		const path = call.input.path;
		const target = this.root && typeof path === 'string' && path && !path.split(/[\\/]/).includes('..') ? resolve(this.root, path) : path;
		const operation = call.name === 'delete_file' ? '删除' : '写入';
		const key = JSON.stringify([operation, target]);
		if (result.outcome === 'success') {
			// A no-op and an unsaved draft cannot repair a refused disk write.
			if (committed && !result.editorOnly) { this.pending.delete(key); }
		} else {
			this.pending.set(key, { reason: '文件' + operation + (result.outcome === 'denied' ? '未获允许。' : '失败。') });
		}
		return undefined;
	}

	get failure(): string | undefined {
		return this.pending.size ? [...new Set([...this.pending.values()].map(item => item.reason))].join('') : undefined;
	}

	/** Called only for a successfully verified private child in this same task.
	 * Keep the actual receipt on the child and any failed parent work pending. */
	acceptChildVerification(): void {
		this.verification = 'direct';
	}

	get verificationFailure(): string | undefined {
		if (this.verification === 'direct') { return undefined; }
		if (this.verification === 'indirect') { return '退出码只代表整条命令，请单独运行验证命令。'; }
		if (this.verification === 'inspection') { return '只查询了信息，未执行验证命令。'; }
		return '未收到成功执行的验证命令结果。';
	}

	/** A mixed failure must not hide a command that ran and failed. */
	get commandNotRun(): 'test' | 'command' | undefined {
		return this.pending.size === 1 ? this.pending.values().next().value?.notRun : undefined;
	}
}

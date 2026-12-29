/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { generateUuid } from '../../../base/common/uuid.js';
import type { URI } from '../../../base/common/uri.js';
import type { AIMessage } from './aiTypes.js';
import type { InputRecorder } from './inputRecord.js';
import { includesGlobalRules, type RuleScope } from './ruleFiles.js';
import { allowedInReadOnly } from './toolPolicy.js';

export interface ExecutionSnapshot {
	readonly id: string;
	readonly sessionId?: string;
	readonly requestId?: string;
	readonly state: 'running' | 'pausing' | 'paused' | 'stopping';
	readonly readOnly: boolean;
	/** Scope of future supplements for this execution, independent of the draft. */
	readonly team?: true;
}

export interface ExecutionSupplement {
	readonly text?: string;
	readonly readOnly?: boolean;
}

export function isReadOnlySupplement(text: string): boolean {
	return /^(只读|read[- ]?only)[。.!！]?$/i.test(text.trim());
}

/** A live run owns its checkpoints. No suspended continuations are serialized or replayed. */
export class AgentExecution {
	private current: ExecutionSnapshot;
	private interrupt = new AbortController();
	private readonly supplements: string[] = [];
	private latestText?: string;
	private readonly children = new Set<symbol>();
	/** A member awaiting its own foreground workers cannot checkpoint until
	 * those workers return. Only the current leaves need to park on pause. */
	private readonly parents = new Map<symbol, symbol>();
	private readonly waiting = new Set<symbol>();
	private readonly wake = new Set<() => void>();
	private readonly disabledTools = new Set<string>();
	private selectedProject?: URI;
	private instructions?: string;
	private scope?: RuleScope;

	constructor(sessionId: string | undefined, requestId: string | undefined, private readonly changed: () => void, readOnly = false, team = false) {
		this.current = Object.freeze({ id: generateUuid(), sessionId, requestId, state: 'running', readOnly, ...(team && { team: true as const }) });
	}

	get snapshot(): ExecutionSnapshot { return this.current; }
	get revision(): number { return this.supplements.length; }
	/** User text for the current revision, before adding any read-only instruction. */
	get latestSupplement(): string | undefined { return this.latestText; }
	/** Invalidates approvals, without cancelling work already committed to the execution backend. */
	get interruptSignal(): AbortSignal { return this.interrupt.signal; }

	/** Host-provided request scope, shared by foreground delegates. Neither
	 * supplements nor an agent's tool arguments replace the selected root. */
	get projectRoot(): URI | undefined { return this.selectedProject; }
	get projectInstructions(): string | undefined { return this.instructions; }
	get ruleScope(): RuleScope | undefined { return this.scope; }
	get hasPersonalRule(): boolean { return includesGlobalRules(this.scope); }

	restrictProject(root: URI): void {
		if (this.selectedProject && this.selectedProject.toString() !== root.toString()) {
			throw new Error('本轮已选定其他项目，请重新发起请求。');
		}
		this.selectedProject = root;
	}

	setProjectInstructions(block: string, scope: RuleScope = 'project'): void {
		this.instructions = block;
		this.scope = block ? scope : undefined;
	}

	restrictTools(names: readonly string[]): void {
		for (const name of names) { this.disabledTools.add(name); }
		if (this.disabledTools.has('read_file')) { this.disabledTools.add('NotebookRead'); }
		if (this.disabledTools.has('NotebookRead') || this.disabledTools.has('edit_file')) { this.disabledTools.add('NotebookEdit'); }
	}

	pause(id: string): boolean {
		if (this.current.id !== id || this.current.state !== 'running') { return false; }
		this.current = Object.freeze({ ...this.current, state: 'pausing' });
		this.interrupt.abort();
		this.changed();
		return true;
	}

	resume(id: string, supplement?: ExecutionSupplement): boolean {
		if (this.current.id !== id || this.current.state !== 'paused') { return false; }
		const text = supplement?.text?.trim() ?? '';
		const readOnly = this.current.readOnly || !!supplement?.readOnly || isReadOnlySupplement(text);
		if (text || readOnly !== this.current.readOnly) { this.latestText = text || undefined; }
		if (readOnly && !this.current.readOnly && !text.includes('只读')) {
			this.supplements.push(text ? '只读\n' + text : '只读');
		} else if (text) {
			this.supplements.push(text);
		}
		this.interrupt = new AbortController();
		this.current = Object.freeze({ ...this.current, state: 'running', readOnly });
		this.release();
		this.changed();
		return true;
	}

	stop(): void {
		if (this.current.state === 'stopping') { return; }
		this.current = Object.freeze({ ...this.current, state: 'stopping' });
		this.interrupt.abort();
		this.release();
		this.changed();
	}

	private release(): void {
		this.waiting.clear();
		for (const resolve of this.wake) { resolve(); }
		this.wake.clear();
	}

	registerChild(parent?: symbol): symbol {
		const id = Symbol();
		this.children.add(id);
		if (parent && this.children.has(parent)) { this.parents.set(id, parent); }
		return id;
	}

	finishChild(id: symbol): void {
		this.children.delete(id);
		this.parents.delete(id);
		this.waiting.delete(id);
		if (this.children.size) { this.updatePaused(); }
	}

	private updatePaused(): void {
		if (this.current.state !== 'pausing') { return; }
		const suspended = new Set(this.parents.values());
		if ([...this.children].every(child => this.waiting.has(child) || suspended.has(child))) {
			this.current = Object.freeze({ ...this.current, state: 'paused' });
			this.changed();
		}
	}

	/** The parent awaits all foreground delegates. While they are active each must reach a boundary. */
	async checkpoint(signal: AbortSignal, child?: symbol): Promise<void> {
		signal.throwIfAborted();
		while (this.current.state === 'pausing' || this.current.state === 'paused') {
			if (child) { this.waiting.add(child); }
			await new Promise<void>(resolve => {
				const done = () => {
					this.wake.delete(done);
					signal.removeEventListener('abort', done);
					resolve();
				};
				this.wake.add(done);
				signal.addEventListener('abort', done, { once: true });
				this.updatePaused();
			});
			signal.throwIfAborted();
		}
	}

	permits(name: string): boolean {
		return !this.disabledTools.has(name) && (!this.current.readOnly || allowedInReadOnly(name));
	}

	denial(name: string, revision: number): string | undefined {
		if (this.disabledTools.has(name)) { return '项目配置已禁用此工具，本次调用未执行。'; }
		if (!this.permits(name)) { return '已切换到只读模式，此操作未执行。'; }
		if (revision !== this.revision) { return '用户已补充要求，原调用已作废。请根据最新要求重新判断。'; }
		return undefined;
	}

	/** Preserve the provider's assistant → matching tool results → user message order. */
	appendSupplements(messages: AIMessage[], revision: number, recorder?: Pick<InputRecorder, 'supplement'>): number {
		for (let index = revision; index < this.supplements.length; index++) {
			const message: AIMessage = { role: 'user', content: this.supplements[index] };
			recorder?.supplement(message, index + 1);
			messages.push(message);
		}
		return this.revision;
	}
}

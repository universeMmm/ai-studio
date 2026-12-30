/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { extUriBiasedIgnorePathCase } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { IAIAgentService } from '../../../../platform/ai/browser/aiAgentService.js';
import { IAIModelService } from '../../../../platform/ai/browser/aiModelService.js';
import { attemptDigest, prepareAttemptModel } from '../../../../platform/ai/browser/attemptModel.js';
import { runTurnCheck, turnCheckCommand } from '../../../../platform/ai/browser/pagingCheck.js';
import { loadProjectConfiguration } from '../../../../platform/ai/browser/projectConfiguration.js';
import { IStudioFileEdits } from '../../../../platform/ai/browser/studioFileEdits.js';
import { TurnAdoption } from '../../../../platform/ai/browser/turnAdoption.js';
import type { AttemptCheck, AttemptSide } from '../../../../platform/ai/common/attemptComparison.js';
import type { AttemptModelPair } from '../../../../platform/ai/common/attemptModels.js';
import type { AttemptPlan, AttemptRun } from '../../../../platform/ai/common/attemptSession.js';
import { getAIStudioIpcRenderer, type AIStudioIpcRenderer } from '../../../../platform/ai/common/desktopIpc.js';
import { capturePagingRunPermissions } from '../../../../platform/ai/common/pagingRunPermissions.js';
import { projectConfigPath } from '../../../../platform/ai/common/projectConfiguration.js';
import { ToolMutationQueue } from '../../../../platform/ai/common/toolMutationQueue.js';
import type { TurnPairOperation, TurnPairResponse } from '../../../../platform/ai/common/turnPair.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { FileChangeType, IFileService } from '../../../../platform/files/common/files.js';
import type { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';
import { IWorkingCopyService } from '../../../services/workingCopy/common/workingCopyService.js';
import type { TurnRunSource } from '../../aiChat/browser/studioTurnComparison.js';
import { IChatService } from '../../chat/common/chatService/chatService.js';
import { StudioAttemptComparison } from './studioAttemptComparison.js';
import type { ComparisonDocument } from './studioComparisonView.js';
import type { ApprovePagingStep, PagingProgress } from './studioPagingRunDialog.js';

const changed = '选区、项目、模型或权限已变化，请重新核对起点。';
const unavailable = '无法建立独立工作树。请检查项目、Git 和目录权限。';
const occupied = '有其他任务正在进行，请在任务结束后重试。';
const sides = ['A', 'B'] as const;

class TurnError extends Error { }

async function request(ipc: AIStudioIpcRenderer, workspace: string, id: string, operation: TurnPairOperation, signal?: AbortSignal): Promise<TurnPairResponse> {
	signal?.throwIfAborted();
	const requestId = generateUuid();
	const cancel = () => { void ipc.invoke('vscode:ai-studio:cancelExec', requestId).catch(() => {}); };
	signal?.addEventListener('abort', cancel, { once: true });
	try {
		return await ipc.invoke<TurnPairResponse>('vscode:ai-studio:turnPair', requestId, workspace, id, operation);
	} finally {
		signal?.removeEventListener('abort', cancel);
	}
}

/** A reviewed request is the only entry point. The source is never
 * reconstructed from a receipt or materialized in a chat transcript. */
export async function startTurnRun(accessor: ServicesAccessor, source: TurnRunSource, id: string, signal: AbortSignal,
	approve: ApprovePagingStep, progress: PagingProgress,
	onRetained: (reveal: () => Promise<void>) => void, pair?: AttemptModelPair): Promise<ComparisonDocument> {
	const ipc = getAIStudioIpcRenderer();
	const models = accessor.get(IAIModelService);
	const agent = accessor.get(IAIAgentService);
	const configuration = accessor.get(IConfigurationService);
	const trust = accessor.get(IWorkspaceTrustManagementService);
	const workspace = accessor.get(IWorkspaceContextService);
	const workingCopies = accessor.get(IWorkingCopyService);
	const commands = accessor.get(ICommandService);
	const files = accessor.get(IFileService);
	const log = accessor.get(ILogService);
	const edits = accessor.get(IStudioFileEdits);
	const chat = accessor.get(IChatService);
	const profiles = accessor.get(IUserDataProfileService);
	const { id: workspaceId, folders } = workspace.getWorkspace();
	const folder = folders[0];
	if (!ipc || !edits.useNative || folders.length !== 1 || folder.uri.toString() !== source.root.toString()) { throw new TurnError(unavailable); }
	const lifetime = new DisposableStore();
	let session: StudioAttemptComparison | undefined;
	const grant = capturePagingRunPermissions(configuration, trust, workspace, lifetime, () => session?.expire());
	if (!grant) {
		lifetime.dispose();
		throw new TurnError('需要受信任的本地项目，并允许读写文件和运行检查。');
	}
	const release = agent.tryAcquireTaskSlot();
	if (!release) { lifetime.dispose(); throw new TurnError(occupied); }

	const ended = new AbortController();
	const access = AbortSignal.any([ended.signal, grant.signal]);
	let transferred = false;
	let preparing = true;
	let createdPair = false;
	const sourceUri = source.model.sessionResource;
	const invoke = (operation: TurnPairOperation, active?: AbortSignal) => request(ipc, workspaceId, id, operation, active);
	const close = async () => {
		// Closing a tab must also dismiss a pending draft review. This is
		// separate from revoking read access: normal close may reclaim clean copies.
		ended.abort();
		if (!createdPair) { return; }
		createdPair = false;
		const retained = await invoke({ type: grant.current() ? 'release' : 'revoke' }).catch(() => undefined);
		if (!transferred && retained && !retained.ok && grant.current()) {
			for (const path of retained.retained ?? []) {
				onRetained(() => commands.executeCommand<void>('revealFileInOS', URI.file(path)));
			}
		}
	};
	try {
		const owner = chat.acquireExistingSession(sourceUri, 'AIStudio#turnComparison');
		if (!owner) { throw new TurnError(changed); }
		lifetime.add(owner);
		lifetime.add(profiles.onDidChangeCurrentProfile(grant.revoke));
		lifetime.add(source.model.onDidDispose(grant.revoke));
		lifetime.add(source.model.onDidChange(event => {
			if (event.kind === 'setHidden' || event.kind === 'removeRequest' || event.kind === 'changedRequest' && !source.current()) { grant.revoke(); }
		}));
		lifetime.add(chat.onDidDisposeSession(event => {
			if (event.sessionResources.some(uri => uri.toString() === sourceUri.toString())) { grant.revoke(); }
		}));
		const config = URI.joinPath(source.root, projectConfigPath);
		lifetime.add(files.onDidFilesChange(event => { if (event.affects(config)) { grant.revoke(); } }));
		const roots = [source.root];
		const task = AbortSignal.any([signal, access]);
		const input = await source.read();
		if (!input || !source.current() || task.aborted) { throw new TurnError(changed); }
		const { path, before, uri } = input;
		lifetime.add(files.onDidFilesChange(event => {
			if (event.contains(uri, FileChangeType.DELETED)) { grant.revoke(); }
		}));
		const disallowed = (resource: URI) => roots.some(root => extUriBiasedIgnorePathCase.isEqualOrParent(resource, root))
			&& !(transferred && uri.toString() === resource.toString());
		lifetime.add(workingCopies.onDidChangeDirty(copy => { if (disallowed(copy.resource)) { grant.revoke(); } }));
		const allowed = () => {
			if (access.aborted || !grant.current()) { return false; }
			if (!source.current() || workingCopies.dirtyWorkingCopies.some(copy => disallowed(copy.resource))) { grant.revoke(); }
			return grant.current();
		};
		if (!allowed()) { throw new TurnError(changed); }
		const project = await loadProjectConfiguration(files, folder, CancellationToken.None);
		if (grant.rules.some(({ tool }) => project?.config.disabledTools.includes(tool))) {
			throw new TurnError('项目设置已停用所需工具，请检查工具权限。');
		}
		const permissions = await attemptDigest({ path, command: turnCheckCommand, policy: 'readOnly', tools: [],
			isolated: true, rules: grant.rules, project: project?.configDigest });
		const command = await attemptDigest(turnCheckCommand);
		const { queries, matches } = source.start;
		const create = pair ? { ...source.start, compareModels: true as const,
			queries: [queries[1], queries[1], queries[2]], matches: [matches[1], matches[1], matches[2]] } : source.start;
		if (create.compareModels && !pair) { throw new TurnError(changed); }
		const range = (index: number) => {
			const [startLine, startColumn, endLine, endColumn] = create.queries[index].range!;
			return { path, startLine, startColumn, endLine, endColumn };
		};
		const model = await prepareAttemptModel(models, { question: source.question, path, before, permissions, A: range(0), B: range(1) }, pair);
		const checkActive = () => {
			task.throwIfAborted();
			if (!allowed() || !model.current()) { throw new TurnError(changed); }
		};
		checkActive();
		const created = await invoke(create, task);
		if (!created.ok) {
			if (grant.current()) {
				for (const path of created.retained ?? []) { onRetained(() => commands.executeCommand<void>('revealFileInOS', URI.file(path))); }
			}
			throw new TurnError(unavailable);
		}
		createdPair = true;
		const root = (side: AttemptSide) => URI.file(created.roots[side]);
		roots.push(root('A'), root('B'));
		const inspect = async (active?: AbortSignal) => {
			if (!allowed()) { throw new TurnError(changed); }
			const result = await invoke({ type: active ? 'inspect' : 'review' }, active ?? access);
			if (!result.ok || !allowed() || result.definitions !== created.definitions) { throw new TurnError(changed); }
			return result;
		};
		const adoption = new TurnAdoption({
			root: source.root, uri, path, before, current: allowed, signal: access, verify: async () => { await inspect(); },
		}, edits, ToolMutationQueue.forFiles(files));
		checkActive();
		await adoption.bind();
		const definitions = created.definitions;
		const cases: Record<string, string> = {};
		const start = created.versions;
		const plan: AttemptPlan = {
			source: start.source.baseline, targetRevision: start.source.revision, command,
			A: { start: start.A.baseline, inputs: model.inputs.A }, B: { start: start.B.baseline, inputs: model.inputs.B },
		};
		const output: Record<string, string> = {};
		const after = { A: before, B: before };
		const original = new Map<string, AttemptCheck>();
		let problem = '';
		const test = async (run: AttemptRun, active: AbortSignal, revision: string, initial: boolean): Promise<AttemptCheck> => {
			const side = run.side;
			progress(initial ? '正在检查方案 ' + side + ' 的起始代码…' : '正在复验方案 ' + side + '…');
			checkActive();
			const neighbors = [...grant.routes, root(side === 'A' ? 'B' : 'A')];
			const result = await runTurnCheck(root(side).fsPath, neighbors, files, log, active);
			active.throwIfAborted();
			await inspect(active);
			if (result.status === 'notRun') { return result; }
			Object.assign(cases, result.names);
			const key = (initial ? 'original-' : 'verify-') + side;
			output[key] = result.output;
			const { environment, passed, failed, exitCode } = result;
			return {
				status: 'completed', runId: key, repository: run.start.repository, revision, command, definitions,
				environment, passed, failed, exitCode, complete: true,
			};
		};
		// The authorization and model dispatch are separated by an await.
		const skipped = new Map<string, 'cancelled' | 'incomplete'>();
		const propose = async (run: AttemptRun, active: AbortSignal) => {
			checkActive();
			if (!pair) { return model.propose(run, active); }
			const stop = new AbortController();
			progress('正在请求方案 ' + run.side + '…', () => stop.abort());
			try {
				return await model.propose(run, AbortSignal.any([active, stop.signal]));
			} catch {
				// A whole-run stop or expired grant must never dispatch the next side.
				active.throwIfAborted();
				checkActive();
				skipped.set(run.runId, stop.signal.aborted ? 'cancelled' : 'incomplete');
				return before;
			} finally { progress('正在核对模型结果…'); }
		};
		session = new StudioAttemptComparison(agent, plan, { ...model, propose }, {
			dispose: () => { void close().finally(() => lifetime.dispose()); },
			authorize: async (run, active) => {
				const { side } = run;
				checkActive();
				if (!await approve({ side, kind: 'send', ...model.preview(side) }, active)) { return false; }
				checkActive();
				await inspect(active);
				const initial = await test(run, active, run.start.fingerprint, true);
				if (initial.status !== 'completed' || !initial.failed.length) {
					problem = initial.status === 'notRun' && initial.reason === 'sandbox'
						? '只读沙箱不可用，未发送本次选区。'
						: '没有可核对的失败用例。请检查本机 Node.js、沙箱和测试报告。';
					return false;
				}
				original.set(run.runId, initial);
				checkActive();
				progress('正在请求方案 ' + side + '…');
				problem = '方案 ' + side + ' 未收到可核对的代码，请检查模型连接。';
				return true;
			},
			checkReplacement: async (run, text, active) => {
				const { side, runId } = run;
				const initial = original.get(runId);
				const interrupted = skipped.get(runId);
				if (pair && interrupted && initial) {
					checkActive();
					const result = await invoke({ type: 'skip', side }, active);
					if (!result.ok) { throw new TurnError(changed); }
					const revision = result.versions[side].revision;
					return { runId, evidence: {
						status: interrupted, source: plan.source, start: run.start, inputs: run.inputs, target: 'current',
						files: [], patchRevision: revision, currentRevision: revision, original: initial,
						verification: { status: 'notRun', reason: interrupted === 'cancelled' ? 'cancelled' : 'other' },
					} };
				}
				problem = '方案 ' + side + ' 的替换内容无效，请重新尝试。';
				if (!initial || text.includes('\0') || new TextEncoder().encode(text).byteLength > 65536 || /^\s*```/m.test(text)) {
					throw new TurnError(problem);
				}
				checkActive();
				if (!await approve({ side, kind: 'check', text }, active)) { throw new TurnError('未授权复验。'); }
				checkActive();
				progress('正在保存方案 ' + side + ' 的临时副本…');
				problem = changed;
				checkActive();
				const patch = await invoke({ type: 'patch', side, text, revision: start[side].revision }, active);
				if (!patch.ok) { throw new TurnError(problem); }
				checkActive();
				const patchRevision = patch.versions[side].revision;
				const verification = await test(run, active, patchRevision, false);
				after[side] = text;
				problem = '';
				return { runId, evidence: {
					status: 'completed', source: plan.source, start: run.start, inputs: run.inputs,
					target: 'current', files: text === before ? [] : [{
						path, before: model.original, after: await attemptDigest(['100644', text]), testDefinition: false,
					}], patchRevision, currentRevision: patchRevision, original: initial, verification,
				} };
			},
			inspect: async runs => {
				const result = await inspect();
				const now = result.versions;
				const target = await adoption.status();
				if (result.sourceEdited && target === 'current') { throw new TurnError(changed); }
				const location = (side: AttemptSide) => ({
					runId: runs[side].runId, baseline: now[side].baseline, permissions, currentRevision: now[side].revision,
				});
				return { target, ...(target !== 'current' && { onlyTargetEdited: true as const }),
					targetRevision: now.source.revision, source: now.source.baseline, A: location('A'), B: location('B') };
			},
			apply: proposal => adoption.apply(proposal, after[proposal.side], false),
			reviewAndApply: proposal => adoption.apply(proposal, after[proposal.side], true),
			undo: proposal => adoption.undo(proposal),
		});
		const cancel = () => session?.invalidate();
		signal.addEventListener('abort', cancel);
		release();
		preparing = false;
		try {
			for (const side of sides) {
				checkActive();
				const status = await session.run(side);
				checkActive();
				if (status !== 'completed' && !(pair && (status === 'cancelled' || status === 'incomplete'))) {
					throw new TurnError(status === 'busy' ? occupied : problem || changed);
				}
			}
			checkActive();
			const result = await session.document({
				title: pair ? '模型方案对比' : '选区方案对比',
				caption: pair ? '相同选区 · 两个模型' : '原选区 A · 当前选区 B · ' + models.currentModelId,
				description: '两次请求各用一份独立工作树。采纳只更新原项目中的目标文件，有改动的工作树会保留。',
				question: source.question, command: turnCheckCommand, cases, output,
				snapshots: [{ path, before, after }],
			});
			checkActive();
			transferred = true;
			return { ...result, measurements: model.measurements(),
				revealSide: async side => {
					if (!allowed()) { throw new TurnError(changed); }
					await commands.executeCommand('revealFileInOS', root(side));
				},
				hasDraft: () => edits.isDirty(uri, [uri]),
			};
		} finally { signal.removeEventListener('abort', cancel); }
	} catch (error) {
		throw error instanceof TurnError ? error : new TurnError(preparing ? unavailable : changed);
	} finally {
		if (preparing) { release(); }
		if (!transferred) {
			await close();
			session?.dispose();
			lifetime.dispose();
		}
	}
}

/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { extUriBiasedIgnorePathCase } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { IAIAgentService } from '../../../../platform/ai/browser/aiAgentService.js';
import { IAIModelService } from '../../../../platform/ai/browser/aiModelService.js';
import { attemptDigest, prepareAttemptModel } from '../../../../platform/ai/browser/attemptModel.js';
import { pagingRunCommand, runPagingCheck } from '../../../../platform/ai/browser/pagingCheck.js';
import type { AttemptCheck, AttemptSide } from '../../../../platform/ai/common/attemptComparison.js';
import type { AttemptPlan, AttemptRun } from '../../../../platform/ai/common/attemptSession.js';
import { getAIStudioIpcRenderer, type AIStudioIpcRenderer } from '../../../../platform/ai/common/desktopIpc.js';
import { pagingComparison as example } from '../../../../platform/ai/common/pagingComparison.js';
import { capturePagingRunPermissions } from '../../../../platform/ai/common/pagingRunPermissions.js';
import type { PagingOperation, PagingResponse, PagingVersions } from '../../../../platform/ai/common/pagingWorkspace.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import type { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IWorkingCopyService } from '../../../services/workingCopy/common/workingCopyService.js';
import { StudioAttemptComparison } from './studioAttemptComparison.js';
import type { ComparisonDocument } from './studioComparisonView.js';
import type { ApprovePagingStep } from './studioPagingRunDialog.js';

const changed = '目录、文件或权限已变化，请重新创建案例。';
const unavailable = '无法创建临时案例。请检查本机 Git、临时目录和原生文件助手。';
const occupied = '有其他任务正在进行，请在任务结束后重试。';
const sides = ['A', 'B'] as const;

class PagingError extends Error { }

async function request(ipc: AIStudioIpcRenderer, id: string, operation: PagingOperation, signal?: AbortSignal): Promise<PagingResponse> {
	signal?.throwIfAborted();
	const requestId = generateUuid();
	const cancel = () => { void ipc.invoke('vscode:ai-studio:cancelExec', requestId).catch(() => {}); };
	signal?.addEventListener('abort', cancel, { once: true });
	try {
		return await ipc.invoke<PagingResponse>('vscode:ai-studio:paging', requestId, id, operation);
	} finally {
		signal?.removeEventListener('abort', cancel);
	}
}

/** Only reachable from the explicit rerun action on the built-in fixture.
 * There is no path from imported JSON, a chat command or a model tool here. */
export async function startPagingRun(accessor: ServicesAccessor, id: string, signal: AbortSignal,
	approve: ApprovePagingStep, progress: (status: string) => void,
	onRetained: (reveal: () => Promise<void>) => void): Promise<ComparisonDocument> {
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
	if (!ipc) { throw new PagingError(unavailable); }
	const lifetime = new DisposableStore();
	let session: StudioAttemptComparison | undefined;
	const grant = capturePagingRunPermissions(configuration, trust, workspace, lifetime, () => session?.expire());
	if (!grant) {
		lifetime.dispose();
		throw new PagingError('需要受信任的本地窗口，并允许读写案例文件和运行检查。');
	}
	const release = agent.tryAcquireTaskSlot();
	if (!release) { lifetime.dispose(); throw new PagingError(occupied); }

	let transferred = false;
	let preparing = true;
	let retained: URI | undefined;
	try {
		const permissions = await attemptDigest({ file: example.file, command: pagingRunCommand, policy: 'readOnly', tools: [], isolated: true, rules: grant.rules });
		const command = await attemptDigest(pagingRunCommand);
		const definitions = await attemptDigest(['100644', example.testChange.before]);
		const model = await prepareAttemptModel(models, {
			question: example.question, path: example.file, before: example.before, permissions,
			A: example.evidence.A.inputs.selections[0], B: example.evidence.B.inputs.selections[0],
		});
		if (!grant.current() || !model.current()) { throw new PagingError(changed); }
		const created = await request(ipc, id, { type: 'create' }, AbortSignal.any([signal, grant.signal]));
		if (!created.ok) { throw new PagingError(unavailable); }
		lifetime.add(toDisposable(() => { void request(ipc, id, { type: 'release' }).catch(() => {}); }));
		const directory = URI.file(created.directory);
		const root = (side: AttemptSide | 'source') => URI.joinPath(directory, side);
		const inside = (resource: URI) => extUriBiasedIgnorePathCase.isEqualOrParent(resource, directory);
		lifetime.add(workingCopies.onDidChangeDirty(copy => { if (inside(copy.resource)) { grant.revoke(); } }));
		const allowed = () => {
			if (workingCopies.dirtyWorkingCopies.some(copy => inside(copy.resource))) { grant.revoke(); }
			return grant.current();
		};
		const checkActive = () => {
			signal.throwIfAborted();
			if (!allowed() || !model.current()) { throw new PagingError(changed); }
		};
		const inspect = async (active?: AbortSignal): Promise<PagingVersions> => {
			if (!allowed()) { throw new PagingError(changed); }
			const result = await request(ipc, id, { type: 'inspect' }, active ?? grant.signal);
			if (!result.ok || !allowed()) { throw new PagingError(changed); }
			return result.versions;
		};
		const start = created.versions;
		const plan: AttemptPlan = {
			source: start.source.baseline, targetRevision: start.source.revision, command,
			A: { start: start.A.baseline, inputs: model.inputs.A }, B: { start: start.B.baseline, inputs: model.inputs.B },
		};
		const output: Record<string, string> = {};
		const after = { A: example.before as string, B: example.before as string };
		const original = new Map<string, AttemptCheck>();
		let problem = '';
		const test = async (run: AttemptRun, active: AbortSignal, revision: string, initial: boolean): Promise<AttemptCheck> => {
			const side = run.side;
			progress(initial ? '正在检查方案 ' + side + ' 的起始代码…' : '正在复验方案 ' + side + '…');
			checkActive();
			const neighbors = [...grant.routes, root('source'), root(side === 'A' ? 'B' : 'A')];
			const result = await runPagingCheck(root(side).fsPath, neighbors, files, log, active);
			active.throwIfAborted();
			await inspect(active);
			if (result.status === 'notRun') { return result; }
			const key = (initial ? 'original-' : 'verify-') + side;
			output[key] = result.output;
			const { environment, passed, failed, exitCode } = result;
			return {
				status: 'completed', runId: key, repository: run.start.repository, revision, command, definitions,
				environment, passed, failed, exitCode, complete: true,
			};
		};
		// The authorization and model dispatch are separated by an await.
		const propose = (run: AttemptRun, active: AbortSignal) => {
			checkActive();
			return model.propose(run, active);
		};
		session = new StudioAttemptComparison(agent, plan, { ...model, propose }, {
			dispose: () => lifetime.dispose(),
			authorize: async (run, active) => {
				const { side } = run;
				checkActive();
				if (!await approve({ side, kind: 'send', ...model.preview(side) }, active)) { return false; }
				checkActive();
				await inspect(active);
				const initial = await test(run, active, run.start.fingerprint, true);
				if (initial.status !== 'completed' || initial.failed.join(',') !== 'case-1,case-2') {
					problem = initial.status === 'notRun' && initial.reason === 'sandbox'
						? '只读沙箱不可用，未发送本次选区。'
						: '未能复现起始代码的两项失败。请检查本机 Node.js 和沙箱环境。';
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
				problem = '方案 ' + side + ' 的替换内容无效，请重新尝试。';
				if (!initial || text.includes('\0') || new TextEncoder().encode(text).byteLength > 65536 || /^\s*```/m.test(text)) {
					throw new PagingError(problem);
				}
				checkActive();
				if (!await approve({ side, kind: 'check', text }, active)) { throw new PagingError('未授权复验。'); }
				checkActive();
				progress('正在保存方案 ' + side + ' 的临时副本…');
				problem = changed;
				checkActive();
				const patch = await request(ipc, id, { type: 'patch', side, text }, active);
				if (!patch.ok) { throw new PagingError(problem); }
				if (text !== example.before) { retained = root(side); }
				checkActive();
				const patchRevision = patch.versions[side].revision;
				const verification = await test(run, active, patchRevision, false);
				after[side] = text;
				problem = '';
				return { runId, evidence: {
					status: 'completed', source: plan.source, start: run.start, inputs: run.inputs,
					target: 'current', files: text === example.before ? [] : [{
						path: example.file, before: model.original, after: await attemptDigest(['100644', text]), testDefinition: false,
					}], patchRevision, currentRevision: patchRevision, original: initial, verification,
				} };
			},
			inspect: async runs => {
				const now = await inspect();
				const location = (side: AttemptSide) => ({
					runId: runs[side].runId, baseline: now[side].baseline, permissions, currentRevision: now[side].revision,
				});
				return { target: 'current', targetRevision: now.source.revision, source: now.source.baseline, A: location('A'), B: location('B') };
			},
			apply: async proposal => {
				if (!allowed()) { return 'conflict'; }
				const result = await request(ipc, id, { type: 'adopt', side: proposal.side, revision: proposal.patchRevision, proposal: proposal.id }, grant.signal);
				return result.ok ? 'applied' : result.reason === 'incomplete' ? 'incomplete' : 'conflict';
			},
			undo: async proposal => {
				if (!allowed()) { return 'conflict'; }
				const result = await request(ipc, id, { type: 'undo', proposal: proposal.id }, grant.signal);
				return result.ok ? 'undone' : result.reason === 'incomplete' ? 'incomplete' : 'conflict';
			},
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
				if (status !== 'completed') { throw new PagingError(status === 'busy' ? occupied : problem || changed); }
			}
			checkActive();
			const result = await session.document({
				title: '修复分页边界', caption: '临时案例 · ' + models.currentModelId,
				description: '检查使用本机只读沙箱。采纳和撤销只影响临时目录里的 source 副本，A 和 B 会保留。',
				question: example.question, command: pagingRunCommand, cases: example.cases, output,
				snapshots: [{ path: example.file, before: example.before, after }],
			});
			checkActive();
			transferred = true;
			return { ...result, reveal: async () => { await commands.executeCommand('revealFileInOS', root('source')); } };
		} finally { signal.removeEventListener('abort', cancel); }
	} catch (error) {
		throw error instanceof PagingError ? error : new PagingError(preparing ? unavailable : changed);
	} finally {
		if (preparing) { release(); }
		if (!transferred) {
			session?.dispose();
			lifetime.dispose();
			if (retained) {
				const folder = retained;
				onRetained(() => commands.executeCommand<void>('revealFileInOS', folder));
			}
		}
	}
}

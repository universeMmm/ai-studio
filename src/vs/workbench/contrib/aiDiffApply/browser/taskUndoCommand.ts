/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { URI } from '../../../../base/common/uri.js';
import { IAIAgentService } from '../../../../platform/ai/browser/aiAgentService.js';
import { workspaceChangePath } from '../../../../platform/ai/common/changeRootLabel.js';
import type { TaskEditMetadata } from '../../../../platform/ai/common/taskEditHistory.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import type { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IDiffApplyController } from './diffApplyController.js';
import { IDiffStore } from './diffStore.js';

export async function undoTaskCommand(a: ServicesAccessor, session: string, message: string): Promise<void> {
	const store = a.get(IDiffStore);
	const controller = a.get(IDiffApplyController);
	const agent = a.get(IAIAgentService);
	const dialogs = a.get(IDialogService);
	const workspace = a.get(IWorkspaceContextService);
	const task = store.taskHistory.describe(session, message);
	if (agent.isBusy || !task?.files.length) { throw new Error('请在任务结束后使用当前窗口保留的任务记录。'); }
	const revision = agent.taskRevision;
	const workspaceId = workspace.getWorkspace().id;
	const currentLabel = ({ filePath, external }: TaskEditMetadata) =>
		external ? filePath : workspaceChangePath(URI.file(filePath), workspace) ?? filePath;
	const labels = new Map(task.files.map(file => [file.filePath, currentLabel(file)]));
	const label = (path: string) => labels.get(path) ?? path;
	const editorOnly = task.files.every(file => file.editorPending);
	const paths = task.files.map(file => (editorOnly ? '' : file.editorPending ? '仅恢复编辑器　' : file.existedBefore ? '恢复　' : '移除　') + label(file.filePath) + (file.dirtyBefore ? '（包含原草稿）' : ''));
	const warnings: string[] = [];
	if (!editorOnly) { warnings.push('将覆盖这些文件在任务之后的已保存和未保存编辑。任务新建的文件会被移除。'); }
	if (task.files.some(file => file.editorPending)) {
		warnings.push((editorOnly ? '这会' : '标为“仅恢复编辑器”的文件会') + '覆盖后续未保存的编辑，不会再次写入磁盘。磁盘已变化的文件会跳过。');
	}
	const choice = await dialogs.prompt({
		custom: { disableCommandD: true }, type: 'warning',
		message: editorOnly ? '继续恢复 ' + paths.length + ' 个文件的编辑器状态？' : '撤销本次任务对 ' + paths.length + ' 个文件的改动？',
		detail: [...warnings, ...paths, ...task.unverified].join('\n'),
		buttons: [{ label: '取消', run: () => false }, { label: editorOnly ? '覆盖并恢复编辑器' : '覆盖并撤销', run: () => true }],
	});
	if (choice.result !== true) { return; }
	if (workspace.getWorkspace().id !== workspaceId || task.files.some(file => currentLabel(file) !== label(file.filePath))) {
		throw new Error('工作区或文件路径已变化，未执行撤销。请重新核对。');
	}
	// The dialog doesn't reserve the workspace. A completed task can also have
	// changed the files since the warning was shown, even in a different chat.
	const release = revision === agent.taskRevision && agent.tryAcquireTaskSlot();
	if (!release) { throw new Error('期间已有其他任务启动，未执行撤销。请重新核对。'); }
	let result;
	try {
		result = await controller.undoTask(session, message, task, label);
	} finally {
		release();
	}
	const details = [...result.restored.map(path => '已恢复　' + label(path)), ...result.failed.map(item => '请核对　' + item), ...result.unverified];
	if (store.taskHistory.describe(session, message)?.files.some(file => file.editorPending)) {
		details.push('\n核对未保存的内容后，可在“变更”中继续撤销。');
	}
	const incomplete = result.failed.length || result.unverified.length;
	await dialogs.prompt({
		custom: true, type: incomplete ? 'warning' : 'info',
		message: incomplete ? '部分结果仍需核对' : '本次任务已撤销',
		detail: details.join('\n'), buttons: [{ label: '好', run: () => undefined }],
	});
}

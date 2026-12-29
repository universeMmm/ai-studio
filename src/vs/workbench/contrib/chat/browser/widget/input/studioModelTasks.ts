/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { escapeIcons } from '../../../../../../base/common/iconLabels.js';
import { localize } from '../../../../../../nls.js';
import type { ServicesAccessor } from '../../../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../../../platform/quickinput/common/quickInput.js';
import { workspaceTeamModels } from '../../../common/workspaceTeamModels.js';
import { IChatWidgetService } from '../../chat.js';

/** Capture the composer that opened the menu. The toolbar can be replaced or
 * focus can move to a second chat while either picker is visible. */
export function prepareStudioModelTasks(accessor: ServicesAccessor, owner: HTMLElement): (layout?: 'separate' | 'together') => Promise<void> {
	const widgets = accessor.get(IChatWidgetService);
	const workspace = workspaceTeamModels(accessor);
	const scope = workspace.key();
	const quickInput = accessor.get(IQuickInputService);
	const notifications = accessor.get(INotificationService);
	const widget = widgets.getAllWidgets().find(w => w.domNode.contains(owner) && w.viewModel && owner.contains(w.inputEditor.getDomNode()));
	const view = widget?.viewModel;
	const session = view?.sessionResource.toString();
	const primary = widget?.input.currentLanguageModel;
	const editor = widget?.inputEditor;
	const model = editor?.getModel();
	const version = model?.getVersionId();
	const current = () => owner.isConnected && scope === workspace.key() && widget && widgets.getAllWidgets().includes(widget)
		&& widget.viewModel === view && widget.viewModel?.sessionResource.toString() === session
		&& widget.input.currentLanguageModel === primary && widget.inputEditor === editor && owner.contains(editor?.getDomNode() ?? null)
		&& editor?.getModel() === model && model?.getVersionId() === version;
	const catalog = workspace.catalog;
	return async (layout = 'separate') => {
		if (!widget || !view || !editor || !model || !current()) { return; }
		const together = layout === 'together';
		const text = widget.getInput();
		if (text.includes('[@') || !together && /[\r\n\u2028\u2029]/u.test(text)) {
			notifications.info(together
				? localize('studio.coordinate.existing', '草稿中已有模型标签。请先移除原有分工，再选择参与模型。')
				: localize('studio.assign.existing', '请先将草稿整理成一行任务，或直接在每行开头填写“[@模型配置名] ”。'));
			return;
		}
		const { models, selected } = catalog();
		const items = models.filter(({ name }) => name === name.trim() && !/[\[\]\u2028\u2029]/u.test(name))
			.map(({ id, name, modelId, origin }) => ({ id, name, label: escapeIcons(name), description: escapeIcons(modelId), detail: origin }));
		if (!items.length) {
			notifications.info(selected ? localize('studio.assign.emptyWorkspace', '请在“设置 → 项目 → 工作区模型”中选择可参与分工的模型。')
				: localize('studio.assign.empty', '请在“管理模型”中添加可用的模型。配置名不能含方括号、换行或首尾空格。'));
			return;
		}
		if (together && items.length < 2) {
			notifications.info(localize('studio.coordinate.minimum', '共同任务需要至少 2 个参与模型，请检查可用的工作区模型。'));
			return;
		}
		const prompt = together
			? localize('studio.coordinate.prompt', '回车生成草稿。发送后，所选模型可收到任务、项目上下文和交接结果。')
			: localize('studio.assign.prompt', '每行填写一项任务。发送后，所选模型可收到任务、项目上下文和交接结果。');
		const picked = await quickInput.pick(items, {
			canPickMany: true, matchOnDescription: true, matchOnDetail: true,
			title: together ? localize('studio.coordinate.title', '一起完成任务') : localize('studio.assign.title', '分配模型任务'),
			placeHolder: together
				? localize('studio.coordinate.placeholder', '选 2 至 8 个')
				: localize('studio.assign.placeholder', '最多选 8 个'),
			prompt: items.length < models.length ? prompt + localize('studio.assign.omitted', '已隐藏配置名含方括号、换行或首尾空格的模型。') : prompt,
		});
		if (!picked?.length || !current() || widget.getInput() !== text) { return; }
		if (together && (picked.length < 2 || picked.length > 8 || new Set(picked.map(item => item.id)).size !== picked.length)) {
			notifications.info(localize('studio.coordinate.limit', '请为共同任务选择 2 至 8 个不同的模型。'));
			return;
		}
		if (picked.length > 8) {
			notifications.info(localize('studio.assign.limit', '一次最多可分配 8 项任务，请减少所选模型。'));
			return;
		}
		const available = catalog().models;
		if (picked.some(item => !available.some(choice => choice.id === item.id))) {
			notifications.info(localize('studio.assign.changed', '模型配置已更改，请重新选择。'));
			return;
		}

		// Keep the original text and its tracked references intact. One undo
		// removes both the first prefix and any empty assignments after it.
		const tags = picked.map(item => '[@' + item.name + '] ');
		const lines = together ? [tags.join('') + (/^\s*(?:一起|协作)/u.test(text) ? '' : '一起')] : tags;
		const range = model.getFullModelRange();
		const hasTask = !!text.trim();
		const edits = hasTask ? [{ range: range.collapseToStart(), text: lines[0], forceMoveMarkers: true }] : [{ range, text: lines.join('\n') }];
		if (hasTask && lines.length > 1) {
			edits.push({ range: range.collapseToEnd(), text: '\n' + lines.slice(1).join('\n'), forceMoveMarkers: false });
		}
		editor.pushUndoStop();
		if (editor.executeEdits('studio.assignModelTasks', edits)) {
			editor.pushUndoStop();
			const lineNumber = together ? model.getLineCount() : hasTask && lines.length > 1 ? 2 : 1;
			editor.setPosition({ lineNumber, column: model.getLineMaxColumn(lineNumber) });
			widget.focusInput();
		}
	};
}

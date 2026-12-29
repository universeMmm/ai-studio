/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../base/common/codicons.js';
import { escapeIcons } from '../../../../base/common/iconLabels.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { relativePath } from '../../../../base/common/resources.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { Range } from '../../../../editor/common/core/range.js';
import { EditorContextKeys } from '../../../../editor/common/editorContextKeys.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ContextKeyExpr } from '../../../../platform/contextkey/common/contextkey.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService, type IQuickPickItem, type QuickPickInput } from '../../../../platform/quickinput/common/quickInput.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { StudioCallGraph, type StudioCallGraphResult, type StudioCallLocation } from './studioCallGraph.js';

interface CallerItem extends IQuickPickItem {
	readonly location: StudioCallLocation;
}

function callers(result: StudioCallGraphResult): QuickPickInput<CallerItem>[] {
	const items: QuickPickInput<CallerItem>[] = [];
	const group = (label: string, sites: readonly StudioCallLocation[]) => {
		if (!sites.length) { return; }
		items.push({ type: 'separator', label });
		for (const location of sites) {
			const { range, root, uri, name, reason } = location;
			const file = relativePath(root, uri);
			if (!file) { continue; }
			items.push({
				location, label: escapeIcons(name),
				description: escapeIcons(`${file}:${range.startLineNumber}:${range.startColumn}`),
				detail: !reason ? undefined : reason === 'dynamic' ? localize('studio.callers.dynamic', "动态调用，运行时才能确定目标")
					: reason === 'ambiguous' ? localize('studio.callers.ambiguous', "存在多个可能的目标")
						: localize('studio.callers.unverified', "语言服务无法确认目标"),
			});
		}
	};
	group(localize('studio.callers.verified', "静态调用 ({0})", result.calls.length), result.calls);
	group(localize('studio.callers.unresolved', "未解析 ({0})", result.unresolved.length), result.unresolved);
	return items;
}

function message(result: StudioCallGraphResult): string | undefined {
	switch (result.status) {
		case 'unsupported': return localize('studio.callers.scope', "请在受信任的本地项目中打开已保存的 TypeScript 或 JavaScript 源文件。");
		case 'unavailable': return localize('studio.callers.missing', "语言服务尚未就绪。请检查 TypeScript 和 JavaScript 语言功能是否已启用。");
		case 'no-symbol': return localize('studio.callers.position', "请将光标移到函数声明的名称上再查询。");
		case 'failed': return localize('studio.callers.failed', "语言服务查询失败或超时，请重试。");
		case 'stale': return localize('studio.callers.stale', "项目已变化，请重新查询。");
		default:
			if (result.truncated) { return localize('studio.callers.limited', "已达到查询上限，结果可能不完整。"); }
			return result.status === 'empty' ? localize('studio.callers.empty', "在当前项目中没有找到调用方。") : undefined;
	}
}

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: 'aiStudio.showCallers', title: localize2('studio.callers.show', "谁调用了这个函数？"), f1: true,
			menu: {
				id: MenuId.EditorContext, group: 'navigation', order: 4.5,
				when: ContextKeyExpr.regex(EditorContextKeys.languageId.key, /^(?:typescript|javascript)(?:react)?$/),
			},
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const editor = accessor.get(ICodeEditorService).getActiveCodeEditor();
		const model = editor?.getModel();
		const position = editor?.getPosition();
		const notices = accessor.get(INotificationService);
		if (!model || !position) {
			notices.info(localize('studio.callers.open', "请打开 TypeScript 或 JavaScript 文件，将光标放在函数声明名称上。"));
			return;
		}
		const editors = accessor.get(IEditorService);
		const lifetime = new DisposableStore();
		const graph = lifetime.add(accessor.get(IInstantiationService).createInstance(StudioCallGraph));
		const picker = lifetime.add(accessor.get(IQuickInputService).createQuickPick<CallerItem>({ useSeparators: true }));
		const refresh = { iconClass: ThemeIcon.asClassName(Codicon.refresh), tooltip: localize('studio.callers.refresh', "重新查询") };
		const title = localize('studio.callers.title', "查找调用方");
		picker.title = title;
		picker.buttons = [refresh];
		picker.matchOnDescription = true;
		picker.sortByLabel = false;
		let generation = 0;
		let result: StudioCallGraphResult | undefined;
		const invalidate = () => {
			generation++;
			result = undefined;
			picker.items = [];
			picker.busy = false;
			picker.title = localize('studio.callers.expired', "{0} · 已失效", title);
			picker.validationMessage = localize('studio.callers.retry', "项目已变化。请刷新查询，或关闭后重新选择声明。");
		};
		const query = async () => {
			if (model.isDisposed() || editor?.getModel() !== model) { invalidate(); return; }
			const request = ++generation;
			picker.busy = true;
			picker.items = [];
			picker.title = title;
			picker.validationMessage = undefined;
			picker.placeholder = localize('studio.callers.looking', "正在查询语言服务…");
			const next = await graph.query(model, position);
			if (lifetime.isDisposed || generation !== request) { return; }
			picker.busy = false;
			result = next;
			if (next.target) { picker.title = localize('studio.callers.target', "调用方 · {0}", next.target.name); }
			picker.placeholder = localize('studio.callers.filter', "筛选函数或文件名");
			picker.validationMessage = message(next);
			picker.items = callers(next);
		};
		lifetime.add(graph.onDidInvalidate(invalidate));
		lifetime.add(model.onWillDispose(invalidate));
		lifetime.add(picker.onDidHide(() => lifetime.dispose()));
		lifetime.add(picker.onDidTriggerButton(button => { if (button === refresh && !picker.busy) { void query(); } }));
		lifetime.add(picker.onDidAccept(async () => {
			const item = picker.selectedItems[0] ?? picker.activeItems[0];
			if (picker.busy || !item || !result?.target) { return; }
			const request = generation;
			const target = result.target.id;
			const site = item.location;
			picker.busy = true;
			// Invalidation notifications can lag a rename. Verify the selected
			// call site and declaration again before handing it to the editor.
			const fresh = await graph.query(model, position);
			if (lifetime.isDisposed || generation !== request) { return; }
			const stillPresent = fresh.target?.id === target && [...fresh.calls, ...fresh.unresolved].some(candidate =>
				candidate.id === site.id && candidate.reason === site.reason && candidate.name === site.name && Range.equalsRange(candidate.range, site.range));
			if (!stillPresent) { invalidate(); return; }
			picker.hide();
			try {
				await editors.openEditor({ resource: site.uri, options: { selection: site.range, revealIfOpened: true } });
			} catch { notices.warn(localize('studio.callers.jump', "无法打开调用位置，请重新查询。")); }
		}));
		picker.show();
		await query();
	}
});

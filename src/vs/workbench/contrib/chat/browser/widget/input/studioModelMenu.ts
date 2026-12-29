/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import '../media/studioModelMenu.css';
import { getDomNodeZoomLevel, getWindow } from '../../../../../../base/browser/dom.js';
import { AnchorPosition } from '../../../../../../base/browser/ui/contextview/contextview.js';
import { toAction } from '../../../../../../base/common/actions.js';
import { Codicon } from '../../../../../../base/common/codicons.js';
import { onUnexpectedError } from '../../../../../../base/common/errors.js';
import { ThemeIcon } from '../../../../../../base/common/themables.js';
import { localize } from '../../../../../../nls.js';
import { ActionListItemKind, type IActionListItem } from '../../../../../../platform/actionWidget/browser/actionList.js';
import { IActionWidgetService } from '../../../../../../platform/actionWidget/browser/actionWidget.js';
import type { IActionWidgetDropdownAction } from '../../../../../../platform/actionWidget/browser/actionWidgetDropdown.js';
import { ICommandService } from '../../../../../../platform/commands/common/commands.js';
import type { ServicesAccessor } from '../../../../../../platform/instantiation/common/instantiation.js';
import type { ILanguageModelChatMetadataAndIdentifier } from '../../../common/languageModels.js';
import { prepareStudioModelTasks } from './studioModelTasks.js';

const MODEL_CONFIGURATION_OPEN_COMMAND_ID = 'chat.modelConfiguration.open';

export function createManageModelsAction(commandService: ICommandService): IActionWidgetDropdownAction {
	return {
		id: 'manageModels',
		enabled: true,
		checked: false,
		class: ThemeIcon.asClassName(Codicon.gear),
		tooltip: localize('chat.manageModels.tooltip', "Manage Language Models"),
		label: localize('chat.manageModels', "Manage Models..."),
		run: () => { commandService.executeCommand(MODEL_CONFIGURATION_OPEN_COMMAND_ID); }
	};
}

export function getModelPickerAccessibilityProvider() {
	return {
		getAriaLabel(element: IActionListItem<IActionWidgetDropdownAction>) {
			if (element.kind !== ActionListItemKind.Action) {
				return null;
			}
			const description = element.ariaDescription ?? (typeof element.description === 'string' ? element.description : element.description?.value);
			return [element.label, element.badge, description].filter((part): part is string => !!part).join(', ');
		},
		isChecked(element: IActionListItem<IActionWidgetDropdownAction>) {
			if (element.isSectionToggle) {
				return undefined;
			}
			return element.kind === ActionListItemKind.Action ? !!element?.item?.checked : undefined;
		},
		getRole: (element: IActionListItem<IActionWidgetDropdownAction>) => {
			if (element.isSectionToggle) {
				return 'menuitem';
			}
			switch (element.kind) {
				case ActionListItemKind.Action: return 'menuitemradio';
				case ActionListItemKind.Separator: return 'separator';
				default: return 'separator';
			}
		},
		getWidgetRole: () => 'menu',
	} as const;
}

/** The toolbar may replace the anchor while the menu is open. Keep its
 * composer for draft edits and focus the replacement button on dismissal. */
export function showStudioModelMenu(
	accessor: ServicesAccessor,
	anchor: HTMLElement,
	owner: HTMLElement | undefined,
	models: readonly ILanguageModelChatMetadataAndIdentifier[],
	selectedId: string | undefined,
	onSelect: (model: ILanguageModelChatMetadataAndIdentifier) => void,
): void {
	const commands = accessor.get(ICommandService);
	// eslint-disable-next-line no-restricted-syntax -- Integrate with an existing widget whose DOM nodes are not exposed as handles.
	const currentAnchor = () => anchor.isConnected ? anchor : owner?.querySelector<HTMLElement>('.studio-model-picker .model-picker-name') ?? anchor;
	if (!models.length) {
		void commands.executeCommand(MODEL_CONFIGURATION_OPEN_COMMAND_ID);
		return;
	}
	const actions = accessor.get(IActionWidgetService);
	const assign = prepareStudioModelTasks(accessor, owner ?? anchor);
	const taskActions = [
		toAction({
			id: 'studio.assignModelTasks',
			label: localize('studio.models.assign', "分配模型任务…"),
			run: () => assign().catch(onUnexpectedError),
		}),
		toAction({
			id: 'studio.coordinateModelTasks',
			label: localize('studio.models.coordinate', "一起完成任务…"),
			run: () => assign('together').catch(onUnexpectedError),
		}),
	];
	const items: IActionListItem<IActionWidgetDropdownAction>[] = [
		{ kind: ActionListItemKind.Header, label: localize('studio.models.chat', "当前对话模型") },
		...models.map(model => {
			const checked = model.identifier === selectedId;
			const extension = model.metadata.studioExtension;
			const label = !extension ? model.metadata.name : model.metadata.name + (extension.available
				? model.metadata.capabilities?.toolCalling ? ' · 支持工具' : ' · 仅聊天' : ' · 扩展模型不可用');
			const action: IActionWidgetDropdownAction = toAction({
				id: model.identifier, label, enabled: extension?.available !== false, checked,
				run: () => onSelect(model),
			});
			return {
				kind: ActionListItemKind.Action,
				item: action,
				label: action.label,
				group: { title: '', icon: checked ? Codicon.check : Codicon.blank },
				className: 'studio-model-menu-item',
			};
		}),
		{ kind: ActionListItemKind.Separator },
		{ kind: ActionListItemKind.Header, label: localize('studio.models.collaborate', "多模型协作") },
		...taskActions.map(item => ({
			kind: ActionListItemKind.Action,
			item,
			label: item.label,
			hideIcon: true,
			showAlways: true,
			className: 'studio-model-menu-team',
		})),
		{ kind: ActionListItemKind.Separator },
		{
			kind: ActionListItemKind.Action,
			item: createManageModelsAction(commands),
			label: localize('studio.models.manage', "管理模型…"),
			hideIcon: true,
			showAlways: true,
			className: 'studio-model-menu-manage',
		},
	];
	// Context views use CSS pixels. Leave room for the title bar and the menu's
	// border and padding, even when the composer is zoomed or near a screen edge.
	const target = getWindow(anchor);
	const zoom = getDomNodeZoomLevel(anchor) || 1;
	const rect = anchor.getBoundingClientRect();
	const viewportWidth = target.innerWidth / zoom;
	const gutter = 12;
	const frame = 14; // Two 6px insets and the 1px border in studioModelMenu.css.
	const width = Math.floor(Math.max(100, Math.min(320, viewportWidth - 2 * gutter - frame)));
	const x = Math.floor(Math.max(gutter, Math.min(rect.left / zoom, viewportWidth - width - frame - gutter)));
	const y = Math.floor(rect.top / zoom) - 6;
	const height = Math.ceil(rect.height / zoom) + 12;
	const below = target.innerHeight / zoom - y - height;
	const above = y >= below;
	const showFilter = models.length > 8;
	const available = Math.max(y, below) - gutter - frame;
	// Keep two choices accessible alongside the search box at large zoom.
	const actionItemHeight = showFilter && available < 3 * 36 ? 28 : 36;
	const minimum = (showFilter ? 36 : 0) + 3 * actionItemHeight + frame;
	const accessibility = getModelPickerAccessibilityProvider();
	anchor.setAttribute('aria-expanded', 'true');
	actions.show(
		'StudioModelPicker', false, items,
		{
			onSelect: action => { actions.hide(); void action.run(); },
			onHide: () => {
				const target = currentAnchor();
				target.setAttribute('aria-expanded', 'false');
				if (target.isConnected) { target.focus(); }
			},
		},
		{ x, y, height }, undefined, [],
		{
			...accessibility,
			getRole: item => item.kind === ActionListItemKind.Action && item.className !== 'studio-model-menu-item' ? 'menuitem' : accessibility.getRole(item),
			isChecked: item => item.className === 'studio-model-menu-item' ? accessibility.isChecked(item) : undefined,
		},
		{
			anchorPosition: above ? AnchorPosition.ABOVE : AnchorPosition.BELOW,
			viewportTopInset: Math.min(52, Math.max(gutter, y - minimum)),
			maxHeight: Math.max((showFilter ? 36 : 0) + actionItemHeight, available),
			minWidth: width, maxWidth: width, actionItemHeight, showFilter,
			filterPlaceholder: localize('studio.models.search', "搜索模型"),
			focusFilterOnOpen: showFilter,
			reserveSubmenuSpace: false,
			hideDefaultKeybindingTooltip: true,
		}
	);
}

/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize, localize2 } from '../../../../nls.js';
import { IProjectMemoryService } from '../../../../platform/ai/browser/projectMemoryService.js';
import { projectConfigPath } from '../../../../platform/ai/common/projectConfiguration.js';
import { slashCommandsSchema } from '../../../../platform/ai/common/slashCommands.js';
import { registeredToolNames } from '../../../../platform/ai/common/toolPolicy.js';
import { externalToolPermissionPattern } from '../../../../platform/ai/common/toolPermissions.js';
import { Extensions as JSONExtensions, IJSONContributionRegistry } from '../../../../platform/jsonschemas/common/jsonContributionRegistry.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../browser/editor.js';
import { EditorExtensions, IEditorFactoryRegistry, IEditorSerializer } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IStudioSettingsOptions, STUDIO_SETTINGS_EDITOR_ID, StudioSettingsEditor } from './studioSettingsEditor.js';
import { STUDIO_SETTINGS_INPUT_ID, StudioSettingsEditorInput } from './studioSettingsEditorInput.js';
import { StudioProjectMemoryService } from './studioProjectMemoryService.js';

registerSingleton(IProjectMemoryService, StudioProjectMemoryService, InstantiationType.Delayed);

const schemaId = 'vscode://schemas/ai-studio/project-configuration';
const schemas = Registry.as<IJSONContributionRegistry>(JSONExtensions.JSONContribution);
schemas.registerSchema(schemaId, {
	type: 'object', additionalProperties: false, required: ['version'],
	title: localize('studio.config.title', 'AI Studio 项目配置'),
	properties: {
		version: { type: 'integer', enum: [1], default: 1 },
		preferredModelId: {
			type: 'string', minLength: 1, maxLength: 256,
			description: localize('studio.config.model', '当前连接下已保存的模型 ID。无法匹配时沿用用户选择。'),
		},
		promptTemplate: {
			type: 'string', minLength: 1, maxLength: 16384,
			description: localize('studio.config.template', '随项目请求发送给模型的说明。请勿填写密钥或私人资料。'),
		},
		slashCommands: {
			...slashCommandsSchema,
			description: localize('studio.config.commands', '在受信任的项目中输入 / 查看命令。只有调用时才会展开对应模板。'),
		},
		disabledTools: {
			type: 'array', uniqueItems: true, maxItems: 128,
			description: localize('studio.config.tools', '禁用内置工具、mcp:ID 或 extension:ID。项目不能开启用户已禁用的工具。'),
			items: { type: 'string', maxLength: 512, anyOf: [{ enum: [...registeredToolNames] }, { pattern: externalToolPermissionPattern.source }] },
		},
	},
});
schemas.registerSchemaAssociation(schemaId, '**/' + projectConfigPath);

Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(StudioSettingsEditor, STUDIO_SETTINGS_EDITOR_ID, localize('studio.settings.editor', '设置')),
	[new SyncDescriptor(StudioSettingsEditorInput)],
);

class StudioSettingsSerializer implements IEditorSerializer {
	canSerialize(input: EditorInput): boolean { return input instanceof StudioSettingsEditorInput; }
	serialize(): string { return ''; }
	deserialize(): StudioSettingsEditorInput { return StudioSettingsEditorInput.getOrCreate(); }
}

Registry.as<IEditorFactoryRegistry>(EditorExtensions.EditorFactory).registerEditorSerializer(STUDIO_SETTINGS_INPUT_ID, StudioSettingsSerializer);

registerAction2(class extends Action2 {
	constructor() {
		super({ id: 'aiStudio.settings.open', title: localize2('studio.settings.open', 'AI Studio 设置'), f1: true });
	}
	async run(accessor: ServicesAccessor, section?: string): Promise<void> {
		const options: IStudioSettingsOptions = { pinned: true, section: typeof section === 'string' ? section : undefined };
		await accessor.get(IEditorService).openEditor(StudioSettingsEditorInput.getOrCreate(), options);
	}
});

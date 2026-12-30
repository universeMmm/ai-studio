/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio - Configuration Registration
 *  Exposes ai.* settings in VS Code''s Settings UI.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../nls.js';
import { ConfigurationScope, type IConfigurationNode } from '../../../platform/configuration/common/configurationRegistry.js';
import { slashCommandsSchema } from './slashCommands.js';
import { agentMiddlewareSetting } from './agentMiddleware.js';
import { externalToolPermissionPattern, toolPermissionsSetting } from './toolPermissions.js';
import { registeredToolNames } from './toolPolicy.js';

const toolPermission = {
	type: 'string' as const,
	enum: ['allow', 'confirm', 'deny'],
	enumDescriptions: [
		localize('studio.settings.toolAllow', '自动允许符合现有安全限制的操作。必要的审批仍然生效。'),
		localize('studio.settings.toolConfirm', '每次调用前请求确认。'),
		localize('studio.settings.toolDeny', '禁止调用此工具。'),
	],
};

export const aiConfigurationNode: IConfigurationNode = {
	id: 'ai',
	order: 50,
	title: 'AI',
	type: 'object',
	properties: {
		'ai.modelName': {
			scope: ConfigurationScope.MACHINE,
			type: 'string',
			default: '',
			description: localize("studio.settings.modelName", "状态栏显示的模型名称。留空时显示模型 ID。"),
		},
		'ai.apiType': {
			scope: ConfigurationScope.MACHINE,
			restricted: true,
			type: 'string',
			enum: ['openai', 'anthropic', 'extension'],
			enumItemLabels: ['OpenAI', 'Anthropic', '扩展模型'],
			default: 'openai',
			description: localize("studio.settings.apiType", "选择模型接口类型。OpenAI 兼容接口也适用于 OpenRouter、DeepSeek 和 Ollama。"),
			enumDescriptions: [
				localize("studio.settings.openAi", "OpenAI 或兼容 OpenAI 的接口"),
				localize("studio.settings.anthropic", "Anthropic 官方接口"),
				localize("studio.settings.extensionModel", "由已选择的模型扩展提供服务"),
			],
		},
		'ai.modelId': {
			scope: ConfigurationScope.MACHINE,
			type: 'string',
			default: '',
			description: localize("studio.settings.modelId", "模型标识符。对话、智能体和行内补全共用此模型。"),
		},
		'ai.apiKey': {
			// Migration-only tombstone: absent from Settings UI and JSON completion.
			included: false,
			scope: ConfigurationScope.MACHINE,
			type: 'string',
			default: '',
			description: localize("studio.settings.apiKey", "此设置已停用。请在模型配置表单中保存安全凭据。"),
			restricted: true,
			ignoreSync: true,
		},
		'ai.keylessEndpoint': {
			scope: ConfigurationScope.MACHINE,
			type: 'object',
			default: {},
			restricted: true,
			ignoreSync: true,
			additionalProperties: false,
			properties: {
				provider: { type: 'string', enum: ['openai', 'anthropic'] },
				endpoint: { type: 'string' },
			},
			description: localize('studio.settings.keylessEndpoint', '仅限在模型设置中明确允许免密连接的本机服务。更改接口类型或地址后需重新确认。'),
		},
		'ai.apiBase': {
			scope: ConfigurationScope.MACHINE,
			restricted: true,
			type: 'string',
			default: '',
			description: localize("studio.settings.apiBase", "模型服务的 API 地址。留空时使用所选服务的官方地址。"),
		},
		'ai.modelContextTokens': {
			type: 'number',
			scope: ConfigurationScope.MACHINE,
			default: 128000,
			minimum: 4096,
			maximum: 2000000,
			description: localize('studio.settings.modelContextTokens', '当前模型的上下文窗口大小。请按模型服务提供的上限填写。'),
		},
		'ai.reasoningEffort': {
			type: 'string',
			scope: ConfigurationScope.MACHINE,
			default: 'default',
			enum: ['default', 'low', 'medium', 'high'],
			enumItemLabels: ['默认', '低', '中', '高'],
			description: localize('studio.settings.reasoningEffort', '当前模型的推理强度。仅向已确认支持的模型发送参数；默认由模型服务决定。'),
		},
		'ai.completion.enabled': {
			scope: ConfigurationScope.MACHINE,
			restricted: true,
			ignoreSync: true,
			disallowConfigurationDefault: true,
			type: 'boolean',
			default: false,
			description: localize("studio.settings.completionEnabled", "在本机启用行内补全。输入时会自动将当前编辑器光标附近的代码（包括未保存的内容）和语言发送给已配置的模型。按 Tab 接受，按 Esc 取消。"),
		},
		'ai.completion.delay': {
			scope: ConfigurationScope.MACHINE,
			type: 'number',
			default: 150,
			minimum: 50,
			maximum: 2000,
			description: localize("studio.settings.completionDelay", "停止输入后等待多少毫秒再请求补全。"),
		},
		'ai.chat.maxTokens': {
			type: 'number',
			default: 16000,
			minimum: 256,
			maximum: 200000,
			description: localize("studio.settings.chatMaxTokens", "每次对话回复最多可使用的词元数。"),
		},
		'ai.agent.maxSteps': {
			type: 'number',
			default: 20,
			minimum: 1,
			maximum: 100,
			description: localize("studio.settings.agentMaxSteps", "智能体每次任务最多可执行的步骤数。"),
		},
		'ai.agent.maxSubAgents': {
			type: 'number',
			default: 3,
			minimum: 1,
			maximum: 16,
			description: localize("studio.settings.maxSubAgents", "可同时运行的子智能体数量上限。"),
		},
		[agentMiddlewareSetting]: {
			scope: ConfigurationScope.MACHINE,
			restricted: true,
			ignoreSync: true,
			disallowConfigurationDefault: true,
			type: 'object',
			default: {},
			patternProperties: {
				'^[a-z0-9][a-z0-9-]*\\.[a-z0-9][a-z0-9-]*$': { type: 'string', enum: ['observe', 'transformRead'] },
			},
			additionalProperties: false,
			markdownDescription: localize('studio.settings.agentMiddleware', '在本机用户设置中按小写扩展 ID 授权，仅在受信任的工作区生效。默认关闭。`observe` 可观察模型和工具的调用状态。`transformRead` 还允许扩展查看并建议替换主任务读取的项目相对路径。最终目标仍由工作台检查和审批。移除条目可撤销。'),
		},
		'ai.mcp.requiredServers': {
			scope: ConfigurationScope.MACHINE, restricted: true, ignoreSync: true, disallowConfigurationDefault: true,
			type: 'array', uniqueItems: true, items: { type: 'string', pattern: '^[0-9a-f]{40}$' }, default: [],
			description: localize('studio.settings.mcpRequired', '请在「技能与连接 → MCP 连接」指定必需服务。未就绪时停止本轮发送。设置仅保存在本机，不授予工具权限。'),
		},
		'ai.mcp.startupTimeoutMs': {
			scope: ConfigurationScope.MACHINE, restricted: true, ignoreSync: true, disallowConfigurationDefault: true,
			type: 'integer', minimum: 500, maximum: 120000, default: 10000,
			description: localize('studio.settings.mcpStartTimeout', '等待 MCP 连接启动及工具目录就绪的时限，单位毫秒。'),
		},
		'ai.mcp.callTimeoutMs': {
			scope: ConfigurationScope.MACHINE, restricted: true, ignoreSync: true, disallowConfigurationDefault: true,
			type: 'integer', minimum: 500, maximum: 600000, default: 60000,
			description: localize('studio.settings.mcpCallTimeout', '审批通过后单次 MCP 调用的等待时限，单位毫秒。超时将发送取消请求，服务端可能仍在执行。'),
		},
		[toolPermissionsSetting]: {
			scope: ConfigurationScope.MACHINE,
			restricted: true,
			ignoreSync: true,
			disallowConfigurationDefault: true,
			type: 'object',
			default: {},
			properties: Object.fromEntries(registeredToolNames.map(name => [name, toolPermission])),
			patternProperties: { [externalToolPermissionPattern.source]: toolPermission },
			additionalProperties: false,
			markdownDescription: localize('studio.settings.toolPermissions', '在本机用户设置中按名称配置，例如 `{ "write_file": "confirm", "web_fetch": "deny" }`。外部工具使用 `mcp:工具注册 ID` 或 `extension:工具注册 ID`。普通扩展工具仅在受信任的项目中显式设置 `confirm` 或 `allow` 后提供给模型。外部调用每次都需确认。`allow` 保留计划模式、只读和沙箱限制。'),
		},
		'ai.commandApproval': {
			scope: ConfigurationScope.MACHINE,
			restricted: true,
			type: 'string',
			enum: ['all', 'unsafe', 'none'],
			enumItemLabels: [
				localize("studio.settings.confirmAlways", "逐条审批"),
				localize("studio.settings.confirmUnsafe", "按需审批"),
				localize("studio.settings.confirmNever", "自动执行"),
			],
			default: 'unsafe',
			description: localize("studio.settings.commandApproval", "选择运行终端命令时的审批方式。"),
			enumDescriptions: [
				localize("studio.settings.approveAll", "运行每条命令前请求批准"),
				localize("studio.settings.approveUnsafe", "自动放行已识别的只读命令，其他命令需要批准"),
				localize("studio.settings.approveNone", "自动运行允许执行的命令"),
			],
		},
		'ai.commandSandbox': {
			scope: ConfigurationScope.MACHINE,
			restricted: true,
			type: 'string',
			enum: ['required', 'off'],
			default: 'required',
			enumItemLabels: [localize('studio.settings.sandboxRequired', '要求隔离执行'), localize('studio.settings.sandboxOff', '关闭隔离，逐条审批')],
			description: localize('studio.settings.commandSandbox', '在操作系统沙箱中运行智能体命令，限制写入范围并默认阻止网络。沙箱不可用时阻止执行；关闭隔离后每条命令都需要批准。'),
		},
		'ai.slashCommands': {
			...slashCommandsSchema,
			scope: ConfigurationScope.MACHINE,
			default: {},
			markdownDescription: localize("studio.settings.slashCommands", "个人斜杠命令。在聊天框输入 `/` 查看候选。示例 `{ \"review\": { \"description\": \"审查代码\", \"prompt\": \"请审查 $ARGUMENTS\" } }`。项目命令写在 `.ai-studio/config.json` 的 `slashCommands` 中。"),
		},
		'ai.index.enabled': {
			type: 'boolean',
			default: true,
			description: localize("studio.settings.indexEnabled", "为工作区代码建立索引，以便智能体检索项目结构与实现。"),
		},
		'ai.index.maxFiles': {
			scope: ConfigurationScope.RESOURCE,
			type: 'number', default: 10000, minimum: 1, maximum: 100000,
			description: localize('studio.settings.indexMaxFiles', '每个工作区目录最多索引的文件数。超过上限时按路径排序选取。'),
		},
		'ai.index.batchSize': {
			scope: ConfigurationScope.RESOURCE,
			type: 'number', default: 16, minimum: 1, maximum: 128,
			description: localize('studio.settings.indexBatchSize', '每次 Embedding 请求最多包含的代码块数。'),
		},
		'ai.index.embeddingRoutes': {
			scope: ConfigurationScope.MACHINE, restricted: true, ignoreSync: true, disallowConfigurationDefault: true,
			type: 'object', default: {}, additionalProperties: false,
			description: localize('studio.settings.embeddingRoutes', '按语言 ID（如 typescript、python）指定索引使用的向量模型。仅使用本机设置或策略。未指定的语言沿用默认模型，指定的模型不可用时仍可按关键词搜索。代码片段和查询会发送给相应的提供方。'),
			patternProperties: {
				'^[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}$': {
					type: 'object', additionalProperties: false, required: ['provider', 'endpoint', 'model'],
					properties: {
						provider: { type: 'string', enum: ['openai', 'extension'] },
						endpoint: {
							type: 'string', minLength: 1, maxLength: 4096,
							description: localize('studio.settings.embeddingEndpoint', '填写当前已授权的 OpenAI 兼容服务完整基础地址，或已注册扩展的完整服务标识。请勿填写密钥。'),
						},
						model: { type: 'string', minLength: 1, maxLength: 256, pattern: '^\\S+$' },
						dimensions: {
							type: 'integer', minimum: 1, maximum: 65536,
							description: localize('studio.settings.embeddingDimensions', '向量维度。留空时使用模型默认值。OpenAI 兼容服务会收到此参数，扩展模型仅校验返回维度。'),
						},
					},
				},
			},
		},
		'ai.index.syntaxChunks': {
			scope: ConfigurationScope.MACHINE, restricted: true, ignoreSync: true, disallowConfigurationDefault: true,
			type: 'boolean', default: false,
			description: localize('studio.settings.syntaxChunks', '按语法结构拆分本地 TypeScript、JavaScript、TSX 和 JSX 文件。会重新索引相关文件。语法不完整或解析器不可用时沿用普通分块。'),
		},
		'ai.index.worker': {
			scope: ConfigurationScope.RESOURCE,
			type: 'boolean', default: false,
			description: localize('studio.settings.indexWorker', '实验性功能。在工作线程中计算较大本地索引的向量相似度。每次查询需要额外的内存和传输时间。'),
		},
		'ai.index.maxMemoryMB': {
			scope: ConfigurationScope.RESOURCE,
			type: 'number', default: 256, minimum: 16, maximum: 4096,
			description: localize('studio.settings.indexMaxMemory', '每个目录的索引内存预算（MiB），包括向量、文本和条目开销估算，不代表整个进程内存。达到预算时暂停添加条目；降低预算会裁剪持久化索引，可提高预算后重新生成。'),
		},
		'ai.index.requestInterval': {
			scope: ConfigurationScope.RESOURCE,
			type: 'number', default: 200, minimum: 0, maximum: 60000,
			description: localize('studio.settings.indexRequestInterval', '同一目录的 Embedding 请求最小间隔，单位毫秒。'),
		},
		'ai.index.include': {
			scope: ConfigurationScope.RESOURCE,
			type: 'array', items: { type: 'string' }, default: ['**/*'],
			description: localize('studio.settings.indexInclude', '允许索引的相对路径 glob。仍遵循 Git 忽略规则。'),
		},
		'ai.index.exclude': {
			scope: ConfigurationScope.RESOURCE,
			type: 'array', items: { type: 'string' }, default: [],
			description: localize('studio.settings.indexExclude', '额外排除的相对路径 glob；同时使用 files.exclude 和 search.exclude 中值为 true 的规则。'),
		},
	},
};

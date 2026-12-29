/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'playwright';
import { reviewAppearance } from './reviewAppearance.mjs';
import { checkTeamWorkspace } from './modelTeamWorkspace.mjs';
import { checkTeamComposer } from './modelTeamComposer.mjs';

const { build } = createRequire(new URL('../../../build/package.json', import.meta.url))('esbuild');
const output = path.resolve('.build/ai-model-team');

// Exercise the real settings component, styles, catalog and validation in an
// isolated settings section. Saved models and workspace storage are in memory.
async function mount(page) {
	const { outputFiles } = await build({
		stdin: {
			contents: `
				import './base/browser/ui/codicons/codicon/codicon.css';
				import './workbench/contrib/studioShell/browser/media/studioShell.css';
				import './workbench/contrib/studioShell/browser/media/studioSettings.css';
				export { getCodiconFontCharacters } from './base/common/codiconsUtil.js';
				export { Emitter } from './base/common/event.js';
				export { Range } from './editor/common/core/range.js';
				export { CommandsRegistry } from './platform/commands/common/commands.js';
				export { teamCatalog, validateTeam, teamAssignments } from './platform/ai/common/modelTeam.js';
				export { planTeamTurn } from './platform/ai/common/teamTurn.js';
				export { matchesTeamRequest } from './platform/ai/common/teamCoordination.js';
				export { ChatRequestParser } from './workbench/contrib/chat/common/requestParser/chatRequestParser.js';
				export { getPromptText } from './workbench/contrib/chat/common/requestParser/chatParserTypes.js';
				export { prepareStudioModelTasks } from './workbench/contrib/chat/browser/widget/input/studioModelTasks.js';
				export { watchTeamSubmission, takeTeamSubmission, consumeTeamSubmission } from './workbench/contrib/chat/browser/widget/studioTeamSubmission.js';
				export { issueTeamRetryClick, claimTeamRetryClick, consumeTeamRetry } from './workbench/contrib/aiChat/browser/studioTeamRetry.js';
				export { registerStudioDelegationCommands } from './workbench/contrib/aiChat/browser/studioDelegation.js';
				export { StudioWorkspaceModels } from './workbench/contrib/studioShell/browser/studioWorkspaceModels.js';
				export { StudioModelTeam } from './workbench/contrib/studioShell/browser/studioModelTeam.js';`,
			resolveDir: path.resolve('src/vs'),
		},
		bundle: true, write: false, platform: 'browser', format: 'iife', globalName: 'fixture', outfile: 'team.js',
		// The command needs a service identifier, not the desktop agent's
		// native SQLite or process bindings. Supply an in-memory agent below.
		plugins: [{
			name: 'local-agent-id',
			setup(build) {
				build.onResolve({ filter: /\/aiAgentService\.js$/ }, args => ({ path: args.path, namespace: 'agent-id' }));
				build.onLoad({ filter: /.*/, namespace: 'agent-id' }, () => ({ contents: 'export const IAIAgentService = "aiAgentService";' }));
			},
		}],
		loader: { '.ttf': 'dataurl', '.png': 'dataurl' },
		tsconfigRaw: { compilerOptions: { experimentalDecorators: true, useDefineForClassFields: false } },
	});
	await page.setContent(`<!doctype html><html lang="zh"><style>
		* { box-sizing: border-box; }
		[hidden] { display: none !important; }
		body { margin: 0; }
		main { font: 13px -apple-system, BlinkMacSystemFont, sans-serif;
			--vscode-editor-background: #fff; --vscode-editor-foreground: #292929; --vscode-textLink-foreground: #005fb8;
			--vscode-focusBorder: var(--vscode-textLink-foreground); --vscode-button-background: #005fb8;
			--vscode-button-hoverBackground: #00549f; --vscode-button-foreground: white; --vscode-inputValidation-errorBorder: #cc4848; }
		.vs-dark, .hc-black { --vscode-editor-background: #1f1f1f; --vscode-editor-foreground: #ddd; --vscode-textLink-foreground: #75beff; }
		.hc-black { --vscode-editor-background: #000; --vscode-editor-foreground: #fff; --vscode-contrastBorder: #6fc3df; --vscode-focusBorder: #f38518; }
		.studio-settings-editor { width: 100vw; height: 100vh; }
	</style><main class="monaco-workbench vs"><div class="studio-settings-editor"><div class="studio-settings-content">
		<div class="studio-settings-group"><h1>项目</h1><div class="studio-settings-rows">
			<section class="studio-settings-section" data-section="modelTeam" tabindex="-1" aria-label="团队预设">
				<div class="studio-settings-row"><div class="studio-settings-icon"><span class="codicon codicon-organization"></span></div>
				<div class="studio-settings-copy"><h2>团队预设</h2><p></p></div><div class="studio-settings-actions"></div></div>
			</section>
		</div></div></div></div></main></html>`);
	await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text });
	await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text });
	return page.evaluateHandle(async () => {
		const icons = Object.entries(fixture.getCodiconFontCharacters());
		document.head.appendChild(document.createElement('style')).textContent = icons.map(([id, code]) =>
			'.codicon-' + CSS.escape(id) + '::before { content: "' + String.fromCodePoint(code) + '"; }').join('\n');
		const group = (name, apiType, modelId, endpoint) => ({ vendor: 'ai-studio', name, settings: { [name]: { apiType, modelId, endpoint } } });
		const groups = [group('代码助手', 'openai', 'code-1', 'https://first.invalid/private?token=hidden'),
			group('文档助手', 'anthropic', 'writer-2', 'https://second.invalid/routing'),
			group('用于验证窄屏中超长模型名称的开发助手', 'openai', 'a-very-long-model-name', 'https://third.invalid')];
		const all = fixture.teamCatalog(groups).models;
		if (all.length !== groups.length) { throw new Error('Missing test models'); }
		const change = new fixture.Emitter();
		let members = [], models = all, available = true;
		const service = {
			onDidChange: change.event,
			read: () => available ? { available, members, models } : { available, members: [], models: [] },
			save: draft => { members = fixture.validateTeam(draft, models); change.fire(); },
		};
		const section = document.querySelector('[data-section="modelTeam"]');
		const host = { section, description: section.querySelector('p'), actions: section.querySelector('.studio-settings-actions') };
		const commands = [];
		const team = new fixture.StudioModelTeam(host, service, { executeCommand: async id => { commands.push(id); } });
		await document.fonts.ready;
		return {
			commands, saved: () => members.map(({ role, model }) => [role, all.findIndex(m => m.id === model)]),
			restrict: value => { available = !value; change.fire(); },
			catalog: start => { models = all.slice(start); change.fire(); },
			dispose: () => { team.dispose(); change.dispose(); },
		};
	});
}

// Run the menu action against two independent composers. Stub only the host
// services and editor operations, without installing a real model or key.
async function checkTaskPicker(page) {
	const run = (name, draft = '', layout) => page.evaluate(async ({ name, draft, layout }) => {
		const host = document.body.appendChild(document.createElement('div'));
		const owner = host.appendChild(document.createElement('div'));
		const input = owner.appendChild(document.createElement('textarea'));
		input.value = draft;
		let version = 1, undo = 0, sends = 0, edits = 0, focus = 0, cursor, list, preservesReferences;
		const messages = [];
		const group = (name, modelId, endpoint) => ({ vendor: 'ai-studio', name, settings: { [name]: { apiType: 'openai', modelId, endpoint } } });
		const groups = [
			group('Claude', 'claude-id', 'https://first.invalid/private?token=hidden'),
			group('GPT Dev', 'gpt-id', 'https://second.invalid/routing'),
			group('bad] [@Claude', 'invalid', 'https://third.invalid'),
			group(' 另一个', 'invalid', 'https://fourth.invalid'),
		];
		if (name === 'over limit' || name === 'eight') {
			const extra = name === 'eight' ? 6 : 7;
			for (let i = 0; i < extra; ++i) { groups.push(group('model-' + i, 'id-' + i, 'https://other.invalid')); }
		}
		if (name === 'no models') { groups.splice(0, 2); }
		if (name === 'one available') { groups.shift(); }
		const model = {
			getVersionId: () => version,
			getLineCount: () => input.value.split('\n').length,
			getFullModelRange: () => new fixture.Range(1, 1, 1, input.value.length + 1),
			getLineMaxColumn: line => input.value.split('\n')[line - 1].length + 1,
		};
		const editor = {
			getDomNode: () => input, getModel: () => model, pushUndoStop: () => ++undo,
			setPosition: next => { cursor = next; },
			executeEdits(_id, changes) {
				++edits;
				preservesReferences = changes[0].forceMoveMarkers === true && changes.every(change => change.range.isEmpty());
				for (const { range, text } of [...changes].reverse()) {
					input.setRangeText(text, range.startColumn - 1, range.endColumn - 1);
				}
				return true;
			},
		};
		const widget = {
			domNode: host, viewModel: { sessionResource: 'memory://one' }, inputEditor: editor,
			input: { currentLanguageModel: 'primary' },
			getInput: () => input.value, acceptInput: () => ++sends, focusInput: () => ++focus,
		};
		const other = { ...widget, domNode: document.createElement('div'), viewModel: { sessionResource: 'memory://two' } };
		const services = {
			chatWidgetService: { getAllWidgets: () => [other, widget], lastFocusedWidget: other },
			ILanguageModelsConfigurationService: { getLanguageModelsProviderGroups: () => groups },
			IUserDataProfileService: { currentProfile: { id: 'fixture' } },
			storageService: { get: () => undefined },
			notificationService: { info: text => messages.push(text) },
			quickInputService: {
				async pick(items, options) {
					list = { items, options };
					if (name === 'cancel') { return; }
					if (name === 'session changed') { widget.viewModel = other.viewModel; }
					if (name === 'primary changed') { widget.input.currentLanguageModel = 'different'; }
					if (name === 'edited') { input.value = '新草稿'; ++version; }
					if (name === 'edited and undone') { version += 2; }
					if (name === 'detached') { host.remove(); }
					if (name === 'new endpoint') { groups[0].settings.Claude.endpoint = 'https://first.invalid/other'; }
					if (name === 'duplicate') { return [items[0], items[0]]; }
					return name === 'single' ? [items[1]] : items;
				},
			},
		};
		try {
			const assign = fixture.prepareStudioModelTasks({ get: id => services[id.toString()] }, owner);
			if (name === 'switch before pick') { widget.viewModel = other.viewModel; }
			await assign(layout);
			return { name, value: input.value, undo, sends, edits, focus, cursor, list, messages, preservesReferences };
		} finally { host.remove(); }
	}, { name, draft, layout });
	const results = [];
	for (const [name, draft, expected, line, layout] of [
		['empty', '', '[@Claude] \n[@GPT Dev] ', 1],
		['existing', '修复登录', '[@Claude] 修复登录\n[@GPT Dev] ', 2],
		['single', '写文档', '[@GPT Dev] 写文档', 1],
		['shared empty', '', '[@Claude] [@GPT Dev] 一起', 1, 'together'],
		['shared task', '完成登录改造', '[@Claude] [@GPT Dev] 一起完成登录改造', 1, 'together'],
		['shared reference', '一起检查 #file:login.ts', '[@Claude] [@GPT Dev] 一起检查 #file:login.ts', 1, 'together'],
		['shared multiline', '修复 #file:login.ts\n\n增加回归测试', '[@Claude] [@GPT Dev] 一起修复 #file:login.ts\n\n增加回归测试', 3, 'together'],
		['shared marker', '协作更新文档', '[@Claude] [@GPT Dev] 协作更新文档', 1, 'together'],
	]) {
		const result = await run(name, draft, layout);
		assert.deepEqual([result.value, result.undo, result.sends, result.edits, result.focus], [expected, 2, 0, 1, 1]);
		if (draft) { assert.equal(result.preservesReferences, true); }
		assert.deepEqual(result.cursor, { lineNumber: line, column: expected.split('\n')[line - 1].length + 1 });
		assert.equal(result.list.options.canPickMany, true);
		assert.equal(result.list.options.title, layout === 'together' ? '一起完成任务' : '分配模型任务');
		if (layout === 'together') { assert.match(result.list.options.placeHolder, /2 至 8/); }
		assert.deepEqual(result.list.items.map(item => [item.label, item.description, item.detail]), [
			['Claude', 'claude-id', 'https://first.invalid'], ['GPT Dev', 'gpt-id', 'https://second.invalid'],
		]);
		assert.doesNotMatch(JSON.stringify(result), /private|token=|routing|bad\]/);
		results.push(name);
	}
	const eight = await run('eight', '开发', 'together');
	assert.equal(eight.value, '[@Claude] [@GPT Dev] [@model-0] [@model-1] [@model-2] [@model-3] [@model-4] [@model-5] 一起开发');
	assert.deepEqual([eight.undo, eight.sends, eight.edits, eight.preservesReferences], [2, 0, 1, true]);
	results.push('eight');
	for (const layout of ['separate', 'together']) {
		const warnings = ['new endpoint', 'no models', 'over limit', 'assigned'];
		if (layout === 'separate') { warnings.push('multiline'); }
		if (layout === 'together') { warnings.push('single', 'one available', 'duplicate'); }
		for (const name of ['cancel', 'switch before pick', 'session changed', 'primary changed', 'edited', 'edited and undone', 'detached', ...warnings]) {
			const draft = name === 'multiline' ? '第一行\n第二行' : name === 'assigned' ? '[@Claude] 任务' : '原稿';
			const result = await run(name, draft, layout);
			assert.deepEqual([result.value, result.undo, result.sends, result.edits, result.focus], [name === 'edited' ? '新草稿' : draft, 0, 0, 0, 0], name);
			assert.equal(result.messages.length, warnings.includes(name) ? 1 : 0, name);
			results.push(layout + ' ' + name);
		}
	}
	return { fixture: 'production picker action, in-memory composer, quick input and catalog', results };
}

// Listen on a small stand-in for the chat widget. Playwright supplies trusted
// input events; the deliberately scripted counterexamples remain untrusted.
async function checkSubmission(page) {
	const probe = await page.evaluateHandle(() => {
		const previous = document.querySelector('main');
		previous.hidden = true;
		const domNode = document.body.appendChild(document.createElement('div'));
		const input = domNode.appendChild(document.createElement('textarea'));
		const toolbar = domNode.appendChild(document.createElement('div'));
		toolbar.className = 'chat-execute-toolbar';
		const send = toolbar.appendChild(document.createElement('button'));
		send.textContent = '发送';
		const unrelated = domNode.appendChild(document.createElement('button'));
		unrelated.textContent = '其他操作';
		const widget = {
			domNode, inputEditor: { getDomNode: () => input }, getInput: () => input.value,
			viewModel: { model: { lastRequest: undefined }, sessionResource: 'memory://team/one' },
		};
		const listener = fixture.watchTeamSubmission(widget);
		const parser = new fixture.ChatRequestParser();
		const models = fixture.teamCatalog(['模型A', '模型B', '模型C', '模型D', '未分配'].map((name, i) => ({
			name, vendor: 'ai-studio', settings: { [name]: { apiType: i % 2 ? 'anthropic' : 'openai', modelId: 'id-' + i, endpoint: 'https://model' + i + '.invalid' } },
		})));
		let mode;
		const receipts = [];
		const attempt = event => {
			// Like ActionBar, handle the button key directly. Avoid a second
			// activation by the native button's default keyboard click.
			event.preventDefault();
			const text = input.value, session = widget.viewModel.sessionResource;
			const otherSession = 'memory://team/two';
			const read = async () => {
				if (mode === 'draft changed') { input.value += ' changed'; }
				if (mode === 'session changed') { widget.viewModel.sessionResource = otherSession; }
				const other = fixture.takeTeamSubmission({ ...widget });
				const token = fixture.takeTeamSubmission(widget);
				input.value = text;
				widget.viewModel.sessionResource = session;
				const forged = fixture.consumeTeamSubmission({ ...token }, session, text);
				const parsed = parser.parseChatRequestWithReferences([], new Map(), text);
				const { message } = fixture.getPromptText(parsed);
				const approved = fixture.consumeTeamSubmission(token, mode === 'wrong session' ? otherSession : session, mode === 'wrong text' ? text + ' changed' : message);
				let pipeline, shared;
				if (approved && (mode.startsWith('four models') || mode.startsWith('shared '))) {
					const unexpected = () => { throw new Error('No preset or picker is required for direct assignment'); };
					const plan = await fixture.planTeamTurn(message, models.models, unexpected, unexpected);
					const team = models.bind(plan.members, new AbortController().signal, () => true, 'fixture', true);
					if (!fixture.matchesTeamRequest(message, team, plan.pipeline, plan.coordination)) { throw new Error('Invalid team authorization'); }
					if (plan.coordination) {
						shared = { task: plan.coordination, members: team.map(item => [item.label.model, item.label.role]) };
					} else {
						pipeline = fixture.teamAssignments(team, plan.pipeline).map(({ input }, i) => [
							team[i].label.model, input.member, input.prompt, input.dependsOn.length,
						]);
					}
				}
				return {
					type: event.type, trusted: event.isTrusted, issued: !!token, approved, pipeline, shared,
					other: !!other, duplicate: !!fixture.takeTeamSubmission(widget), forged,
					replay: fixture.consumeTeamSubmission(token, session, text),
				};
			};
			receipts.push(mode === 'expired' ? new Promise(resolve => setTimeout(resolve, 20)).then(read) : Promise.resolve().then(read));
		};
		for (const type of ['keydown', 'keyup', 'click']) { domNode.addEventListener(type, attempt); }
		return {
			begin(name, draft) {
				mode = name;
				input.value = draft ?? (name === 'ordinary chat' ? '普通消息' : '  团队：检查登录流程  ');
				receipts.length = 0;
			},
			results: () => Promise.all(receipts),
			script() {
				input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
				send.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', bubbles: true }));
				send.click();
			},
			disconnect: () => listener.dispose(),
			restore() { listener.dispose(); domNode.remove(); previous.hidden = false; },
		};
	});
	const input = page.locator('textarea');
	const send = page.getByRole('button', { name: '发送', exact: true });
	const results = [];
	const check = async (name, gesture, issuedAt, accepted = !!issuedAt, draft) => {
		await probe.evaluate((p, [name, draft]) => p.begin(name, draft), [name, draft]);
		await gesture();
		const events = await probe.evaluate(p => p.results());
		assert.ok(events.length, name);
		for (const event of events) {
			assert.equal(event.trusted, name !== 'script', name);
			assert.equal(event.other || event.duplicate || event.forged || event.replay, false, name);
		}
		assert.deepEqual(events.filter(e => e.issued).map(e => e.type), issuedAt ? [issuedAt] : [], name);
		assert.deepEqual(events.filter(e => e.approved).map(e => e.type), accepted ? [issuedAt] : [], name);
		results.push({ name, draft, events });
	};
	try {
		await check('editor Enter', () => input.press('Enter'), 'keydown');
		await check('toolbar Enter', () => send.press('Enter'), 'keyup');
		await check('toolbar Space', () => send.press('Space'), 'keyup');
		await check('send click', () => send.click(), 'click');
		const rule = '给这个项目增加一条规则，以后用 pnpm';
		await check('direct rule', () => input.press('Enter'), 'keydown', true, rule);
		await check('script', () => probe.evaluate(p => p.script()), undefined, false, rule);
		for (const name of ['wrong session', 'wrong text']) { await check(name, () => send.click(), 'click', false, rule); }
		for (const name of ['draft changed', 'session changed', 'expired']) { await check(name, () => send.click(), undefined, false, rule); }
		await check('natural assignments', () => input.press('Enter'), 'keydown', true, '让 Claude 做后端，GPT 做测试');
		await check('four models natural', () => input.press('Enter'), 'keydown', true, '模型A干后端开发、模型B写前端文档、模型C做测试、模型D写文档');
		await check('four models by ID', () => send.click(), 'click', true, '团队：id-0 干后端开发，id-1 写前端文档，id-2 做测试，id-3 写文档');
		await check('four models explicit', () => send.click(), 'click', true, '[@模型A] 干后端开发\n[@模型B] 写前端文档\n[@模型C] 做测试\n[@模型D] 写文档');
		for (const row of results.slice(-3)) {
			assert.deepEqual(row.events.find(event => event.approved).pipeline, [
				['模型A', '后端', '干后端开发', 0], ['模型B', '前端', '写前端文档', 1],
				['模型C', '测试', '做测试', 2], ['模型D', '文档', '写文档', 3],
			]);
		}
		await check('four models with paths', () => input.press('Enter'), 'keydown', true,
			'让 模型A 写后端 `src/a.ts`，包括鉴权，然后 模型B 写前端，接着让 模型C 做测试，最后由 模型D 写文档');
		assert.deepEqual(results.at(-1).events.find(event => event.approved).pipeline, [
			['模型A', '后端', '写后端 `src/a.ts`，包括鉴权', 0], ['模型B', '前端', '写前端', 1],
			['模型C', '测试', '做测试', 2], ['模型D', '文档', '写文档', 3],
		]);
		const readme = (await fs.readFile(new URL('../../../README.md', import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
		const example = readme.match(/^\[@模型A\] .+(?:\n\[@模型[B-D]\] .+){3}/mu)?.[0];
		assert.ok(example, 'Expected the four-model example in the README');
		await check('four models README', () => send.click(), 'click', true, example);
		const pipeline = results.at(-1).events.find(event => event.approved).pipeline;
		assert.deepEqual(pipeline.map(item => item[1]), ['后端', '前端', '测试', '文档']);
		assert.equal(pipeline.map(([name, , task]) => '[@' + name + '] ' + task).join('\n'), example);
		const shared = { task: '实现登录限流', members: [['模型D', '成员 1'], ['模型B', '成员 2']] };
		await check('shared named', () => input.press('Enter'), 'keydown', true, '让 模型D 和 模型B 一起实现登录限流');
		await check('shared draft', () => send.click(), 'click', true, '[@模型D] [@模型B] 一起实现登录限流');
		await check('shared ids', () => send.press('Space'), 'keyup', true, '团队：id-3、id-1 协作实现登录限流');
		for (const row of results.slice(-3)) {
			const event = row.events.find(item => item.approved);
			assert.deepEqual(event.shared, shared);
			assert.equal(event.pipeline, undefined);
		}
		await check('shared multiline', () => send.click(), 'click', true, '[@模型D] [@模型B] 一起实现登录限流\n\n补充测试、更新文档。');
		assert.deepEqual(results.at(-1).events.find(event => event.approved).shared, { ...shared, task: '实现登录限流\n\n补充测试、更新文档。' });
		await check('draft changed', () => send.click(), undefined, false, '[@模型A] [@模型B] 一起修改登录页');
		await check('script', () => probe.evaluate(p => p.script()), undefined, false, '让 模型A 和 模型B 一起修改登录页');
		await check('model name', () => send.click(), 'click', true, '[@Claude] 任务');
		await check('draft changed', () => send.click(), undefined, false, '[@Claude] 任务');
		await check('script', () => probe.evaluate(p => p.script()), undefined, false, '让 Claude 做后端，GPT 做测试');
		await check('script', () => probe.evaluate(p => p.script()));
		await check('other button', () => page.getByRole('button', { name: '其他操作' }).click());
		await check('newline', () => input.press('Shift+Enter'));
		for (const name of ['ordinary chat', 'draft changed', 'session changed', 'expired']) {
			await check(name, () => send.click());
		}
		for (const name of ['wrong session', 'wrong text']) {
			await check(name, () => send.click(), 'click', false);
		}
		await probe.evaluate(p => p.disconnect());
		await check('disposed', () => send.click());
	} finally {
		await probe.evaluate(p => p.restore());
		await probe.dispose();
	}
	assert.equal(await page.locator('.studio-settings-editor').isVisible(), true);
	return { fixture: 'in-memory chat widget, production submission listener', results };
}

async function checkTeamRetry(page) {
	const probe = await page.evaluateHandle(() => {
		const { issueTeamRetryClick: issue, claimTeamRetryClick: claim, consumeTeamRetry: consume } = fixture;
		const row = document.body.appendChild(document.createElement('div'));
		const button = row.appendChild(document.createElement('button'));
		const record = {
			sessionId: 'session', requestId: 'origin', id: 'task', retryable: true, status: 'error',
			member: { role: '测试', model: 'QA', modelId: 'unit-test', apiType: 'openai' },
		};
		const registration = fixture.registerStudioDelegationCommands();
		const retryCommand = fixture.CommandsRegistry.getCommand('aiStudio.retryDelegation').handler;
		const command = async (click, mode) => {
			const { sessionId, requestId, id } = record;
			const tools = { get: () => ({ Agent: false }) };
			const widget = { viewModel: { sessionResource: sessionId }, getModeRequestOptions: () => ({ userSelectedTools: tools }) };
			const other = { viewModel: { sessionResource: 'other' } };
			const warnings = [];
			let sent;
			const services = {
				aiAgentService: { delegations: [record], delegationRetryTarget: () => true },
				chatWidgetService: {
					lastFocusedWidget: mode === 'command wrong session' ? other : mode === 'command unfocused' ? undefined : widget,
					getAllWidgets: () => [other, widget],
				},
				IChatService: {
					getSession: () => ({ getRequests: () => [{ id: requestId, shouldBeBlocked: { get: () => false } }] }),
					sendRequest(resource, message, options) {
						sent = {
							resource, message, retry: options.studioDelegationRetry,
							sameTools: options.userSelectedTools === tools,
							approved: consume(options.studioTeamSubmission, sessionId, requestId, id),
						};
						return { kind: 'sent' };
					},
				},
				notificationService: { warn: text => warnings.push(text) },
			};
			const accepted = await retryCommand({ get: key => services[key.toString()] }, sessionId, requestId, id, click);
			return { accepted, warnings, sent };
		};
		let mode, receipt;
		button.onclick = event => {
			const { sessionId, requestId, id } = record;
			const click = issue(event, record);
			if (mode.startsWith('command')) {
				receipt = command(click, mode);
				return;
			}
			const duplicate = issue(event, record);
			const changed = structuredClone(record);
			if (mode === 'switched role') { changed.member.role = '后端'; }
			if (mode === 'switched model') { changed.member.model = 'Other'; }
			if (mode === 'completed') { changed.status = 'completed'; }
			if (mode === 'not retryable') { changed.retryable = false; }
			if (mode === 'different task') { changed.id = 'other'; }
			const forged = claim(JSON.parse(JSON.stringify(click ?? {})), record);
			// Advance the monotonic clock only for the duration of this event.
			const expired = performance.now() + 60_000;
			try {
				if (mode === 'expired click') { performance.now = () => expired; }
				const token = claim(click, changed);
				if (mode === 'expired submission') { performance.now = () => expired; }
				const badGrant = consume({ ...token }, sessionId, requestId, id);
				const swapped = consume(token, mode === 'session mismatch' ? 'other' : sessionId,
					mode === 'source mismatch' ? 'other' : requestId, mode === 'task mismatch' ? 'other' : id);
				receipt = {
					issued: !!click, claimed: !!token, accepted: swapped,
					forged: !!forged || badGrant || consume(click, sessionId, requestId, id),
					replay: !!duplicate || !!claim(click, record) || consume(token, sessionId, requestId, id),
				};
			} finally { delete performance.now; }
		};
		return {
			begin(name) {
				mode = name;
				receipt = undefined;
				record.status = name === 'continue' || name === 'command unfocused' ? 'blocked' : 'error';
				row.dataset.delegationId = name === 'other row' ? 'other' : record.id;
				button.className = name === 'other action' ? 'studio-delegation-message' : 'studio-delegation-retry';
				button.textContent = record.status === 'blocked' ? '继续此项' : '重试此项';
			},
			result: () => receipt,
			script: () => button.click(),
			dispose: () => { registration.dispose(); row.remove(); },
		};
	});
	const results = [];
	const button = page.locator('[data-delegation-id] button');
	const check = async (name, action, issued, claimed, accepted) => {
		await probe.evaluate((p, name) => p.begin(name), name);
		await action();
		const actual = await probe.evaluate(p => p.result());
		assert.deepEqual(actual, { issued, claimed, accepted, forged: false, replay: false }, name);
		results.push({ name, ...actual });
	};
	const click = () => button.click();
	try {
		await check('retry', click, true, true, true);
		await check('keyboard', () => button.press('Enter'), true, true, true);
		await check('continue', () => button.press('Space'), true, true, true);
		await check('script', () => probe.evaluate(p => p.script()), false, false, false);
		for (const name of ['other row', 'other action']) {
			await check(name, click, false, false, false);
		}
		for (const name of ['switched role', 'switched model', 'completed', 'not retryable', 'different task', 'expired click']) {
			await check(name, click, true, false, false);
		}
		for (const name of ['session mismatch', 'source mismatch', 'task mismatch', 'expired submission']) {
			await check(name, click, true, true, false);
		}
		for (const name of ['command focused', 'command unfocused', 'command wrong session', 'command script']) {
			await probe.evaluate((p, name) => p.begin(name), name);
			if (name === 'command script') { await probe.evaluate(p => p.script()); } else { await click(); }
			const actual = await probe.evaluate(p => p.result());
			const accepted = name === 'command focused' || name === 'command unfocused';
			assert.equal(actual.accepted, accepted, name);
			assert.deepEqual(actual.warnings, name === 'command wrong session' ? ['任务已变化或点击已过期，请重新核对。'] : [], name);
			assert.deepEqual(actual.sent, !accepted ? undefined : {
				resource: 'session', message: name === 'command focused' ? '重试团队任务「测试」' : '继续团队任务「测试」',
				retry: { sourceRequestId: 'origin', id: 'task' }, sameTools: true, approved: true,
			}, name);
			results.push({ name, ...actual });
		}
	} finally {
		await probe.evaluate(p => p.dispose());
		await probe.dispose();
	}
	return { fixture: 'in-memory task row and services, production click and retry command', results };
}

async function checkTeam(page) {
	const failures = [];
	page.on('pageerror', error => failures.push(error.message));
	page.setDefaultTimeout(3000);
	const state = await mount(page);
	const root = page.locator('.studio-settings-editor');
	const toggle = root.locator('.studio-team-toggle'), panel = root.locator('.studio-team-panel');
	const roles = root.locator('.studio-team-role'), models = root.locator('.studio-team-model');
	const save = root.locator('.studio-team-save'), add = root.locator('.studio-team-add');
	const status = root.locator('.studio-team-status');
	const saved = () => state.evaluate(s => s.saved());
	const results = [];
	const sample = async (name, theme, width, height, expanded = true) => {
		await page.setViewportSize({ width, height });
		await page.evaluate(theme => { document.querySelector('main').className = 'monaco-workbench ' + theme; }, theme);
		const sizes = await root.evaluate(node => {
			node.scrollTop = 0;
			const buttons = [...node.querySelectorAll('button')].filter(b => b.getClientRects().length);
			return {
				overflow: node.scrollWidth - node.clientWidth, scroll: node.scrollHeight - node.clientHeight,
				clipped: buttons.filter(b => b.scrollWidth > b.clientWidth + 1).map(b => b.className),
			};
		});
		assert.ok(sizes.overflow <= 1 && sizes.scroll <= 1, name + ' ' + JSON.stringify(sizes));
		assert.deepEqual(sizes.clipped, []);
		assert.doesNotMatch(await root.innerHTML(), /private|routing|token=|hidden-secret/);
		const selectors = ['.studio-settings-copy p', 'h2'];
		if (expanded) {
			selectors.push('.studio-team-role', '.studio-team-model', '.studio-team-disclosure', '.studio-team-manage');
			if (await save.isEnabled()) { selectors.push('.studio-team-save'); }
		}
		const appearance = await reviewAppearance(root, selectors);
		results.push({ name, theme, width, height, ...sizes, ...appearance });
		await page.screenshot({ path: path.join(output, name + '.png') });
	};
	assert.equal(await panel.isVisible(), false);
	await toggle.press('Enter');
	assert.equal(await roles.count(), 4);
	assert.deepEqual(await roles.evaluateAll(inputs => inputs.map(input => input.value)), ['后端', '前端', '测试', '文档']);
	assert.ok(await roles.first().evaluate(node => node.matches(':focus')));
	assert.ok(await save.isDisabled());
	assert.match(await root.locator('.studio-settings-copy p').innerText(), /团队：.*仅在本轮/);
	await sample('default', 'vs', 700, 510);
	await roles.first().fill('服务端');
	await page.keyboard.press('Tab');
	assert.ok(await models.first().evaluate(node => node.matches(':focus')));
	for (const [i, index] of [1, 3, 1, 2].entries()) { await models.nth(i).selectOption({ index }); }
	assert.equal(await models.first().getAttribute('aria-description'), 'https://first.invalid');
	assert.doesNotMatch(await models.first().evaluate(node => node.selectedOptions[0].text), /https?:/);
	const recipients = await root.locator('.studio-team-disclosure').innerText();
	for (const origin of ['first', 'second', 'third']) { assert.equal(recipients.split(origin + '.invalid').length, 2); }
	await save.focus();
	await sample('light', 'vs', 790, 540);
	await sample('dark', 'vs-dark', 600, 520);
	await sample('narrow', 'vs', 375, 540);
	await sample('contrast', 'hc-black', 290, 760);
	await save.press('Enter');
	assert.equal(await panel.isVisible(), false);
	assert.ok(await toggle.evaluate(node => node.matches(':focus')));
	const roster = [['服务端', 0], ['前端', 2], ['测试', 0], ['文档', 1]];
	assert.deepEqual(await saved(), roster);
	await sample('saved', 'vs-dark', 375, 200, false);
	assert.ok(await root.locator('.studio-settings-copy p').evaluate(node => node.clientHeight <= parseFloat(getComputedStyle(node).lineHeight) + 1));
	await toggle.press('Space');
	assert.equal(await roles.first().inputValue(), '服务端');
	assert.equal(await models.nth(1).evaluate(node => node.selectedIndex), 3);
	await roles.nth(1).fill('服务端');
	await save.press('Enter');
	assert.match(await status.innerText(), /唯一/);
	assert.deepEqual(await saved(), roster);
	await roles.nth(1).fill('界面');
	await state.evaluate(s => s.catalog(1));
	assert.equal(await roles.nth(1).inputValue(), '界面');
	assert.equal(await models.first().getAttribute('aria-invalid'), 'true');
	assert.ok(await save.isDisabled());
	await sample('missing', 'vs-dark', 375, 580);
	await state.evaluate(s => s.catalog(0));
	assert.ok(await save.isEnabled());
	await page.keyboard.press('Escape');
	assert.equal(await panel.isVisible(), false);
	assert.deepEqual(await saved(), roster);
	await toggle.press('Enter');
	for (let n = 4; n < 8; ++n) { await add.press('Enter'); }
	assert.equal(await roles.count(), 8);
	assert.ok(await add.isDisabled());
	assert.ok(await roles.last().evaluate(node => node.matches(':focus')));
	await roles.last().fill('运维');
	await models.last().selectOption({ index: 2 });
	await save.press('Enter');
	assert.deepEqual(await saved(), [...roster, ['运维', 1]]);
	await toggle.press('Enter');
	assert.equal(await roles.count(), 5);
	for (let n = 5; n > 0; --n) { await root.locator('.studio-team-remove').last().press('Enter'); }
	assert.equal(await roles.count(), 0);
	assert.equal(await save.innerText(), '清除预设');
	await save.press('Enter');
	assert.deepEqual(await saved(), []);
	await state.evaluate(s => s.catalog(3));
	await toggle.press('Enter');
	assert.ok(await models.first().isDisabled());
	await root.locator('.studio-team-manage').press('Enter');
	assert.deepEqual(await state.evaluate(s => s.commands), ['chat.modelConfiguration.open']);
	await state.evaluate(s => s.restrict(true));
	assert.equal(await panel.isVisible(), false);
	assert.equal(await roles.count(), 0);
	assert.ok(await toggle.isDisabled());
	await state.evaluate(s => s.dispose());
	await state.dispose();
	const workspace = await checkTeamWorkspace(page, output);
	const assignments = await checkTaskPicker(page);
	const submission = await checkSubmission(page);
	const retry = await checkTeamRetry(page);
	assert.deepEqual(failures, []);
	return {
		renderer: 'headless_shell', fixtures: 'in-memory models and workspace, isolated production settings component',
		interactions: ['keyboard', 'rename', 'four assignments', 'recipient summary', 'save and reopen', 'duplicate role', 'missing model',
			'cancel', 'eight-row limit', 'exclude unassigned', 'remove', 'clear', 'empty catalog', 'manage models command', 'access revoked'],
		results, assignments, submission, retry, workspace,
	};
}

if (import.meta.main) {
	const executable = process.argv[2];
	const headless = /^(?:headless_shell|chrome-headless-shell)(?:\.exe)?$/;
	assert.ok(executable && headless.test(path.basename(executable)), 'Pass the path to the headless-only Chromium shell');
	assert.ok(!process.env.PWDEBUG, 'This offline check cannot use an interactive inspector');
	const shell = await fs.realpath(path.resolve(executable));
	assert.ok(headless.test(path.basename(shell)), 'The resolved executable must be a headless-only Chromium shell');
	await fs.mkdir(output, { recursive: true });
	const browser = await chromium.launch({ headless: true, executablePath: shell, args: ['--disable-gpu'] });
	try {
		const context = await browser.newContext({ offline: true });
		await context.route('**/*', route => route.abort());
		const report = await checkTeam(await context.newPage());
		report.composer = await checkTeamComposer(await context.newPage(), output);
		await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
		console.log(report.results.length + ' offline team layouts, ' + report.interactions.length + ' interactions, '
			+ report.assignments.results.length + ' assignment drafts, ' + report.submission.results.length + ' submissions and '
			+ report.retry.results.length + ' retry cases, ' + report.workspace.results.length + ' workspace and '
			+ report.composer.results.length + ' composer checks, ' + report.composer.layouts.length + ' composer layouts and '
			+ report.composer.pauses.length + ' pause scenarios, '
			+ report.composer.memberTasks.length + ' member task layouts, '
			+ report.composer.approvals.length + ' member approval checks passed in ' + output);
	} finally {
		await browser.close();
	}
}

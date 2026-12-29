/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from '../ai-index/desktop.mjs';
import { workbenchFsPath } from './paths.mjs';

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-edit-review-')));
const workspace = path.join(tmp, '示例项目');
const multi = process.argv.includes('--multi-root');
const sibling = path.join(tmp, '另一份 项目');
const project = multi ? path.join(tmp, '同名项目.code-workspace') : workspace;
const profile = path.join(tmp, 'profile');
const evidence = path.resolve(multi ? '.build/ai-edit-review-multi' : '.build/ai-edit-review');
const clean = 'paging.ts';
const dirty = 'preview.ts';
const saving = 'save-in-preview.ts';
const original = 'export const pageSize = 20;\n';
const firstSave = original + 'export const maxPages = 80;\n';
const secondSave = firstSave + 'export const preload = false;\n';
const draft = '// 编辑器中的草稿\n' + original + 'export const preview = true;\n';
const replacement = 'export const pageSize = 30;';
const proposed = value => value.replace(original.trimEnd(), replacement);
const disk = name => fs.readFile(path.join(workspace, name), 'utf8');
const report = { platform: process.platform, arch: process.arch, multi, checks: [], screenshots: [] };
const errors = [];
let app, page, driver;

// Keep service and model references in the renderer. Only the tool inputs
// come from the test, so the normal file checks, review UI and undo run intact.
async function connect() {
	return page.evaluateHandle(async ([folder, original, replacement]) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [
			{ WorkbenchContributionsRegistry }, { ToolExecutor }, { IStudioFileEdits },
			{ IFileService }, { ILogService }, { IDiffStore }, { IAIIndexService }, { IMarkerService },
			{ IWorkspaceContextService }, { IConfigurationService }, { ICommandService }, { IEditorService },
			{ ITextFileService }, { ICodeEditorService }, { EditorOptions }, { URI },
			{ ILanguageFeaturesService },
		] = await Promise.all([
			'workbench/common/contributions', 'platform/ai/browser/toolExecutor', 'platform/ai/browser/studioFileEdits',
			'platform/files/common/files', 'platform/log/common/log', 'workbench/contrib/aiDiffApply/browser/diffStore',
			'platform/ai/browser/aiIndexService', 'platform/markers/common/markers', 'platform/workspace/common/workspace',
			'platform/configuration/common/configuration', 'platform/commands/common/commands',
			'workbench/services/editor/common/editorService', 'workbench/services/textfile/common/textfiles',
			'editor/browser/services/codeEditorService', 'editor/common/config/editorOptions', 'base/common/uri',
			'editor/common/services/languageFeatures',
		].map(module => import(base + module + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => {
			const store = accessor.get(IDiffStore);
			const context = accessor.get(IWorkspaceContextService);
			const edits = accessor.get(IStudioFileEdits);
			const editors = accessor.get(IEditorService);
			const text = accessor.get(ITextFileService);
			const code = accessor.get(ICodeEditorService);
			const commands = accessor.get(ICommandService);
			const language = accessor.get(ILanguageFeaturesService);
			const root = context.getWorkspace().folders.find(f => f.uri.fsPath === folder)?.uri;
			if (!root) { throw new Error('Unexpected workspace'); }
			const resource = file => URI.joinPath(root, file);
			const abort = new AbortController();
			const executor = new ToolExecutor(
				accessor.get(IFileService), accessor.get(ILogService), store, accessor.get(IAIIndexService),
				accessor.get(IMarkerService), context, accessor.get(IConfigurationService), abort.signal,
				undefined, undefined, undefined, async question => question.workspaceTarget ? '乙' : '', undefined, undefined, undefined,
				{ sessionId: 'edit-review', requestId: 'review-turn' }, edits,
			);
			return {
				native: edits.useNative,
				read: file => executor.executeCall('read_file', { path: file }),
				write: (file, content) => executor.executeCall('write_file', { path: file, content }),
				async activate(file) {
					await editors.openEditor({ resource: resource(file), options: { pinned: true } });
				},
				async openDraft({ file, value }) {
					const uri = resource(file);
					await this.activate(file);
					const model = text.files.get(uri).textEditorModel;
					model.pushEditOperations(null, [{ range: model.getFullModelRange(), text: value }], () => null);
					model.pushStackElement();
				},
				editor(file) {
					const uri = resource(file);
					return { value: text.files.get(uri).textEditorModel.getValue(), dirty: text.isDirty(uri) };
				},
				hasEditorFocus: () => editors.activeTextEditorControl?.hasTextFocus(),
				scrollEditor: top => editors.activeTextEditorControl.setScrollTop(top),
				async suggest() {
					const editor = editors.activeTextEditorControl;
					this.list = language.completionProvider.register({ scheme: 'file', language: editor.getModel().getLanguageId(), exclusive: true }, {
						provideCompletionItems: () => ({ suggestions: [{
							label: 'studioCandidate', kind: 1, insertText: '// picked ', range: editor.getSelection(),
						}] }),
					});
					await commands.executeCommand('editor.action.triggerSuggest');
				},
				endSuggest() { this.list.dispose(); },
				start(file, oldText = original.trimEnd(), newText = replacement) {
					this.result = undefined;
					void executor.executeCall('edit_file', { path: file, old_string: oldText, new_string: newText })
						.then(result => { this.result = result; });
				},
				preview() {
					const diff = code.listDiffEditors().find(d => d.getContainerDomNode().closest('dialog.studio-edit-review[open]'));
					return [diff.getOriginalEditor(), diff.getModifiedEditor()].map(editor => ({
						value: editor.getModel().getValue(),
						readOnly: editor.getOption(EditorOptions.readOnly.id),
					}));
				},
				entries: () => store.groups.flatMap(group => group.hunks.map(h => ({
					file: URI.file(h.filePath).path.split('/').pop(), status: h.status,
				}))),
				async undo(file) {
					const group = store.groups.find(g => g.hunks.some(h => h.filePath === resource(file).fsPath && h.status === 'applied'));
					const hunk = group.hunks.find(h => h.filePath === resource(file).fsPath && h.status === 'applied');
					await commands.executeCommand('aiDiff.rejectHunk', group.id, hunk.id);
					await store.whenSaved();
				},
				beginTaskUndo() {
					this.undoFinished = false;
					void commands.executeCommand('aiDiff.undoTask', 'edit-review', 'review-turn').then(() => { this.undoFinished = true; });
				},
				async save(file) {
					await this.activate(file);
					await commands.executeCommand('workbench.action.files.save');
					await store.whenSaved();
				},
				async dispose(files) {
					abort.abort();
					for (const file of files) {
						if (text.isDirty(resource(file))) { await text.revert(resource(file)); }
					}
				},
			};
		});
	}, [workbenchFsPath(workspace), original, replacement]);
}

async function resize(width, height) {
	await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows().find(win => win.isVisible()).setContentSize(w, h), [width, height]);
	await page.waitForFunction(w => Math.abs(innerWidth - w) <= 1, width);
}

async function capture(name) {
	const png = await app.evaluate(async ({ BrowserWindow }) => {
		const win = BrowserWindow.getAllWindows().find(w => w.isVisible());
		return (await win.webContents.capturePage()).toPNG({ scaleFactor: 1 }).toString('base64');
	});
	await fs.writeFile(path.join(evidence, name + '.png'), Buffer.from(png, 'base64'));
	report.screenshots.push(name + '.png');
}

async function read(file, value) {
	const result = await driver.evaluate((d, name) => d.read(name), file);
	assert.equal(result.outcome, 'success', result.text);
	const lines = result.text.split('\n');
	if (multi) { assert.equal(lines.shift(), '乙/' + file); }
	assert.equal(lines.map(line => line.replace(/^\s*\d+\| /, '')).join('\n'), value);
}

async function reviewArchive() {
	if (!multi) { return fs.readFile(path.join(workspace, '.ai-studio', 'diffs.json'), 'utf8'); }
	const storage = path.join(profile, 'User', 'workspaceStorage');
	const archives = (await fs.readdir(storage, { recursive: true })).filter(file => /^studio-review-.*\.json$/.test(path.basename(file)));
	assert.equal(archives.length, 1);
	return fs.readFile(path.join(storage, archives[0]), 'utf8');
}

async function review(file, before, name, isDirty = file === dirty) {
	await page.waitForFunction(d => d.result || document.querySelector('dialog.studio-edit-review[open] .studio-edit-review-accept:enabled'), driver);
	const early = await driver.evaluate(d => d.result);
	assert.equal(early, undefined, 'Tool finished before review: ' + JSON.stringify(early));
	const dialog = page.locator('dialog.studio-edit-review[open]');
	await dialog.locator('.studio-edit-review-diff .monaco-diff-editor:visible').waitFor();
	assert.equal(await dialog.getAttribute('data-layout'), file === clean ? 'split' : 'inline');
	assert.equal(await dialog.getAttribute('data-dirty'), String(isDirty));
	if (!isDirty) { assert.equal(await dialog.getAttribute('data-refreshed'), 'true'); }
	assert.equal(await dialog.locator('.studio-edit-review-name').textContent(), file);
	const location = dialog.locator('.studio-edit-review-path');
	assert.equal(await location.textContent(), (multi ? '乙/' : '示例项目/') + file);
	assert.equal(await location.getAttribute('title'), workbenchFsPath(path.join(workspace, file)));
	assert.match(await dialog.locator('.studio-edit-review-state').textContent(), isDirty ? /未保存/ : /磁盘.*变化/);
	assert.equal(await dialog.locator('.studio-edit-review-accept').textContent(), isDirty ? '仅应用到编辑器' : '确认写入');
	assert.deepEqual(await driver.evaluate(d => d.preview()), [
		{ value: before, readOnly: true }, { value: proposed(before), readOnly: true },
	]);
	await dialog.locator('.studio-edit-review-reject:focus').waitFor();
	assert.ok(await dialog.evaluate(node => [...node.querySelectorAll('button')].every(button => {
		const r = button.getBoundingClientRect();
		return r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
	})), 'Clipped review controls');
	assert.equal(await disk(file), isDirty ? original : before);
	if (isDirty) { await expectDraft(before, file); }
	if (name) { await capture(name); }
}

async function decide(action) {
	const dialog = page.locator('dialog.studio-edit-review[open]');
	// Wait for exactly this dialog to detach, even if the next one has already opened.
	const current = await dialog.elementHandle();
	if (action === 'escape') { await page.keyboard.press('Escape'); }
	else { await dialog.locator('.studio-edit-review-' + action).click(); }
	await current.waitForElementState('hidden');
	await current.dispose();
}

async function changeDuringReview(change) {
	const current = await page.locator('dialog.studio-edit-review[open]').elementHandle();
	try {
		await change();
		// No click on the old approval. A genuine source change must retire it
		// while the tool is still waiting for a new, explicit decision.
		await current.waitForElementState('hidden');
		assert.equal(await driver.evaluate(d => d.result), undefined);
	} finally { await current.dispose(); }
}

async function finish(outcome) {
	await page.waitForFunction(d => d.result, driver);
	const result = await driver.evaluate(d => d.result);
	assert.equal(result.outcome, outcome, result.text);
	assert.equal(await page.locator('dialog.studio-edit-review').count(), 0);
	return result;
}

async function expectDraft(value, file = dirty) {
	assert.deepEqual(await driver.evaluate((d, name) => d.editor(name), file), { value, dirty: true });
	assert.equal(await disk(file), original);
}

async function entries(...statuses) {
	assert.deepEqual(await driver.evaluate(d => d.entries()), statuses.map((status, index) => ({ file: [clean, dirty][index], status })));
}

try {
	await fs.mkdir(evidence, { recursive: true });
	await fs.mkdir(workspace);
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'ai.index.enabled': false,
		'files.autoSave': 'off', 'window.autoDetectColorScheme': false, 'editor.scrollBeyondLastLine': true,
	}));
	for (const file of [clean, dirty, saving]) { await fs.writeFile(path.join(workspace, file), original); }
	if (multi) {
		await fs.mkdir(sibling);
		for (const file of [clean, dirty, saving]) { await fs.writeFile(path.join(sibling, file), original); }
		await fs.writeFile(project, JSON.stringify({ folders: [{ name: '甲', path: sibling }, { name: '乙', path: workspace }] }));
	}
	app = await launchDesktop(project, profile, path.join(tmp, 'extensions'), ['--host-resolver-rules=MAP * ~NOTFOUND']);
	page = await app.firstWindow();
	page.setDefaultTimeout(15000);
	page.on('pageerror', error => errors.push(error.message));
	await page.locator('.studio-welcome h1:visible').waitFor({ timeout: 45000 });
	await resize(1250, 800);
	driver = await connect();
	report.native = await driver.evaluate(d => d.native);
	assert.equal(report.native, ['darwin', 'linux'].includes(process.platform) || process.platform === 'win32' && process.arch === 'x64');
	await read(clean, original);
	await fs.writeFile(path.join(workspace, clean), firstSave);
	const returnFocus = page.locator('.studio-nav-search-toggle');
	await returnFocus.focus();
	await driver.evaluate((d, file) => d.start(file), clean);
	await review(clean, firstSave, 'disk-changed');
	await decide('escape');
	await finish('denied');
	await page.locator('.studio-nav-search-toggle:focus').waitFor();
	assert.equal(await disk(clean), firstSave);
	await entries();
	report.checks.push('Latest disk content, read-only split diff, Escape keeps user save and restores focus');

	await driver.evaluate((d, file) => d.start(file), clean);
	await review(clean, firstSave);
	await changeDuringReview(() => fs.writeFile(path.join(workspace, clean), secondSave));
	await review(clean, secondSave, 'disk-refreshed');
	await entries();
	await decide('accept');
	await finish('success');
	assert.equal(await disk(clean), proposed(secondSave));
	await entries('applied');
	report.checks.push('Second save retires the first preview without an approval click. Only the regenerated proposal is confirmed and preserves both user edits');

	if (await page.locator('.studio-theme-button[data-target-theme=dark]').count()) {
		await page.locator('.studio-theme-button[data-target-theme=dark]').click();
	}
	await page.locator('.monaco-workbench.studio-dark').waitFor();
	await resize(600, 440);
	const firstDraft = '// 第一版草稿\n' + draft;
	await driver.evaluate((d, input) => d.openDraft(input), { file: dirty, value: firstDraft });
	await expectDraft(firstDraft);
	await read(dirty, firstDraft);
	await driver.evaluate((d, file) => d.start(file), dirty);
	await review(dirty, firstDraft);
	await changeDuringReview(() => driver.evaluate((d, input) => d.openDraft(input), { file: dirty, value: draft }));
	await review(dirty, draft, 'draft-dark-600');
	assert.equal(await page.locator('dialog.studio-edit-review[open]').getAttribute('data-refreshed'), 'true');
	await decide('reject');
	await finish('denied');
	await expectDraft(draft);
	await entries('applied');
	report.checks.push('Dark narrow inline diff refreshes automatically after edits to the live draft, reject keeps the new draft dirty and disk unchanged');
	await read(dirty, draft);

	const inline = page.locator('.monaco-editor .studio-inline-review-panel:visible');
	async function showInline(file = dirty) {
		await driver.evaluate((d, name) => d.start(name), file);
		await review(file, draft, undefined, true);
		await decide('inline');
		await inline.waitFor();
		await inline.locator('.studio-inline-accept:enabled').waitFor();
		assert.equal(await inline.locator('pre').textContent(), replacement);
		await expectDraft(draft, file);
	}
	await showInline();
	await page.keyboard.press('Escape');
	await finish('denied');
	await inline.waitFor({ state: 'hidden' });
	await expectDraft(draft);
	await showInline();
	await page.keyboard.press('ArrowRight');
	await finish('denied');
	await inline.waitFor({ state: 'hidden' });
	await expectDraft(draft);
	await entries('applied');
	report.checks.push('Explicit inline preview is non-mutating and expires on Escape or a cursor move');

	await showInline();
	await inline.getByRole('button', { name: '拒绝' }).press('Enter');
	await finish('denied');
	await page.waitForFunction(d => d.hasEditorFocus(), driver);
	await expectDraft(draft);
	report.checks.push('Keyboard rejection from the inline controls restores editor focus without changing the draft');

	const scroll = top => driver.evaluate((d, y) => d.scrollEditor(y), top);
	const clipPreview = async () => {
		const offset = await inline.evaluate(el => el.getBoundingClientRect().top - el.closest('.monaco-editor').getBoundingClientRect().top);
		await scroll(Math.ceil(offset) + 8);
		await inline.locator('.studio-inline-accept:disabled').waitFor();
		assert.ok(await inline.evaluate(el => {
			const bounds = el.closest('.monaco-editor').getBoundingClientRect();
			const button = el.querySelector('.studio-inline-accept').getBoundingClientRect();
			return el.getBoundingClientRect().top < bounds.top && button.top >= bounds.top && button.bottom <= bounds.bottom;
		}), 'Expected the preview to be clipped with its actions still in the viewport');
		assert.equal(await driver.evaluate(d => d.result), undefined);
	};
	await showInline();
	await clipPreview();
	await capture('inline-clipped-600');
	await scroll(0);
	await inline.locator('.studio-inline-accept:enabled').waitFor();
	assert.equal(await driver.evaluate(d => d.result), undefined);
	await clipPreview();
	assert.ok(await driver.evaluate(d => d.hasEditorFocus()));
	await page.keyboard.press('Escape');
	await finish('denied');
	await inline.waitFor({ state: 'hidden' });
	await expectDraft(draft);
	await scroll(0);
	report.checks.push('Clipping the preview disables acceptance without settling it. Scrolling back restores acceptance, and Escape cancels a clipped review');

	await showInline();
	await inline.getByRole('button', { name: '拒绝' }).focus();
	await page.keyboard.press('Escape');
	await finish('denied');
	await inline.waitFor({ state: 'hidden' });
	await page.waitForFunction(d => d.hasEditorFocus(), driver);
	await expectDraft(draft);
	await entries('applied');
	report.checks.push('Escape on a focused inline button dismisses the review and returns focus to the unchanged editor');

	// Save without changing the displayed text or moving the cursor. No click
	// or Tab on the old inline action may be needed to discover this change.
	await driver.evaluate((d, input) => d.openDraft(input), { file: saving, value: draft });
	await read(saving, draft);
	await showInline(saving);
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+s' : 'Control+s');
	await inline.waitFor({ state: 'hidden' });
	await review(saving, draft, 'inline-saved-600', false);
	assert.equal(await page.locator('dialog.studio-edit-review[open] .studio-edit-review-inline').count(), 0);
	await decide('reject');
	await finish('denied');
	assert.equal(await disk(saving), draft);
	assert.deepEqual(await driver.evaluate((d, name) => d.editor(name), saving), { value: draft, dirty: false });
	await entries('applied');
	report.checks.push('Save during inline preview retires the editor-only suggestion without a click. The refreshed disk proposal waits for explicit approval and rejection preserves the manual save');
	await driver.evaluate((d, file) => d.activate(file), dirty);

	await showInline();
	await driver.evaluate(d => d.suggest());
	await page.locator('.suggest-widget:visible').getByText('studioCandidate').first().waitFor();
	await page.keyboard.press('Tab');
	await finish('denied');
	await driver.evaluate(d => d.endSuggest());
	await expectDraft(draft.replace(original, '// picked ' + original));
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
	await expectDraft(draft);
	await entries('applied');
	await read(dirty, draft);
	report.checks.push('Tab chooses the visible completion list over the inline review, invalidating the proposal before it can edit a newer version');

	await showInline();
	await inline.screenshot({ path: path.join(evidence, 'inline-zone.png'), scale: 'css' });
	await capture('inline-draft-600');
	await page.keyboard.press('Tab');
	await inline.waitFor({ state: 'hidden' });
	const applied = await finish('success');
	assert.match(applied.text, /编辑器.*未保存/);
	await expectDraft(proposed(draft));
	await entries('applied', 'applied');
	report.checks.push('Tab accepts the visible range in the matching editor only, leaving the disk file unchanged');

	await driver.evaluate((d, file) => d.undo(file), clean);
	assert.equal(await disk(clean), secondSave);
	await expectDraft(proposed(draft));
	await entries('rejected', 'applied');
	await driver.evaluate((d, file) => d.undo(file), dirty);
	await expectDraft(draft);
	assert.equal(await disk(clean), secondSave);
	await entries('rejected', 'rejected');
	report.checks.push('Individual hunk undo preserves saved edits and unsaved user draft');
	const emoji = '// 草稿 😀\n' + original;
	const newEmoji = emoji.replace('😀', '😃');
	await driver.evaluate((d, input) => d.openDraft(input), { file: dirty, value: emoji });
	await read(dirty, emoji);
	await driver.evaluate((d, file) => d.start(file, '😀', '😃'), dirty);
	await page.locator('dialog.studio-edit-review[open] .studio-edit-review-accept:enabled').waitFor();
	assert.deepEqual(await driver.evaluate(d => d.preview()), [
		{ value: emoji, readOnly: true }, { value: newEmoji, readOnly: true },
	]);
	await decide('accept');
	await finish('success');
	await expectDraft(newEmoji);
	await driver.evaluate((d, file) => d.save(file), dirty);
	assert.equal(await disk(dirty), newEmoji);
	assert.deepEqual(await driver.evaluate((d, file) => d.editor(file), dirty), { value: newEmoji, dirty: false });
	const archive = await reviewArchive();
	assert.doesNotMatch(archive, /草稿|😀|😃/);
	report.checks.push('Adjacent emoji substitution preserves UTF-16, explicit Save writes both edits and review archive excludes draft text');
	// The first successful edit to this document was based on a dirty draft.
	// A subsequent manual save changed the disk, so restore both independently.
	await driver.evaluate(d => d.beginTaskUndo());
	const warning = page.locator('.monaco-dialog-box:visible');
	await warning.getByText(/包含原草稿/).waitFor();
	await capture('task-original-draft');
	await warning.getByText('覆盖并撤销', { exact: true }).click();
	await warning.getByText('本次任务已撤销', { exact: true }).waitFor();
	await warning.getByText('好', { exact: true }).click();
	await page.waitForFunction(d => d.undoFinished, driver);
	await expectDraft(draft);
	assert.equal(await disk(clean), secondSave);
	assert.doesNotMatch(await reviewArchive(), /草稿|😀|😃/);
	report.checks.push('Whole-task restore recovers initial unsaved draft separately from original disk content after a subsequent save');
	const target = 'lib/nested/sample.ts';
	const created = await driver.evaluate((d, input) => d.write(input.target, input.original), { target, original });
	assert.equal(created.outcome, 'success', created.text);
	assert.equal(await disk(target), original);
	await read(target, original);
	report.checks.push('Tool creates a new file in missing directories and reads it back');
	if (report.native) {
		await fs.rename(path.join(workspace, target), path.join(workspace, 'previous.ts'));
		await fs.writeFile(path.join(workspace, target), original);
		const stale = await driver.evaluate((d, file) => d.read(file), target);
		assert.equal(stale.outcome, 'denied');
		assert.ok(!stale.text.includes(original.trim()));
		const overwrite = await driver.evaluate((d, file) => d.write(file, 'agent'), target);
		assert.equal(overwrite.outcome, 'denied');
		assert.equal(await disk(target), original);
		assert.equal(await disk('previous.ts'), original);
		report.checks.push('Same-byte replacement of the target denies stale reads and writes');
	}
	if (multi) {
		for (const file of [clean, dirty, saving]) { assert.equal(await fs.readFile(path.join(sibling, file), 'utf8'), original); }
		await assert.rejects(fs.stat(path.join(sibling, target)), { code: 'ENOENT' });
		for (const root of [workspace, sibling]) { await assert.rejects(fs.stat(path.join(root, '.ai-studio', 'diffs.json')), { code: 'ENOENT' }); }
		report.checks.push('Review names the selected root, both sibling originals stay intact and only the selected project contains the new file');
	}
	assert.deepEqual(errors, []);
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report));
} catch (error) {
	console.error(report, errors, await driver?.evaluate(d => d.result).catch(() => undefined));
	if (page) { await capture('error').catch(() => {}); }
	throw error;
} finally {
	await driver?.evaluate((d, files) => d.dispose(files), [dirty, saving]).catch(() => {});
	await driver?.dispose().catch(() => {});
	await app?.close().catch(() => {});
	await fs.rm(tmp, { recursive: true, force: true });
}

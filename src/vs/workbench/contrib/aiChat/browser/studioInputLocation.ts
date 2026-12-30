/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { hash } from '../../../../base/common/hash.js';
import { DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { equals } from '../../../../base/common/objects.js';
import { isAbsolute } from '../../../../base/common/path.js';
import { extUriBiasedIgnorePathCase, isEqualOrParent } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { Range, type IRange } from '../../../../editor/common/core/range.js';
import { isLocation } from '../../../../editor/common/languages.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { localize } from '../../../../nls.js';
import { localRuleDocumentsMatch, reviewLocalRules } from '../../../../platform/ai/browser/localRuleReview.js';
import { inspectProjectConfig, reviewProjectSettings } from '../../../../platform/ai/browser/projectSettingsReview.js';
import { reviewProjectTemplate, templateDocumentMatches, type TemplateState } from '../../../../platform/ai/browser/projectTemplateReview.js';
import { gitInputRevealRange } from '../../../../platform/ai/common/gitInputReveal.js';
import { inputModelIdentity, type InputRecord, type InputSource, readInputRecord, snippetFingerprint } from '../../../../platform/ai/common/inputRecord.js';
import { localRuleLimits, localRuleRange, localRuleVersion, matchesLocalRuleScope } from '../../../../platform/ai/common/localRuleInput.js';
import { projectConfigPath } from '../../../../platform/ai/common/projectConfiguration.js';
import { isSensitiveFile } from '../../../../platform/ai/common/sensitiveFiles.js';
import { localRuleBinding, projectSettingsBinding, projectTemplateBinding, submittedGitContext, submittedGitInputs } from '../../../../platform/ai/common/startReview.js';
import { getToolRule } from '../../../../platform/ai/common/toolPermissions.js';
import { baselineFailureMessage } from '../../../../platform/ai/common/turnBaseline.js';
import { explicitWorkspacePaths } from '../../../../platform/ai/common/workspaceTargets.js';
import { normalizeFileRealpath } from '../../../../platform/ai/common/physicalFile.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { FileOperationResult, IFileService, toFileOperationResult } from '../../../../platform/files/common/files.js';
import { IInstantiationService, type ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IWorkingCopyService } from '../../../services/workingCopy/common/workingCopyService.js';
import type { IStudioSessionSource } from '../../chat/common/attachments/studioSessionExcerpt.js';
import { IChatService } from '../../chat/common/chatService/chatService.js';
import type { IChatRequestModel } from '../../chat/common/model/chatModel.js';
import { LocalChatSessionUri } from '../../chat/common/model/chatUri.js';
import { getPromptText } from '../../chat/common/requestParser/chatParserTypes.js';
import { studioForkTurns } from '../../chat/common/model/studioSessionBranches.js';
import { gitContextDocumentsMatch, gitInputAttachmentsMatch, gitInputTextMatches, reviewGitSources } from './studioGitInputs.js';
import { checkQuestion } from './studioQuestion.js';
import { watchSessionInputs } from './studioSessionInputs.js';
import { captureTurnBaseline, watchTurnReadAccess } from './studioTurnBaseline.js';

/** Install before the first asynchronous step, whether the turn is picked
 * from history or already selected in the inspector. */
export function watchTurnSession(accessor: ServicesAccessor, resource: URI, lifetime: DisposableStore): void {
	const key = resource.toString();
	lifetime.add(accessor.get(IChatService).onDidDisposeSession(event => {
		if (event.sessionResources.some(uri => uri.toString() === key)) { lifetime.dispose(); }
	}));
	lifetime.add(accessor.get(IWorkspaceContextService).onDidChangeWorkspaceFolders(() => lifetime.dispose()));
	lifetime.add(accessor.get(IWorkspaceTrustManagementService).onDidChangeTrust(() => lifetime.dispose()));
}

/** Validate the native references of the selected turn before using any
 * saved version. A receipt is evidence, never a path or a permission grant. */
export async function referencesMatch(root: URI, request: IChatRequestModel, record: InputRecord): Promise<boolean> {
	const [attachments, documents] = await Promise.all([
		gitInputAttachmentsMatch(root, record, request.variableData.variables),
		gitContextDocumentsMatch(root, record, request.response?.usedContext?.documents),
	]);
	return attachments && documents;
}

/** Scope is restricted to the checked question and its original, accepted attachments. */
export function directoryRuleTargets(root: URI, name: string, request: IChatRequestModel, record: InputRecord): URI[] {
	const paths = explicitWorkspacePaths(getPromptText(request.message).message, { root: root.fsPath, name });
	const candidates = paths.map(path => URI.file(path));
	for (const source of record.sources) {
		if (source.variable === undefined || source.treatment === 'omitted' || source.root !== hash(root.toString())
			|| !['file', 'selection', 'image'].includes(source.kind)) { continue; }
		const entry = request.variableData.variables[source.variable];
		if (!entry || source.identity !== hash(entry.id)) { continue; }
		const value = entry.value;
		const uri = URI.isUri(value) ? value : isLocation(value) ? value.uri : typeof value === 'string' && isAbsolute(value) ? URI.file(value) : undefined;
		if (uri && source.resource === hash(uri.toString())) { candidates.push(uri); }
	}
	return candidates;
}

type LocationResult = { selection: IRange | undefined; warning?: never } | { warning: string } | undefined;
const denied = localize('studio.location.denied', '没有项目文件的读取权限。恢复权限后可重试。');
const missing = localize('studio.location.missing', '找不到来源文件，可能已移动或删除。');

/** Older records and untracked sources have no Git proof. Keep their original
 * etag, live model or snippet checks. Never fall back here for a failed proof. */
async function originalLocation(accessor: ServicesAccessor, uri: URI, root: URI, source: InputSource, selection: IRange | undefined,
	lifetime: DisposableStore): Promise<LocationResult> {
	const files = accessor.get(IFileService);
	const resolver = accessor.get(ITextModelService);
	const models = accessor.get(IModelService);
	const copies = accessor.get(IWorkingCopyService);
	const [real, folder] = await Promise.all([files.realpath(uri), files.realpath(root)]);
	if (!real || !folder) { return { warning: missing }; }
	const resolved = normalizeFileRealpath(real);
	const base = normalizeFileRealpath(folder);
	if (lifetime.isDisposed || !resolved || !base || resolved.scheme !== 'file' || isSensitiveFile(resolved.fsPath) || !isEqualOrParent(resolved, base)) { return; }
	if (source.kind === 'retrieval') {
		if (source.snippet === undefined || !selection || (await files.stat(real)).size > 4 * 1024 * 1024 || lifetime.isDisposed) { return; }
		const ref = await resolver.createModelReference(uri);
		if (lifetime.isDisposed) { ref.dispose(); return; }
		const model = lifetime.add(ref).object.textEditorModel;
		if (!Range.equalsRange(model.validateRange(selection), selection) || model.getLineMaxColumn(selection.endLineNumber) !== selection.endColumn
			|| snippetFingerprint(uri, model.getValueInRange(selection)) !== source.snippet) { return; }
	} else if (source.version !== undefined) {
		const model = models.getModel(uri);
		if (!model || inputModelIdentity(model.id) !== source.model || model.getVersionId() !== source.version) { return; }
	} else {
		if (source.disk === undefined) { return; }
		const stat = await files.stat(real);
		if (!stat.isFile || !stat.etag || source.disk !== hash([real.toString(), stat.etag])
			|| copies.isDirty(uri) || copies.isDirty(real)) { return; }
	}
	return { selection };
}

/** A reopened editor has a different model id. Check the original references,
 * the complete file version and the text covered by the successful request.
 * Keep the verified model alive until the caller finishes opening the editor. */
export async function checkInspectorDocument(accessor: ServicesAccessor, request: IChatRequestModel, record: InputRecord,
	source: InputSource, uri: URI, originalRange: IRange | undefined, lifetime: DisposableStore, plainText: IStudioSessionSource['plainText']): Promise<LocationResult> {
	const resource = request.session.sessionResource;
	const chat = accessor.get(IChatService);
	const model = chat.getSession(resource);
	const workspace = accessor.get(IWorkspaceContextService);
	const projectFolder = workspace.getWorkspaceFolder(uri);
	const root = projectFolder?.uri;
	if (!model || !model.getRequests().includes(request) || chat.isLocalSessionDeleted?.(resource)
		|| source.pdf || !record.sources.includes(source) || uri.scheme !== 'file' || isSensitiveFile(uri.fsPath)
		|| !root || root.scheme !== 'file' || hash(root.toString()) !== source.root) { return; }
	const configuration = accessor.get(IConfigurationService);
	const trust = accessor.get(IWorkspaceTrustManagementService);
	if (!trust.isWorkspaceTrusted()) { return { warning: baselineFailureMessage('untrusted') }; }
	if (getToolRule(configuration, 'read_file') === 'deny') { return { warning: denied }; }
	const copies = accessor.get(IWorkingCopyService);
	const files = accessor.get(IFileService);
	// A single rule link depends on the original ordered group. Pin it before
	// any await so losing a receipt can never reactivate the older etag path.
	const directory = source.kind === 'rules' && (record.localRules || record.projectSettings || record.projectTemplate)
		? URI.joinPath(root, '.ai-studio/rules') : undefined;
	const local = !!directory && isEqualOrParent(uri, directory);
	if (local !== !!record.localRules?.versions.some(item => record.sources[item.source] === source)) { return; }
	const rules = local ? localRuleBinding(record) : undefined;
	const rule = rules?.entries.find(item => record.sources[item.source] === source);
	const config = local ? URI.joinPath(root, projectConfigPath) : undefined;
	const provider = local ? files.getProvider('file') : undefined;
	const settings = local ? projectSettingsBinding(record) : undefined;
	const ruleTemplate = local ? projectTemplateBinding(record) : undefined;
	if (local && (!rule || !originalRange || (record.projectSettings && !settings) || (record.projectTemplate && !ruleTemplate))) { return; }
	watchTurnSession(accessor, resource, lifetime);
	lifetime.add(model.onDidDispose(() => lifetime.dispose()));
	lifetime.add(model.onDidChange(event => {
		if (event.kind === 'removeRequest' || event.kind === 'setHidden') { lifetime.dispose(); }
	}));
	lifetime.add(watchTurnReadAccess(configuration, () => lifetime.dispose()));
	lifetime.add(files.onDidFilesChange(event => {
		if (event.affects(local ? directory : uri) || (config && event.affects(config))) { lifetime.dispose(); }
	}));
	lifetime.add(copies.onDidChangeDirty(copy => {
		if ((local ? isEqualOrParent(copy.resource, directory) : copy.resource.toString() === uri.toString())
			|| (config && extUriBiasedIgnorePathCase.isEqual(copy.resource, config))) { lifetime.dispose(); }
	}));

	const instantiation = accessor.get(IInstantiationService);
	const resolver = accessor.get(ITextModelService);
	// Pin the receipt before any await. Losing the coordinates must not turn a
	// verified cursor action into an ordinary file open or a legacy fallback.
	const cursor = record.gitContext?.versions.find(entry => record.sources[entry.source] === source)?.query.cursor;
	const point = cursor && new Range(...cursor, ...cursor);
	const proof = (point || rules) && reviewGitSources(record);
	const questionCheck = checkQuestion(request, record);
	let revoked: string | undefined;
	const sessions = await watchSessionInputs(chat, request, record, lifetime, reason => {
		revoked = reason;
		lifetime.dispose();
	}, plainText);
	const warning = revoked ?? sessions?.warning();
	if (warning || lifetime.isDisposed) { return warning ? { warning } : undefined; }
	const verifyQuestion = await questionCheck;
	const rulesCurrent = () => {
		const { folders } = workspace.getWorkspace();
		return rules && rule && directory && config && record.sources[rule.source] === source && equals(rules, localRuleBinding(record))
			&& provider && files.getProvider('file') === provider
			&& !copies.isDirty(config) && equals(settings, projectSettingsBinding(record)) && equals(ruleTemplate, projectTemplateBinding(record))
			&& (!ruleTemplate || templateDocumentMatches(ruleTemplate, root, request.response?.usedContext?.documents))
			&& localRuleDocumentsMatch(rules, root, request.response?.usedContext?.documents)
			&& folders.length === 1 && folders[0].uri.toString() === root.toString() && folders[0].uri.fsPath === root.fsPath
			&& !copies.dirtyWorkingCopies.some(copy => isEqualOrParent(copy.resource, directory));
	};
	const stopped = () => {
		const reason = revoked ?? sessions?.warning();
		if (reason) { return { warning: reason }; }
		if (verifyQuestion && verifyQuestion() !== 'same') {
			return { warning: localize('studio.location.question', '无法确认原提问，已停止定位。') };
		}
		if (point || rules) {
			const document = source.document === undefined ? undefined : request.response?.usedContext?.documents[source.document];
			const live = readInputRecord(request.response?.result?.metadata?.studioInput, resource.toString(), request.id);
			if (!verifyQuestion || live !== record || !proof?.current(live) || !record.sources.includes(source)
				|| !document || document.version !== (source.version ?? 0)
				|| !URI.isUri(document.uri) || document.uri.toString() !== uri.toString() || document.uri.fsPath !== uri.fsPath
				|| document.ranges.length !== 1 || !Range.equalsRange(document.ranges[0], originalRange)
				|| (point && !Range.equalsRange(point, originalRange))
				|| !model.getRequests().includes(request) || model !== chat.getSession(resource) || chat.isLocalSessionDeleted?.(resource)
				|| !trust.isWorkspaceTrusted() || getToolRule(configuration, 'read_file') === 'deny' || copies.isDirty(uri)
				|| (rules && !rulesCurrent())) {
				if (rules) { return { warning: localize('studio.location.rules', '无法核对原规则，已停止定位。') }; }
				return { warning: localize('studio.location.cursor', '无法核对原光标位置，已停止定位。') };
			}
		}
		return undefined;
	};
	const failure = stopped();
	if (failure || lifetime.isDisposed) { return failure; }
	const explicit = source.variable !== undefined;
	const template = record.projectTemplate && record.sources[record.projectTemplate.source] === source;
	const recorded = explicit ? record.gitInputs?.versions.some(item => item.variable === source.variable)
		: local || template || record.gitContext?.versions.some(item => record.sources[item.source] === source);
	if (!recorded) {
		const result = await instantiation.invokeFunction(originalLocation, uri, root, source, originalRange, lifetime).catch(error => {
			const failure = toFileOperationResult(error);
			if (failure === FileOperationResult.FILE_NOT_FOUND) { return { warning: missing }; }
			if (failure === FileOperationResult.FILE_PERMISSION_DENIED) { return { warning: denied }; }
			return { warning: localize('studio.location.unreadable', '来源文件不可用，请检查文件位置和读取权限。') };
		});
		return stopped() ?? result;
	}
	const entry = explicit ? submittedGitInputs(record).find(item => item.variable === source.variable)
		: submittedGitContext(record).find(item => record.sources[item.source] === source);
	if ((!entry && !template && !rules) || !!entry?.query.cursor !== !!point || !record.baseline?.ok || explicit === (source.document !== undefined)
		|| workspace.getWorkspace().folders.length !== 1 || !LocalChatSessionUri.isLocalSession(resource)
		|| !studioForkTurns(model).some(turn => turn.id === request.id)) { return; }
	const value = source.variable === undefined ? undefined : request.variableData.variables[source.variable]?.value;
	const target = source.document !== undefined ? request.response?.usedContext?.documents[source.document]?.uri
		: URI.isUri(value) ? value : isLocation(value) ? value.uri : undefined;
	if (!target || target.toString() !== uri.toString()) { return; }
	const cancellation = new CancellationTokenSource();
	lifetime.add(toDisposable(() => cancellation.dispose(true)));
	const binding = template ? projectTemplateBinding(record) : undefined;
	const validTemplate = () => !!binding && !lifetime.isDisposed && verifyQuestion?.() === 'same' && !stopped() && !copies.isDirty(uri)
		&& getToolRule(configuration, 'read_file') !== 'deny' && model === chat.getSession(resource) && !chat.isLocalSessionDeleted?.(resource)
		&& equals(binding, projectTemplateBinding(readInputRecord(request.response?.result?.metadata?.studioInput, resource.toString(), request.id)))
		&& templateDocumentMatches(binding, root, request.response?.usedContext?.documents);
	if (template && !validTemplate()) { return; }
	if (rules && !await matchesLocalRuleScope(rules, request.response?.usedContext?.documents, root)) { return; }
	const matches = await referencesMatch(root, request, record);
	const beforeRead = stopped();
	if (!matches || lifetime.isDisposed || beforeRead) { return beforeRead; }
	const current = await instantiation.invokeFunction(captureTurnBaseline, cancellation.token, entry ? [entry.query] : [], record.baseline.repository);
	const afterRead = stopped();
	if (lifetime.isDisposed || !current.baseline || afterRead) { return afterRead; }
	if (!current.baseline.ok) { return { warning: baselineFailureMessage(current.baseline.reason) }; }
	if (current.baseline.repository !== record.baseline.repository || copies.isDirty(uri)) { return; }
	if (rules && rule) {
		const valid = () => !lifetime.isDisposed && !stopped();
		// A settings receipt and a template each cover the complete file.
		// For older rule groups only probe for absence, never open a new config.
		let policy: TemplateState = 'unavailable';
		if (settings) {
			policy = await reviewProjectSettings(settings, files, projectFolder, cancellation.token, valid, true);
		} else if (ruleTemplate) {
			policy = await reviewProjectTemplate(ruleTemplate, files, projectFolder, cancellation.token, valid, true);
		} else if (record.project?.version !== 1 && await inspectProjectConfig(files, root, valid) === 'absent') {
			policy = 'same';
		}
		if (!valid()) { return stopped(); }
		if (policy !== 'same') {
			return { warning: policy === 'different' ? localize('studio.location.rulesConfigChanged', '项目配置已变化，无法定位原规则。')
				: localize('studio.location.rulesConfigUnavailable', '无法核对项目配置或读取权限，已停止定位规则。') };
		}
		const state = await reviewLocalRules(rules, root, request.response?.usedContext?.documents, files, cancellation.token, valid);
		if (!valid()) { return stopped(); }
		if (state !== 'same') {
			return { warning: state === 'different' ? localize('studio.location.ruleChanged', '项目中的本地规则已变化，无法定位原内容。')
				: localize('studio.location.ruleUnavailable', '无法读取完整的本地规则，请检查文件和权限。') };
		}
		const reference = await resolver.createModelReference(uri);
		if (lifetime.isDisposed) { reference.dispose(); return; }
		const text = lifetime.add(reference).object.textEditorModel;
		if (!valid() || text.isDisposed() || text.uri.toString() !== uri.toString() || text.uri.fsPath !== uri.fsPath
			|| text.getValueLength(undefined, true) > localRuleLimits.bytes) { return; }
		const revision = text.getVersionId();
		// The version covers the BOM and padding. Only the exact submitted
		// range is selected, even when the model was recreated after restart.
		const raw = text.getValue(undefined, true);
		const selection = Range.lift(localRuleRange(raw));
		if (!raw.isWellFormed() || !Range.equalsRange(selection, originalRange) || !Range.equalsRange(text.validateRange(selection), selection)) { return; }
		const version = await localRuleVersion(rules.repository, rules.question, rule.source, uri, VSBuffer.fromString(raw));
		if (version !== rule.version || !valid() || text.isDisposed() || text.getVersionId() !== revision) { return; }
		return { selection };
	}
	if (binding) {
		const folder = workspace.getWorkspaceFolder(uri);
		if (!folder || !validTemplate()) { return; }
		const state = await reviewProjectTemplate(binding, files, folder, cancellation.token, validTemplate);
		if (!validTemplate()) { return stopped(); }
		if (state !== 'same') {
			return { warning: state === 'different' ? localize('studio.location.templateChanged', '项目配置已变化，无法定位原模板。')
				: localize('studio.location.templateUnavailable', '项目提示模板不可用，请检查项目配置。') };
		}
		// The saved 1:1 placeholder identifies the file, not a selection.
		return { selection: undefined };
	}
	if (!entry) { return; }
	const match = current.matches[0];
	if (!match) { return { warning: localize('studio.location.unavailable', '无法读取原文件或选区，请核对来源。') }; }
	if (match.version !== entry.version) {
		return explicit ? { warning: localize('studio.location.modified', '文件版本已变化，请重新选择资料。') } : undefined;
	}
	const reference = await resolver.createModelReference(uri);
	if (lifetime.isDisposed) { reference.dispose(); return stopped(); }
	const text = lifetime.add(reference).object.textEditorModel;
	const { query } = entry;
	if (point && (stopped() || text.isDisposed() || text.uri.toString() !== uri.toString() || text.uri.fsPath !== uri.fsPath)) { return; }
	const range = point ?? (query.range ? new Range(...query.range) : text.getFullModelRange());
	if (!Range.equalsRange(text.validateRange(range), range)) { return; }
	const version = text.getVersionId();
	let selection = point ?? (query.range ? range : undefined);
	if (query.prefixBytes !== undefined) {
		const sent = gitInputRevealRange(query, text.getValueInRange(range));
		if (!sent) { return; }
		selection = new Range(...sent);
		if (!Range.equalsRange(text.validateRange(selection), selection)) { return; }
	}
	// A cursor carried no text. Its host binding covers the full saved file,
	// while the editor must reveal only the original zero-width position.
	const same = await gitInputTextMatches(match, point ? text.getValue() : text.getValueInRange(selection ?? range));
	const invalid = stopped();
	if (!same || lifetime.isDisposed || invalid || text.isDisposed()
		|| text.getVersionId() !== version || copies.isDirty(uri) || model !== chat.getSession(resource) || chat.isLocalSessionDeleted?.(resource)) { return invalid; }
	return { selection };
}

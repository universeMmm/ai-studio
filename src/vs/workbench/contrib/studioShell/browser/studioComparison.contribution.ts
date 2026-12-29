/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { MutableDisposable } from '../../../../base/common/lifecycle.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { pagingComparison, pagingScenario, type PagingScenario } from '../../../../platform/ai/common/pagingComparison.js';
import { type IEditorOptions } from '../../../../platform/editor/common/editor.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IInstantiationService, type ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../browser/editor.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { EditorExtensions, EditorInputCapabilities, type IEditorOpenContext, type IUntypedEditorInput } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { type IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { StudioComparisonView, type ComparisonDocument, type ComparisonViewState } from './studioComparisonView.js';

const paneId = 'workbench.editor.studioComparison';
const title = localize('studio.comparison.title', '方案对比');
const scenarios: readonly [PagingScenario, string][] = [
	['verified', '相同检查'], ['testsChanged', '修改了测试'], ['differentEnvironment', '环境不同'],
	['notRun', '未运行复验'], ['editedAfterCheck', '复验后又编辑'], ['targetUnavailable', '原文件已替换'],
];

const example: ComparisonDocument = {
	caseFile: 'paging',
	title: '修复分页边界',
	caption: '离线案例 v' + pagingComparison.version + ' · 只读',
	description: pagingComparison.description,
	question: pagingComparison.question,
	command: pagingComparison.command,
	cases: pagingComparison.cases,
	output: pagingComparison.output,
	options: scenarios.map(([, label]) => label),
	read(index) {
		const kind = scenarios[index]?.[0] ?? 'verified';
		const { file, before, after, testChange } = pagingComparison;
		return {
			pair: pagingScenario(kind),
			snapshots: [
				{ path: file, before, after },
				...(kind === 'testsChanged' ? [{ path: testChange.file, before: testChange.before, after: { A: testChange.before, B: testChange.after } }] : []),
			],
		};
	},
};

// No serializer or disk-backed editor resource. The view may contain code
// authorized only for the lifetime of its source.
export class ComparisonInput extends EditorInput {
	readonly resource = undefined;
	viewState?: ComparisonViewState;
	constructor(readonly document: ComparisonDocument) {
		super();
		if (document.live) { this._register(document.live); }
	}
	override get typeId(): string { return 'workbench.input.studioComparison'; }
	override get capabilities(): EditorInputCapabilities {
		return super.capabilities | EditorInputCapabilities.Readonly | EditorInputCapabilities.Singleton;
	}
	override getName(): string { return title; }
	override getIcon() { return Codicon.gitCompare; }
	override matches(other: EditorInput | IUntypedEditorInput): boolean {
		return super.matches(other) || other instanceof ComparisonInput && other.document === this.document;
	}
	override async resolve(): Promise<null> { return null; }
}

class ComparisonEditor extends EditorPane {
	private readonly view = this._register(new MutableDisposable<StudioComparisonView>());
	private host!: HTMLElement;
	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetry: ITelemetryService,
		@IThemeService theme: IThemeService,
		@IStorageService storage: IStorageService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
	) {
		super(paneId, group, telemetry, theme, storage);
	}

	protected override createEditor(parent: HTMLElement): void {
		this.host = dom.append(parent, dom.$('.studio-comparison'));
	}

	override async setInput(input: ComparisonInput, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		const same = this.input === input;
		await super.setInput(input, options, context, token);
		if (token.isCancellationRequested || this.input !== input || same && this.view.value) { return; }
		this.view.clear();
		this.view.value = this.instantiation.createInstance(StudioComparisonView, this.host, input.document, input.viewState, () => {
			if (this.input === input) { void this.group.closeEditor(input); }
		}, async result => {
			if (this.input !== input) { throw new Error('Comparison closed'); }
			const next = new ComparisonInput(result);
			try {
				if (!await this.group.openEditor(next, { pinned: true })) { throw new Error('Cannot open comparison'); }
			} catch (error) { next.dispose(); throw error; }
		});
	}

	override clearInput(): void {
		if (this.input instanceof ComparisonInput && this.view.value) {
			this.input.viewState = this.view.value.getViewState();
		}
		this.view.clear();
		super.clearInput();
	}

	override layout(dimension: dom.Dimension): void { dom.size(this.host, dimension.width, dimension.height); }
	override focus(): void { super.focus(); this.view.value?.focus(); }
}

Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(ComparisonEditor, paneId, title), [new SyncDescriptor(ComparisonInput)],
);

registerAction2(class extends Action2 {
	constructor() {
		super({ id: 'aiStudio.comparison.example', title: localize2('studio.comparison.example', 'AI Studio：查看离线方案对比'), f1: true });
	}
	override async run(accessor: ServicesAccessor): Promise<void> {
		const editors = accessor.get(IEditorService);
		const existing = editors.editors.find(input => input instanceof ComparisonInput && input.document === example);
		await editors.openEditor(existing ?? new ComparisonInput(example), { pinned: true });
	}
});

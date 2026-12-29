/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import '../media/studioTeamMode.css';
import * as dom from '../../../../../../base/browser/dom.js';
import { renderIcon } from '../../../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../../../base/common/codicons.js';
import type { Event } from '../../../../../../base/common/event.js';
import { Disposable, toDisposable } from '../../../../../../base/common/lifecycle.js';
import type { URI } from '../../../../../../base/common/uri.js';
import { localize } from '../../../../../../nls.js';
import type { studioTeamMode } from '../../../common/studioTeamMode.js';

export class StudioTeamModeToggle extends Disposable {
	constructor(
		host: HTMLElement,
		mode: ReturnType<typeof studioTeamMode>,
		resource: () => URI | undefined,
		onDidChangeSession: Event<unknown>,
	) {
		super();
		const label = localize('studio.teamMode', "团队模式");
		const button = dom.append(host, dom.$<HTMLButtonElement>('button.studio-team-mode', { type: 'button', 'aria-label': label }));
		this._register(toDisposable(() => button.remove()));
		dom.append(button, renderIcon(Codicon.organization)).setAttribute('aria-hidden', 'true');
		dom.append(button, dom.$('span.studio-team-mode-label')).textContent = label;
		const count = dom.append(button, dom.$('span.studio-team-mode-count'));
		const update = () => {
			const session = resource();
			const { enabled, available, names, restricted } = mode.read(session);
			// Save space for the connection picker on a first, unconfigured
			// conversation. One configured model still exposes the eligibility hint.
			button.hidden = !session || (!enabled && !restricted && names.length === 0);
			button.disabled = !enabled && !available;
			button.setAttribute('aria-pressed', String(enabled));
			count.textContent = String(names.length);
			const state = !available ? localize('studio.teamMode.disabled', "不可用")
				: enabled ? localize('studio.teamMode.on', "已开启") : localize('studio.teamMode.off', "已关闭");
			const members = localize('studio.teamMode.members', "{0} 个工作区模型", names.length);
			const roster = names.length ? members + ' · ' + names.join('、') : members;
			const hint = available
				? localize('studio.teamMode.hint', "仅对本会话生效，开启时不会发送请求。\n只写目标，让当前模型自动分工。也可点名派工，用“你”指代当前模型。\n每个成员可再开一层同模型子代理，并行调研，修改和测试按序审批。\n成员和子代理共享已获准加载的全局规则、项目规则、会话规则和本轮共同规则。\n各模型服务可收到这些规则、任务、项目上下文和暂停后的补充。")
				: localize('studio.teamMode.unavailable', "请打开受信任的工作区，确保至少有 2 个可用模型。\n可在“管理模型”中添加连接，在“设置 → 项目 → 工作区模型”中检查失效的连接。");
			button.title = [label + ' · ' + state, roster, hint].join('\n');
			button.setAttribute('aria-description', [roster, hint].join('\n'));
		};
		update();
		this._register(mode.onDidChange(update));
		this._register(onDidChangeSession(update));

		// Let the native button synthesize one click for Enter or Space without
		// running the composer's keybinding. Only pointer clicks bubble to the
		// toolbar's listener that returns focus to the input editor.
		for (const type of ['keydown', 'keyup']) {
			this._register(dom.addDisposableListener(button, type, (event: KeyboardEvent) => {
				if (event.key === 'Enter' || event.key === ' ') {
					event.stopPropagation();
					if (event.repeat) { event.preventDefault(); }
				}
			}));
		}
		this._register(dom.addDisposableListener(button, 'click', event => {
			if (!event.detail) { event.stopPropagation(); }
			const session = resource();
			if (event.isTrusted && session && !button.disabled) {
				mode.toggle(session);
			}
		}));
	}
}

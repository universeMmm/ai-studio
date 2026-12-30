/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { draftTasks } from './helpers/teamDraft.js';
import { fileRuleTeams } from './helpers/teamFileRules.js';
import { skillResearch } from './helpers/teamSkill.js';
import { gitVerification } from './helpers/teamVerification.js';
import { gitResearch, isolatedTasks } from './helpers/teamWorktree.js';
import { exerciseTeamProject, scenarios } from './teamProjectFixture.js';

suite('Two loopback providers, real native edits and sandboxed project checks', () => {
	for (const scenario of [...scenarios, ...draftTasks]) {
		test(scenario, async () => { await exerciseTeamProject(scenario); });
	}
	for (const scenario of [...isolatedTasks, gitResearch, gitVerification, ...skillResearch, ...fileRuleTeams] as const) {
		test(scenario, async function () {
			// The worktree grant and local Git fingerprint use the macOS/Linux host.
			if (!['darwin', 'linux'].includes(process.platform)) { this.skip(); }
			await exerciseTeamProject(scenario);
		});
	}
});

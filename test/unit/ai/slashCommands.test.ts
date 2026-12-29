/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { ExpectedError } from '../../../src/vs/base/common/errors.js';
import { aiConfigurationNode } from '../../../src/vs/platform/ai/common/aiConfiguration.js';
import { parseProjectConfiguration } from '../../../src/vs/platform/ai/common/projectConfiguration.js';
import { expandSlashCommand, readSlashCommands, validateSlashArguments, type SlashCommandDefinition } from '../../../src/vs/platform/ai/common/slashCommands.js';
import { ConfigurationScope } from '../../../src/vs/platform/configuration/common/configurationRegistry.js';

suite('Custom slash command settings', () => {
	const project = (slashCommands: unknown) => parseProjectConfiguration(JSON.stringify({ version: 1, disabledTools: ['write_file'], slashCommands }));

	test('personal and project definitions are immutable snapshots with identical rules and independent values', () => {
		const schema = aiConfigurationNode.properties!['ai.slashCommands'];
		assert.equal(schema.scope, ConfigurationScope.MACHINE);
		assert.ok(schema.additionalProperties && typeof schema.additionalProperties === 'object');
		assert.deepEqual(schema.additionalProperties.required, ['prompt']);
		assert.equal(schema.additionalProperties.additionalProperties, false);
		assert.deepEqual(schema.additionalProperties.properties!.arguments.enum, ['raw', 'split']);
		const name = '查阅.src_2-alpha';
		const settings = { [name]: { prompt: '  查看 $1\n', arguments: 'split', description: '检查源码' }, ['x'.repeat(64)]: { prompt: 'Done.' } };
		const user = readSlashCommands(settings);
		const config = project({ [name]: { prompt: 'Project $ARGUMENTS' } });
		assert.deepEqual(Object.keys(user), Object.keys(settings));
		assert.deepEqual(user[name], settings[name]);
		assert.deepEqual(config.slashCommands?.[name], { prompt: 'Project $ARGUMENTS' });
		assert.deepEqual(config.disabledTools, ['write_file']);
		assert.ok(Object.isFrozen(user) && Object.isFrozen(user[name]));
		assert.ok(Object.isFrozen(config.slashCommands) && Object.isFrozen(config.slashCommands?.[name]));
		settings[name].prompt = 'changed';
		assert.equal(user[name].prompt, '  查看 $1\n');
		assert.equal(Object.getPrototypeOf(user), null);
	});

	test('invalid settings never shadow valid user commands and invalidate the whole project document', () => {
		const prompt = { prompt: 'private-marker' };
		const invalid = [
			null, 'private-marker', 1, [], { check: [] }, { check: null }, { check: { description: 'missing prompt' } },
			...['', '/review', 'project:review', 'a b', 'a\u202eb', 'x'.repeat(65), '__proto__', 'prototype', 'constructor'].map(name => ({ [name]: prompt })),
			...[42, '\t\n ', 'a\0b', 'x'.repeat(16_385)].map(prompt => ({ check: { prompt } })),
			...[{}, null, 'a\nb', 'a\u202eb', 'x'.repeat(257)].map(description => ({ check: { ...prompt, description } })),
			...[true, '', 'words', null].map(mode => ({ check: { ...prompt, arguments: mode } })),
			{ check: { ...prompt, run: 'private-marker' } }, { check: { ...prompt, disabledTools: [] } },
		];
		for (const item of invalid) {
			assert.throws(() => project(item), error => error instanceof ExpectedError && !error.message.includes('private-marker'));
			assert.deepEqual(Object.keys(readSlashCommands(item)), []);
			if (item && typeof item === 'object') { assert.deepEqual(Object.keys(readSlashCommands({ ...item, valid: prompt })), ['valid']); }
		}
		assert.deepEqual(Object.keys(readSlashCommands({ check: Object.create(prompt) })), []);
	});

	test('duplicate names and escaped duplicate definition keys cannot overwrite earlier project values', () => {
		for (const body of [
			'"check":{"prompt":"one"},"ch\\u0065ck":{"prompt":"two"}',
			'"check":{"prompt":"one","pro\\u006dpt":"two"}',
			'"check":{"prompt":"one","arguments":"raw","arguments":"split"}',
		]) {
			assert.throws(() => parseProjectConfiguration('{"version":1,"slashCommands":{' + body + '}}'), /重复/);
		}
	});
});

suite('Custom slash command arguments', () => {
	test('raw text and replacement metacharacters stay literal, including command-like user input', () => {
		const args = '/project:check "src/a b.ts"  $& $$ $ARGUMENTS $1\nC:\\file\\尾部  ';
		assert.equal(expandSlashCommand({ prompt: 'Check $ARGUMENTS.' }, args), 'Check ' + args + '.');
		assert.equal(expandSlashCommand({ prompt: 'Review $1', arguments: 'raw' }, args), 'Review $1\n\n' + args);
		assert.equal(expandSlashCommand({ prompt: 'Check' }, ''), 'Check');
		assert.equal(expandSlashCommand({ prompt: 'Check $ARGUMENTS' }, ''), 'Check ');
		assert.equal(expandSlashCommand({ prompt: 'Review' }, '"unclosed'), 'Review\n\n"unclosed');
	});

	test('split groups quoted paths, preserves literal backslashes and never expands an inserted argument twice', () => {
		const command: SlashCommandDefinition = { prompt: 'Compare $2 with $1 ($3) and $2', arguments: 'split' };
		const args = '"C:\\Some Project\\src\\" \t\'src/另 一份.ts\'\n"$2 $&"';
		assert.doesNotThrow(() => validateSlashArguments(command, args));
		assert.equal(expandSlashCommand(command, args), 'Compare src/另 一份.ts with C:\\Some Project\\src\\ ($2 $&) and src/另 一份.ts');
		assert.equal(expandSlashCommand({ ...command, prompt: '$1 using $ARGUMENTS' }, args), 'C:\\Some Project\\src\\ using ' + args);
	});

	test('split retains empty positions, extra words, quoted groups and unknown placeholders', () => {
		const split = (prompt: string, args: string) => expandSlashCommand({ prompt, arguments: 'split' }, args);
		assert.equal(split('First [$1] second [$2] third [$3]', '"" blue'), 'First [] second [blue] third []');
		assert.equal(split('Empty [$1]', ''), 'Empty []');
		assert.equal(split('Review $2', '"a b" target "c d"'), 'Review target\n\n"a b" "c d"');
		assert.equal(split('Review', '"a b"   target'), 'Review\n\n"a b"   target');
		const words = Array.from({ length: 99 }, (_, i) => 'word' + (i + 1)).join(' ');
		assert.equal(split('$99 $100 $0 $1x $ARGUMENTS', words), 'word99 $100 $0 $1x ' + words);
	});

	test('draft validation and submission reject the same bad quotes, missing required content and oversized expansions', () => {
		for (const apply of [validateSlashArguments, expandSlashCommand]) {
			for (const arg of ['"private-marker', 'foo \'private-marker']) {
				assert.throws(() => apply({ prompt: 'Check $1', arguments: 'split' }, arg),
					error => error instanceof ExpectedError && /引号/.test(error.message) && !error.message.includes('private-marker'));
			}
			assert.throws(() => apply({ prompt: '$ARGUMENTS' }, ''), /需要参数/);
			assert.throws(() => apply({ prompt: ' $1 ', arguments: 'split' }, '""'), /需要参数/);
			assert.throws(() => apply({ prompt: '$ARGUMENTS '.repeat(128) }, 'x'.repeat(8192)), /过长/);
			assert.throws(() => apply({ prompt: 'Review' }, 'x'.repeat(1024 * 1024)), /过长/);
		}
	});
});

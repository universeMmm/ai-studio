/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio — Built-in Tool Definitions
 *  Describes the tools available to the AI agent.
 *--------------------------------------------------------------------------------------------*/

import { BuiltInToolName, type AITool } from './aiTypes.js';

/** Restrict a single turn's offer without mutating the shared tool catalog. */
export function withoutCommandOutputFile(tool: AITool): AITool {
	if (tool.name !== BuiltInToolName.RunCommand) { return tool; }
	const properties = { ...tool.input_schema.properties };
	delete properties.stdoutFile;
	return { ...tool, input_schema: { ...tool.input_schema, properties } };
}

/**
 * Returns the complete set of built-in tools the agent can use.
 * These match the Anthropic tool-use JSON Schema convention.
 */
export function getBuiltInTools(): AITool[] {
	return [
		{
			name: BuiltInToolName.ReadFile,
			description: 'Reads the content of a file at the given path. Returns line-numbered text.',
			input_schema: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'Workspace-relative file path. An existing external file requires its exact absolute path and separate one-time user approval.' },
					offset: { type: 'number', description: 'First line to read (1-based, optional).' },
					limit: { type: 'number', description: 'Number of lines to read (optional).' },
				},
				required: ['path'],
			},
		},
		{
			name: BuiltInToolName.WriteFile,
			description: 'Writes content to a file, overwriting if it already exists.',
			input_schema: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'Workspace-relative file path. An existing external file requires its exact absolute path and separate one-time user approval.' },
					content: { type: 'string', description: 'Content to write.' },
				},
				required: ['path', 'content'],
			},
		},
		{
			name: BuiltInToolName.EditFile,
			description: 'Performs an exact string-replacement edit on a file. old_string must be unique in the file unless replace_all is true.',
			input_schema: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'Workspace-relative file path. An existing external file requires its exact absolute path and separate one-time user approval.' },
					old_string: { type: 'string', description: 'Exact text to replace.' },
					new_string: { type: 'string', description: 'Replacement text.' },
					replace_all: { type: 'boolean', description: 'Replace every occurrence (default false).' },
				},
				required: ['path', 'old_string', 'new_string'],
			},
		},
		{
			name: BuiltInToolName.DeleteFile,
			description: 'Remove one existing ordinary source file in the workspace. The host verifies the version and obtains any necessary approval for this exact path. Never use a shell as a fallback.',
			input_schema: {
				type: 'object',
				properties: { path: { type: 'string', description: 'One exact file path relative to the workspace root. No patterns or directories.' } },
				required: ['path'],
			},
		},
		{
			name: BuiltInToolName.SearchContent,
			description: 'Searches the codebase for a pattern using hybrid semantic + keyword search.',
			input_schema: {
				type: 'object',
				properties: {
					pattern: { type: 'string', description: 'Text or regex pattern to search for.' },
					caseSensitive: { type: 'boolean', description: 'Whether the search is case-sensitive (default false).' },
				},
				required: ['pattern'],
			},
		},
		{
			name: BuiltInToolName.SearchFiles,
			description: 'Finds files matching a glob pattern (e.g. "src/**/*.ts").',
			input_schema: {
				type: 'object',
				properties: {
					pattern: { type: 'string', description: 'Glob pattern to match file names against.' },
				},
				required: ['pattern'],
			},
		},
		{
			name: BuiltInToolName.SearchPattern,
			description: 'Searches workspace files with ripgrep. Supports text, regex, file type, glob, case, count and context options. Returns up to 100 matching lines with file paths.',
			input_schema: {
				type: 'object',
				properties: {
					rg_args: { type: 'string', description: 'Arguments to pass to ripgrep (without the "rg" prefix). Example: "--type ts -l search_term" or "--glob \"*.css\" --max-count 5 search_term".' },
				},
				required: ['rg_args'],
			},
		},
		{
			name: BuiltInToolName.RunCommand,
			description: 'Executes a shell command in the workspace root. Returns stdout. Timeout is 120s by default.',
			input_schema: {
				type: 'object',
				properties: {
					command: { type: 'string', description: 'The shell command to run.' },
					stdoutFile: { type: 'string', description: 'Optional path to one workspace text file. Requires write_file permission and user confirmation. The command starts in the selected project root with read-only workspace access. On success the host saves complete non-empty UTF-8 stdout (up to 1 MiB). Dirty editors require review and keep their line endings.' },
					taskId: { type: 'string', description: 'If this command belongs to an existing task, pass its TaskCreate ID. If the sandbox is unavailable, report the command as not run, keep dependent tasks pending and continue independent work.' },
					timeout: { type: 'number', description: 'Timeout in milliseconds (default 120000).' },
				},
				required: ['command'],
			},
		},
		{
			name: BuiltInToolName.ListDirectory,
			description: 'Lists files and subdirectories at the given path.',
			input_schema: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'Directory path relative to the workspace root.' },
				},
				required: ['path'],
			},
		},
		{
			name: BuiltInToolName.ReadLints,
			description: 'Returns linter errors and warnings for the specified file, or across the workspace if no file is given.',
			input_schema: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'File path to check (optional; omit for workspace-wide diagnostics).' },
				},
				required: [],
			},
		},
		{
			name: BuiltInToolName.WebFetch,
			description: 'Fetches content from a URL and processes it. Takes a URL and a prompt describing what to extract. Returns the model\'s response about the page content.',
			input_schema: {
				type: 'object',
				properties: {
					url: { type: 'string', description: 'The URL to fetch content from.' },
					prompt: { type: 'string', description: 'What information to extract from the page.' },
				},
				required: ['url', 'prompt'],
			},
		},
		{
			name: BuiltInToolName.WebSearch,
			description: 'Searches the web using a search engine. Returns top results with titles, URLs, and snippets. Use for up-to-date information beyond your knowledge cutoff.',
			input_schema: {
				type: 'object',
				properties: {
					query: { type: 'string', description: 'The search query.' },
					num_results: { type: 'number', description: 'Number of results to return (max 10, default 5).' },
				},
				required: ['query'],
			},
		},
	];
}

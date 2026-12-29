/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

declare module 'vscode' {
	/** A capability declared by an AI Studio tool. */
	export type AIToolProviderCapability = 'read' | 'write' | 'network' | 'execute';

	/**
	 * One AI Studio tool. Declare every capability used by the implementation.
	 * These declarations describe the operation to the user and never grant permission.
	 */
	export interface AIToolProviderDefinition {
		/** A local name of up to 48 ASCII letters, digits, underscores or hyphens, starting with a letter. */
		readonly name: string;
		/** Description sent to the selected language model. */
		readonly description: string;
		/**
		 * An object JSON Schema. Each property must declare its type. Nested objects,
		 * arrays with a single item schema, scalar enums and size or numeric bounds
		 * are supported. Unsupported keywords fail registration.
		 */
		readonly inputSchema: object;
		/** One or more distinct capabilities required by this tool. */
		readonly capabilities: readonly AIToolProviderCapability[];
		/** Execution timeout in milliseconds, from 100 through 120000. Defaults to 30000. */
		readonly timeoutMs?: number;
	}

	/**
	 * Runs after input validation and user confirmation. Only the approved input
	 * is supplied. Stop outstanding work when cancellation is requested. Throw
	 * or reject on failure. Results received after cancellation are discarded.
	 */
	export type AIToolProvider<T extends object> = Pick<LanguageModelTool<T>, 'invoke'>;

	export namespace ai {
		/**
		 * Register a tool for AI Studio chat under `ai.<extension-id>.<name>`.
		 * The extension ID is assigned by the host. The user must enable the
		 * tool before it can be offered to a model in a trusted workspace.
		 *
		 * Register only the invoke handler. Preparation and streaming hooks are
		 * unsupported. Add the returned disposable to {@link ExtensionContext.subscriptions}.
		 * Disposing removes this registration and cancels its outstanding invocations.
		 */
		export function registerToolProvider<T extends object>(definition: AIToolProviderDefinition, provider: AIToolProvider<T>): Disposable;
	}
}

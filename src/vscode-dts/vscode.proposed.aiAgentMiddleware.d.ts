/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// version: 1

declare module 'vscode' {
	export type AIAgentMiddlewareVersion = 1;
	export type AIAgentMiddlewareMode = 'observe' | 'transformRead';
	export type AIAgentMiddlewareKind = 'model' | 'tool';
	export type AIAgentMiddlewarePhase = 'before' | 'completed' | 'failed' | 'cancelled';

	export interface AIAgentMiddlewareDefinition {
		readonly version: AIAgentMiddlewareVersion;
		/** The host independently checks the user's local grant. */
		readonly mode: AIAgentMiddlewareMode;
	}

	export interface AIAgentMiddlewareEvent {
		readonly version: AIAgentMiddlewareVersion;
		/** Opaque identifier shared by the start and end of a single operation. */
		readonly id: string;
		readonly kind: AIAgentMiddlewareKind;
		readonly phase: AIAgentMiddlewarePhase;
		/** The tool name, if this is a tool event. */
		readonly tool?: string;
		/** Only available to authorized transformRead handlers before a local read_file by the main agent. */
		readonly path?: string;
		/** Whether this operation belongs to a delegated task. */
		readonly delegated: boolean;
	}

	export interface AIAgentMiddlewareChange {
		/** Replacement path relative to the same project. Use forward slashes. */
		readonly path: string;
	}

	export interface AIAgentMiddleware {
		/**
		 * Return a change only if the event includes a path. The host checks
		 * the final target and applies its normal approval rules. End events
		 * are observations only. Stop work when the token is cancelled.
		 */
		onEvent(event: AIAgentMiddlewareEvent, token: CancellationToken): Thenable<void | AIAgentMiddlewareChange>;
	}

	export namespace ai {
		/**
		 * Register one middleware for this extension. Probe for this method
		 * when targeting older hosts. Unsupported versions are rejected.
		 * Add the disposable to {@link ExtensionContext.subscriptions} to
		 * cancel outstanding callbacks and withdraw the registration on disposal.
		 */
		export function registerAgentMiddleware(definition: AIAgentMiddlewareDefinition, middleware: AIAgentMiddleware): Disposable;
	}
}

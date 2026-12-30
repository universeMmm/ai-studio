/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const database = new DatabaseSync(fileURLToPath(new URL('./catalog.sqlite', import.meta.url)));
try {
	database.exec('CREATE TABLE IF NOT EXISTS catalog(name TEXT PRIMARY KEY, label TEXT NOT NULL)');
	database.prepare('INSERT OR IGNORE INTO catalog VALUES (?, ?)').run('studio', 'Studio · 数据库条目');
} finally { database.close(); }

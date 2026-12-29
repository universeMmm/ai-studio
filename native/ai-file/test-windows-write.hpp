/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Force-included only when building the separate Windows fault fixture.
// No runtime arguments, environment variables or workspace settings enable it.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>

static BOOL WINAPI fixtureWriteFile(HANDLE file, LPCVOID data, DWORD count, LPDWORD written, LPOVERLAPPED pending) {
	static HANDLE target = nullptr;
	static int attempt = 0;
	LARGE_INTEGER size{};
	// The temporary recovery file is initially empty. Only interrupt the
	// populated target, after its original bytes have been saved separately.
	if (!target && GetFileSizeEx(file, &size) && size.QuadPart > 0) { target = file; }
	if (file != target) { return WriteFile(file, data, count, written, pending); }
	if (++attempt == 1 && count > 1) { return WriteFile(file, data, 1, written, pending); }
	if (attempt == 2 || FAIL_RECOVERY) {
		*written = 0;
		SetLastError(ERROR_WRITE_FAULT);
		return FALSE;
	}
	return WriteFile(file, data, count, written, pending);
}

#define WriteFile fixtureWriteFile

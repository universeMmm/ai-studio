/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Included only when compiling the isolated fault-test executable. Never
// selectable by the runtime protocol, the environment or a project setting.
#include <cerrno>
#include <sys/stat.h>
#include <unistd.h>

static ssize_t fixtureWrite(int fd, const void *data, size_t size, off_t offset) {
	static int target = -1;
	static int attempt = 0;
	struct stat info{};
	// The staging file starts empty. Fail only the populated test target.
	if (target == -1 && !fstat(fd, &info) && info.st_size > 0) { target = fd; }
	if (fd != target) { return pwrite(fd, data, size, offset); }
	++attempt;
	if (attempt == 1) { return pwrite(fd, data, 1, offset); }
	if (attempt == 2 || FAIL_RECOVERY) { errno = EIO; return -1; }
	return pwrite(fd, data, size, offset);
}

#define pwrite fixtureWrite

/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Only compiled into private fixture binaries. Use deterministic failures
// between isolation and validation without a second process or a timer.
#include <cerrno>
#include <cstring>
#include <fcntl.h>
#include <string>
#include <sys/stat.h>
#include <unistd.h>

#if defined(FIXTURE_OTHER_OBJECT)
namespace {
int moveExclusive(int from, const std::string &source, int to, const std::string &target);
}
#endif

static int fixtureStatAt(int dir, const char *name, struct stat *info, int flags) {
	static bool injected = false;
#if defined(FIXTURE_OCCUPIED) || defined(FIXTURE_OTHER_OBJECT)
	static int parent = -1;
	if (!strcmp(name, "file.txt")) { parent = dir; }
#endif
	if (injected || strcmp(name, "original")) { return fstatat(dir, name, info, flags); }
	injected = true;
#if defined(FIXTURE_OCCUPIED)
	const int fd = openat(parent, "file.txt", O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0600);
	if (fd < 0 || write(fd, "new", 3) != 3 || close(fd)) { _exit(2); }
#elif defined(FIXTURE_OTHER_OBJECT)
	// Present a different real inode at the first post-move check. Keep
	// both fixture files so the test can account for their exact identities.
	if (moveExclusive(dir, name, parent, "kept.txt") || moveExclusive(parent, "other.txt", dir, name)) { _exit(2); }
#elif defined(FIXTURE_CHANGED)
	const int fd = openat(dir, name, O_WRONLY | O_NOFOLLOW);
	if (fd < 0 || pwrite(fd, "modified", 8, 0) != 8 || close(fd)) { _exit(2); }
#elif defined(FIXTURE_EXTRA_LINK)
	if (fstatat(dir, name, info, flags)) { _exit(2); }
	info->st_nlink = 2;
	return 0;
#elif defined(FIXTURE_IO_FAILURE)
	errno = EIO;
	return -1;
#else
#error Missing fixture mode
#endif
	return fstatat(dir, name, info, flags);
}

#define fstatat fixtureStatAt

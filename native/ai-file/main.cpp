/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

#include <algorithm>
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <fcntl.h>
#include <limits.h>
#include <string>
#include <strings.h>
#include <sys/file.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <unistd.h>
#include <utility>
#include <variant>
#include <vector>
#if defined(__APPLE__)
#include <CommonCrypto/CommonDigest.h>
#include <sys/stdio.h>
#elif defined(__linux__)
#include <linux/fs.h>
#include <openssl/sha.h>
#include <sys/syscall.h>
#else
#error Unsupported native file platform
#endif

namespace {
using std::string;
using std::to_string;
using Stat = struct stat;
constexpr size_t limit = 16 * 1024 * 1024;
constexpr int safeOpen = O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK;

struct Failure {
	const char *reason;
	string recovery;
};

[[noreturn]] void fail(const char *reason, const string &recovery = {}) {
	throw Failure{reason, recovery};
}

struct Descriptor {
	const int fd;
	explicit Descriptor(int value) : fd(value) { if (fd < 0) { fail("io"); } }
	Descriptor(const Descriptor &) = delete;
	~Descriptor() { close(fd); }
};

string hex(const unsigned char *data, size_t length) {
	const char *alphabet = "0123456789abcdef";
	string text;
	for (size_t i = 0; i < length; ++i) {
		text += alphabet[data[i] >> 4];
		text += alphabet[data[i] & 15];
	}
	return text;
}

string digest(const string &data) {
	unsigned char hash[32];
#if defined(__APPLE__)
	if (!CC_SHA256(data.data(), static_cast<CC_LONG>(data.size()), hash)) { fail("io"); }
#else
	if (!SHA256(reinterpret_cast<const unsigned char *>(data.data()), data.size(), hash)) { fail("io"); }
#endif
	return hex(hash, sizeof(hash));
}

string timestamp(const timespec &value) {
	return to_string(value.tv_sec) + "." + to_string(value.tv_nsec);
}

string object(const Stat &info) {
	if (!info.st_ino) { fail("unsupported"); }
	string id = to_string(info.st_dev) + "/" + to_string(info.st_ino);
#if defined(__APPLE__)
	id += "/" + timestamp(info.st_birthtimespec);
#endif
	return id;
}

string dataState(const Stat &info) {
	string key = object(info) + "/" + to_string(info.st_size) + "/" + to_string(info.st_nlink);
#if defined(__APPLE__)
	return key + "/" + timestamp(info.st_mtimespec);
#else
	return key + "/" + timestamp(info.st_mtim);
#endif
}

string state(const Stat &info) {
#if defined(__APPLE__)
	return dataState(info) + "/" + timestamp(info.st_ctimespec);
#else
	return dataState(info) + "/" + timestamp(info.st_ctim);
#endif
}

Stat metadata(int fd) {
	Stat info{};
	if (fstat(fd, &info)) { fail("io"); }
	return info;
}

Stat named(int parent, const string &name) {
	Stat info{};
	if (fstatat(parent, name.c_str(), &info, AT_SYMLINK_NOFOLLOW)) {
		fail(errno == ENOENT ? "notFound" : "io");
	}
	return info;
}

std::vector<string> components(const string &path) {
	std::vector<string> result;
	for (size_t start = 0;;) {
		const size_t end = path.find('/', start);
		const string name = path.substr(start, end - start);
		if (name.empty() || name == "." || name == ".." || name.size() > NAME_MAX ||
			name.find_first_of("\\:") != string::npos || name.find('\0') != string::npos ||
			!strncasecmp(name.c_str(), ".ai-studio-rollback-", sizeof(".ai-studio-rollback-") - 1) ||
			result.size() >= 64) { fail("invalidTarget"); }
		result.push_back(name);
		if (end == string::npos) { return result; }
		start = end + 1;
	}
}

// Keep the full directory chain alive until the final verification. No path
// component is implicitly followed, including ancestors of the selected root.
class Directories {
	struct Link { int fd; string name; string id; };
	std::vector<Link> chain;
	size_t rootDepth = 0;
	string scope() const {
		// The same absolute file can belong to two distinct authorized roots.
		string key = to_string(rootDepth) + "/";
		for (const Link &item : chain) { key += item.id + ":" + item.name + '\0'; }
		return key;
	}
public:
	Directories() {
		int fd = open("/", safeOpen | O_RDONLY | O_DIRECTORY);
		if (fd < 0) { fail("io"); }
		chain.push_back({fd, {}, {}});
	}
	~Directories() { for (const Link &item : chain) { close(item.fd); } }
	int parent() const { return chain.back().fd; }
	void bindRoot() { rootDepth = chain.size(); }
	bool enter(const string &name) {
		const int flags = safeOpen | O_RDONLY | O_DIRECTORY;
		const int fd = openat(parent(), name.c_str(), flags);
		if (fd < 0) {
			if (errno == ENOENT) { return false; }
			if (errno == ELOOP || errno == ENOTDIR) { fail("invalidTarget"); }
			fail("io");
		}
		chain.push_back({fd, name, {}});
		chain.back().id = object(metadata(fd));
		verify();
		return true;
	}
	void createAndEnter(const string &name) {
		verify();
		if (mkdirat(parent(), name.c_str(), 0700)) { fail(errno == EEXIST ? "identityChanged" : "io"); }
		if (!enter(name)) { fail("identityChanged"); }
	}
	void verify() const {
		for (size_t i = 1; i < chain.size(); ++i) {
			const Link &part = chain[i];
			const auto info = named(chain[i - 1].fd, part.name);
			if (!S_ISDIR(info.st_mode) || object(info) != part.id) { fail("identityChanged"); }
		}
	}
	string identity(const string &leaf, const Stat &info) const {
		return digest(scope() + object(info) + ":" + leaf);
	}
	string creationIdentity(const string &path, const string &missing, bool leaf) const {
		// Bind the full proposed path to the longest existing directory prefix.
		// No directory is created until this identity has been compared.
		verify();
		Stat info{};
		if (!fstatat(parent(), missing.c_str(), &info, AT_SYMLINK_NOFOLLOW)) {
			fail(leaf ? "alreadyExists" : "identityChanged");
		}
		if (errno != ENOENT) { fail("io"); }
		verify();
		return digest("create/" + scope() + path);
	}
	void check(const string &name, const Stat &info) const {
		verify();
		const auto current = named(parent(), name);
		if (!S_ISREG(current.st_mode) || current.st_nlink != 1 || object(current) != object(info)) { fail("identityChanged"); }
		if (state(current) != state(info)) { fail("versionChanged"); }
	}
};

string readBytes(int fd, size_t size, bool input = false) {
	string data(size, '\0');
	for (size_t offset = 0; offset < size;) {
		const auto count = input ? read(fd, data.data() + offset, size - offset)
			: pread(fd, data.data() + offset, size - offset, offset);
		if (count < 0 && errno == EINTR) { continue; }
		if (count <= 0) { fail(count == 0 && !input ? "versionChanged" : "io"); }
		offset += count;
	}
	return data;
}

void writeBytes(int fd, const string &data, size_t &written) {
	while (written < data.size()) {
		const auto count = pwrite(fd, data.data() + written, data.size() - written, written);
		if (count < 0 && errno == EINTR) { continue; }
		if (count <= 0) { fail("io"); }
		written += count;
	}
	if (ftruncate(fd, data.size()) || fsync(fd)) { fail("io"); }
}

struct Snapshot {
	string identity;
	string version;
	string data;
};

// During approval the target is only inspected by name through its held
// parent. Bind exactly the same metadata again on the opened file descriptor.
string fileBinding(const string &identity, const Stat &info) {
	return digest("probe/" + identity + "/" + state(info) + "/" + to_string(info.st_mode) +
		"/" + to_string(info.st_uid) + "/" + to_string(info.st_gid));
}

Snapshot snapshot(const Directories &dirs, const string &name, int fd, size_t maxBytes, const string &expected = {}, const string &binding = {}) {
	const Stat before = metadata(fd);
	dirs.check(name, before);
	const auto identity = dirs.identity(name, before);
	if (!expected.empty() && identity != expected) { fail("identityChanged"); }
	if (!binding.empty() && fileBinding(identity, before) != binding) { fail("identityChanged"); }
	if (before.st_size < 0 || static_cast<size_t>(before.st_size) > maxBytes) { fail("tooLarge"); }
	string data = readBytes(fd, before.st_size);
	const auto version = digest(state(before) + '\0' + data);
	if (state(metadata(fd)) != state(before)) { fail("versionChanged"); }
	dirs.check(name, before);
	return {identity, version, std::move(data)};
}

string uniqueName() {
	unsigned char random[16];
	if (getentropy(random, sizeof(random))) { fail("io"); }
	return ".ai-studio-rollback-" + hex(random, sizeof(random));
}

// A private, exclusive sibling holds either the new file before publication
// or the previous bytes until a conditional write has been verified.
class Material {
	const int parent;
	bool present = true;
public:
	const string name;
	const Descriptor handle;
	explicit Material(int dir) : parent(dir), name(uniqueName()),
		handle(openat(dir, name.c_str(), safeOpen | O_CREAT | O_EXCL | O_RDWR, 0600)) { }
	void prepare(const string &bytes) {
		size_t written = 0;
		writeBytes(handle.fd, bytes, written);
		const auto info = metadata(handle.fd);
		if (info.st_nlink != 1 || info.st_size != static_cast<off_t>(bytes.size()) ||
			readBytes(handle.fd, bytes.size()) != bytes) { fail("io"); }
		check();
	}
	void check() const {
		const auto current = named(parent, name);
		if (!S_ISREG(current.st_mode) || object(current) != object(metadata(handle.fd))) { fail("identityChanged"); }
	}
	void remove() {
		check();
		if (unlinkat(parent, name.c_str(), 0)) { fail("io"); }
		present = false;
	}
	void keep() { present = false; }
	~Material() { if (present) { try { remove(); } catch (...) { /* best-effort private material cleanup */ } } }
};

// Both directions must be no-replace operations. In particular, a separate
// existence check followed by renameat would allow overwriting a new file.
int moveExclusive(int from, const string &source, int to, const string &target) {
#if defined(__APPLE__)
	return renameatx_np(from, source.c_str(), to, target.c_str(), RENAME_EXCL);
#elif defined(SYS_renameat2) && defined(RENAME_NOREPLACE)
	return syscall(SYS_renameat2, from, source.c_str(), to, target.c_str(), RENAME_NOREPLACE);
#else
	(void)from; (void)source; (void)to; (void)target;
	errno = ENOSYS;
	return -1;
#endif
}

class Quarantine {
	const int parent;
	const string name;
	int createDirectory() const {
		if (mkdirat(parent, name.c_str(), 0700)) { fail("io"); }
		return openat(parent, name.c_str(), safeOpen | O_RDONLY | O_DIRECTORY);
	}
public:
	const Descriptor handle;
	const string entry = "original";
	const string recovery;
	explicit Quarantine(int dir) : parent(dir), name(uniqueName()), handle(createDirectory()), recovery(name + "/" + entry) { }
	void verify() const {
		const auto current = named(parent, name);
		if (!S_ISDIR(current.st_mode) || current.st_uid != geteuid() || (current.st_mode & 0777) != 0700 ||
			object(current) != object(metadata(handle.fd))) { fail("identityChanged"); }
	}
	~Quarantine() {
		try {
			verify();
			// Never unlink a retained entry. Only an empty directory can be removed.
			unlinkat(parent, name.c_str(), AT_REMOVEDIR);
		} catch (...) { /* The private directory may have moved. */ }
	}
};

void removeVerified(const Directories &dirs, const string &name, int fd, const Stat &before, const Snapshot &original) {
	const int parent = dirs.parent();
	Quarantine stage(parent);
	const int dir = stage.handle.fd;
	stage.verify();
	dirs.check(name, before);
	if (moveExclusive(parent, name, dir, stage.entry)) {
		const int error = errno;
		Stat unexpected{};
		if (!fstatat(dir, stage.entry.c_str(), &unexpected, AT_SYMLINK_NOFOLLOW) || errno != ENOENT) { fail("incomplete", stage.recovery); }
		if (error == ENOSYS || error == ENOTSUP || error == EOPNOTSUPP || error == EINVAL) { fail("unsupported"); }
		fail(error == ENOENT ? "notFound" : "io");
	}
	Stat moved{};
	try {
		moved = named(dir, stage.entry);
		if (!S_ISREG(moved.st_mode) || moved.st_nlink != 1 || object(moved) != object(before)) { fail("identityChanged"); }
		// Renaming can change ctime. Compare all other recorded fields and
		// the full preimage, then bind ctime again for the final check.
		if (dataState(moved) != dataState(before) || moved.st_mode != before.st_mode ||
			moved.st_uid != before.st_uid || moved.st_gid != before.st_gid ||
			readBytes(fd, original.data.size()) != original.data) { fail("versionChanged"); }
		dirs.verify();
		stage.verify();
		Stat occupied{};
		if (!fstatat(parent, name.c_str(), &occupied, AT_SYMLINK_NOFOLLOW) || errno != ENOENT) { fail("identityChanged"); }
		if (state(metadata(fd)) != state(moved) || state(named(dir, stage.entry)) != state(moved)) { fail("versionChanged"); }
		if (unlinkat(dir, stage.entry.c_str(), 0)) { fail("io"); }
	} catch (...) {
		// Even a different object caught by the initial rename must be put
		// back. Never overwrite a replacement or move a second substitute.
		Stat restoring{};
		try {
			restoring = named(dir, stage.entry);
			if (moved.st_ino && object(moved) != object(restoring)) { fail("identityChanged"); }
			if (moveExclusive(dir, stage.entry, parent, name)) { fail("io"); }
		} catch (...) { fail("incomplete", stage.recovery); }
		try {
			dirs.verify();
			if (object(named(parent, name)) != object(restoring)) { fail("identityChanged"); }
		} catch (...) { fail("incomplete"); }
		throw;
	}
}

Snapshot create(const Directories &dirs, const string &name, const string &data, int mode) {
	Material staged(dirs.parent());
	staged.prepare(data);
	// Apply checkout permissions on the held descriptor before publication.
	if (mode >= 0 && (fchmod(staged.handle.fd, static_cast<mode_t>(mode)) || fsync(staged.handle.fd))) { fail("io"); }
	dirs.verify();
	staged.check();
	// linkat publishes an already complete file only if the name is still free.
	if (linkat(dirs.parent(), staged.name.c_str(), dirs.parent(), name.c_str(), 0)) {
		fail(errno == EEXIST ? "alreadyExists" : "io");
	}
	try {
		staged.remove();
		auto saved = snapshot(dirs, name, staged.handle.fd, limit);
		if (saved.data != data) { fail("incomplete"); }
		return saved;
	} catch (...) { fail("incomplete"); }
}

Snapshot update(const Directories &dirs, const string &name, int fd, const Snapshot &original, const string &data) {
	Material recovery(dirs.parent());
	recovery.prepare(original.data);
	const auto current = snapshot(dirs, name, fd, limit, original.identity);
	if (current.version != original.version) { fail("versionChanged"); }
	size_t written = 0;
	try {
		writeBytes(fd, data, written);
		auto saved = snapshot(dirs, name, fd, limit, original.identity);
		if (saved.data != data) { fail("versionChanged"); }
		recovery.remove();
		return saved;
	} catch (...) {
		// Restore only if the held object still contains our own complete or
		// partial write. Otherwise preserve the original for explicit recovery.
		try {
			const auto partial = snapshot(dirs, name, fd, limit, original.identity);
			string prefix = original.data;
			prefix.replace(0, written, data, 0, written);
			if (partial.data != prefix && !(written == data.size() && partial.data == data)) { fail("versionChanged"); }
			if (partial.data != original.data) {
				size_t restored = 0;
				writeBytes(fd, original.data, restored);
			}
			if (snapshot(dirs, name, fd, limit, original.identity).data != original.data) { fail("io"); }
			recovery.remove();
		} catch (...) {
			recovery.keep();
			fail("incomplete", recovery.name);
		}
		fail("io");
	}
}

size_t number(const char *input, size_t max) {
	char *end = nullptr;
	const auto value = strtoul(input, &end, 10);
	if (!*input || *end || value > max) { fail("invalidTarget"); }
	return value;
}

struct ParentSnapshot { string identity; };
struct FileProbe { string binding; };

std::variant<Snapshot, ParentSnapshot, FileProbe> run(int argc, char **argv) {
	if (argc != 9) { fail("invalidTarget"); }
	const string op = argv[1];
	const auto root = readBytes(STDIN_FILENO, number(argv[2], PATH_MAX), true);
	const auto path = readBytes(STDIN_FILENO, number(argv[3], PATH_MAX), true);
	const auto maxBytes = number(argv[4], limit);
	const auto data = readBytes(STDIN_FILENO, number(argv[5], limit), true);
	const string identity = argv[6], version = argv[7];
	const bool copying = op == "createCheckout";
	const bool creation = copying || op == "create" || op == "createBound" || op == "probeParent";
	if (copying && (identity.size() != 64 || version.size() != 3 || version.find_first_not_of("01234567") != string::npos)) { fail("invalidTarget"); }
	const bool reading = op == "read" || op == "readBound";
	if (string(argv[8]) != "v1" || root.empty() || root.front() != '/' ||
		(!creation && !reading && op != "probeFile" && op != "update" && op != "remove")) { fail("invalidTarget"); }
	if (op == "probeFile" && (maxBytes || !data.empty() || identity != "-" || version != "-")) { fail("invalidTarget"); }
	if (op == "readBound" && (identity.size() != 64 || version != "-" || !data.empty())) { fail("invalidTarget"); }
	if (op == "remove" && (identity.size() != 64 || version.size() != 64 || !data.empty())) { fail("invalidTarget"); }
	auto parts = components(path);
	const string name = parts.back();
	parts.pop_back();
	Directories dirs;
	if (root != "/") { for (const auto &part : components(root.substr(1))) { if (!dirs.enter(part)) { fail("notFound"); } } }
	dirs.bindRoot();
	size_t depth = 0;
	while (depth < parts.size() && dirs.enter(parts[depth])) { ++depth; }
	if (creation) {
		const bool leaf = depth == parts.size();
		const auto parent = dirs.creationIdentity(path, leaf ? name : parts[depth], leaf);
		if (op == "probeParent") { return ParentSnapshot{parent}; }
		if ((copying || op == "createBound") && parent != identity) { fail("identityChanged"); }
		for (; depth < parts.size(); ++depth) { dirs.createAndEnter(parts[depth]); }
		const int mode = copying ? (version[0] - '0') * 64 + (version[1] - '0') * 8 + version[2] - '0' : -1;
		return create(dirs, name, data, mode);
	}
	if (depth < parts.size()) { fail("notFound"); }
	const auto target = named(dirs.parent(), name);
	if (!S_ISREG(target.st_mode) || target.st_nlink != 1) { fail("invalidTarget"); }
	const auto targetIdentity = dirs.identity(name, target);
	if (op == "probeFile") {
		dirs.check(name, target);
		if (target.st_size < 0 || static_cast<size_t>(target.st_size) > limit) { fail("tooLarge"); }
		return FileProbe{fileBinding(targetIdentity, target)};
	}
	if (!reading && targetIdentity != identity) { fail("identityChanged"); }
	if (op == "readBound" && fileBinding(targetIdentity, target) != identity) { fail("identityChanged"); }
	Descriptor file(openat(dirs.parent(), name.c_str(), safeOpen | (op == "update" ? O_RDWR : O_RDONLY)));
	if (flock(file.fd, (reading ? LOCK_SH : LOCK_EX) | LOCK_NB)) { fail("io"); }
	dirs.check(name, target);
	auto original = snapshot(dirs, name, file.fd, maxBytes, targetIdentity, op == "readBound" ? identity : "");
	if (reading) { return original; }
	if (original.version != version) { fail("versionChanged"); }
	if (op == "remove") {
		removeVerified(dirs, name, file.fd, target, original);
		return original;
	}
	return update(dirs, name, file.fd, original, data);
}
} // namespace

int main(int argc, char **argv) {
	try {
		const auto result = run(argc, argv);
		if (const auto *parent = std::get_if<ParentSnapshot>(&result)) {
			std::printf("parent %s\n", parent->identity.c_str());
		} else if (const auto *probe = std::get_if<FileProbe>(&result)) {
			std::printf("binding %s\n", probe->binding.c_str());
		} else {
			const auto &file = std::get<Snapshot>(result);
			const char *status = string(argv[1]) == "readBound" ? "bound" : "ok";
			std::printf("%s %s %s\n", status, file.identity.c_str(), file.version.c_str());
			if (!file.data.empty() && std::fwrite(file.data.data(), 1, file.data.size(), stdout) != file.data.size()) { return 1; }
		}
	} catch (const Failure &error) {
		std::printf("err %s %s\n", error.reason, error.recovery.c_str());
	} catch (...) { std::printf("err io\n"); }
	return std::fflush(stdout) == 0 ? 0 : 1;
}

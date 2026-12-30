/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Windows x64 local NTFS implementation of the native file v1 protocol.
// All names after the drive root are opened one component at a time relative
// to a held directory. Never resolve a checked path again for a mutation.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include <winternl.h>
#include <bcrypt.h>
#include <sddl.h>
#include <algorithm>
#include <cstddef>
#include <cstdio>
#include <cstring>
#include <cwchar>
#include <fcntl.h>
#include <io.h>
#include <string>
#include <utility>
#include <vector>

namespace {
using std::string;
using std::to_string;
using std::wstring;
constexpr size_t limit = 16 * 1024 * 1024;
constexpr ULONG openExisting = 1, createNew = 2;
constexpr ULONG directoryFile = 0x01, synchronous = 0x20, nonDirectoryFile = 0x40, openReparsePoint = 0x00200000;
constexpr DWORD sharing = FILE_SHARE_READ | FILE_SHARE_WRITE;
constexpr ACCESS_MASK metadataAccess = FILE_READ_ATTRIBUTES | SYNCHRONIZE;

struct Failure { const char *reason; string recovery; };
[[noreturn]] void fail(const char *reason, const string &recovery = {}) { throw Failure{reason, recovery}; }

class Handle {
	HANDLE value;
public:
	explicit Handle(HANDLE h = nullptr) : value(h) { if (h == INVALID_HANDLE_VALUE) { fail("io"); } }
	Handle(const Handle &) = delete;
	Handle(Handle &&other) noexcept : value(std::exchange(other.value, nullptr)) { }
	~Handle() { if (value) { CloseHandle(value); } }
	HANDLE get() const { return value; }
	void close() {
		if (value && !CloseHandle(std::exchange(value, nullptr))) { fail("incomplete"); }
	}
};

string hex(const UCHAR *bytes, size_t size) {
	const char *digits = "0123456789abcdef";
	string out;
	for (size_t i = 0; i < size; ++i) {
		out += digits[bytes[i] >> 4];
		out += digits[bytes[i] & 15];
	}
	return out;
}

string digest(string data) {
	UCHAR hash[32];
	BCRYPT_ALG_HANDLE algorithm{};
	if (BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0) < 0) { fail("io"); }
	const auto result = BCryptHash(algorithm, nullptr, 0, reinterpret_cast<PUCHAR>(data.data()),
		static_cast<ULONG>(data.size()), hash, sizeof(hash));
	BCryptCloseAlgorithmProvider(algorithm, 0);
	if (result < 0) { fail("io"); }
	return hex(hash, sizeof(hash));
}

string temporaryName() {
	UCHAR bytes[16];
	if (BCryptGenRandom(nullptr, bytes, sizeof(bytes), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0) { fail("io"); }
	return ".ai-studio-rollback-" + hex(bytes, sizeof(bytes));
}

wstring utf16(const string &text) {
	if (text.empty() || text.find('\0') != string::npos) { fail("invalidTarget"); }
	wstring result(text.size(), L'\0');
	const int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(),
		static_cast<int>(text.size()), result.data(), static_cast<int>(result.size()));
	if (!length) { fail("invalidTarget"); }
	result.resize(static_cast<size_t>(length));
	return result;
}

string key(const wstring &value) {
	return string(reinterpret_cast<const char *>(value.data()), value.size() * sizeof(wchar_t));
}

void validate(const wstring &name) {
	if (name.empty() || name.size() > 255 || name.front() == L' ' || name.back() == L' ' || name.back() == L'.'
		|| name.find_first_of(L"\\/:*?\"<>|") != wstring::npos) { fail("invalidTarget"); }
	wstring lower = name;
	for (auto &c : lower) {
		if (c < 32 || c == 127) { fail("invalidTarget"); }
		if (c >= L'A' && c <= L'Z') { c = static_cast<wchar_t>(c + 32); }
	}
	auto stem = lower.substr(0, lower.find(L'.'));
	while (!stem.empty() && stem.back() == L' ') { stem.pop_back(); }
	if (stem == L"con" || stem == L"prn" || stem == L"clock$" || stem == L"nul" || stem == L"aux" || stem == L"conin$" || stem == L"conout$"
		|| (stem.size() == 4 && (stem.substr(0, 3) == L"com" || stem.substr(0, 3) == L"lpt")
			&& std::wcschr(L"0123456789\u00b9\u00b2\u00b3", stem[3]))) { fail("invalidTarget"); }
	const auto tilde = stem.find(L'~');
	if (tilde >= 1 && tilde <= 6 && tilde + 1 < stem.size() && stem.find_first_not_of(L"0123456789", tilde + 1) == wstring::npos
		&& (lower.size() == stem.size() || (lower.size() <= stem.size() + 4 && lower.rfind(L'.') == stem.size()))) { fail("invalidTarget"); }
	if (lower == L".git" || lower == L".env" || lower.rfind(L".env.", 0) == 0 || lower == L".npmrc"
		|| lower.find(L"credentials") != wstring::npos || lower.find(L"secret") != wstring::npos
		|| lower.find(L"id_rsa") != wstring::npos || lower.rfind(L".ai-studio-review-", 0) == 0
		|| lower.rfind(L".ai-studio-rollback-", 0) == 0) { fail("invalidTarget"); }
	const auto dot = lower.rfind(L'.');
	if (dot != wstring::npos) {
		const auto ext = lower.substr(dot);
		if (ext == L".pem" || ext == L".key" || ext == L".pfx" || ext == L".p12") { fail("invalidTarget"); }
	}
}

std::vector<wstring> components(const wstring &path, wchar_t separator) {
	std::vector<wstring> parts;
	for (size_t start = 0;;) {
		const auto end = path.find(separator, start);
		if (parts.size() >= 64) { fail("invalidTarget"); }
		parts.push_back(path.substr(start, end - start));
		validate(parts.back());
		if (end == wstring::npos) { return parts; }
		start = end + 1;
	}
}

// The only absolute open is a local drive root. A SUBST drive, mapped
// share, network redirector or other arbitrary DOS device is out of scope.
Handle driveRoot(const wstring &drive) {
	WCHAR device[1024]{};
	const wstring prefix = L"\\Device\\HarddiskVolume";
	if (!QueryDosDeviceW(drive.substr(0, 2).c_str(), device, 1024)) { fail("unsupported"); }
	const wstring target(device);
	if (target.rfind(prefix, 0) != 0 || target.size() == prefix.size()
		|| target.find_first_not_of(L"0123456789", prefix.size()) != wstring::npos
		|| GetDriveTypeW(drive.c_str()) != DRIVE_FIXED) { fail("unsupported"); }
	Handle root(CreateFileW((L"\\\\?\\" + drive).c_str(), metadataAccess | FILE_TRAVERSE, sharing, nullptr, OPEN_EXISTING,
		FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
	WCHAR fileSystem[64]{};
	if (!GetVolumeInformationByHandleW(root.get(), nullptr, 0, nullptr, nullptr, nullptr, fileSystem, 64)
		|| wstring(fileSystem) != L"NTFS") { fail("unsupported"); }
	return root;
}

using CreateRelative = NTSTATUS (NTAPI *)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK, PLARGE_INTEGER,
	ULONG, ULONG, ULONG, ULONG, PVOID, ULONG);

using SetInfo = NTSTATUS (NTAPI *)(HANDLE, PIO_STATUS_BLOCK, PVOID, ULONG, FILE_INFORMATION_CLASS);

template<class T> T nativeFunction(const char *name) {
	const auto address = GetProcAddress(GetModuleHandleW(L"ntdll.dll"), name);
	if (!address) { fail("unsupported"); }
	T function{};
	static_assert(sizeof(function) == sizeof(address));
	std::memcpy(&function, &address, sizeof(function));
	return function;
}

// A missing name returns a null handle only for OPEN. CREATE always means
// exclusive creation. No operation ever opens an existing file for truncation.
Handle relative(HANDLE parent, const wstring &name, ACCESS_MASK access, ULONG share, ULONG disposition,
	ULONG kind, PSECURITY_DESCRIPTOR security = nullptr) {
	static const auto open = nativeFunction<CreateRelative>("NtCreateFile");
	UNICODE_STRING leaf{};
	leaf.Buffer = const_cast<PWSTR>(name.data());
	leaf.Length = leaf.MaximumLength = static_cast<USHORT>(name.size() * sizeof(wchar_t));
	OBJECT_ATTRIBUTES attrs{};
	attrs.Length = sizeof(attrs);
	attrs.RootDirectory = parent;
	attrs.ObjectName = &leaf;
	attrs.Attributes = OBJ_CASE_INSENSITIVE;
	attrs.SecurityDescriptor = security;
	IO_STATUS_BLOCK status{};
	HANDLE value{};
	const auto result = open(&value, metadataAccess | access, &attrs, &status, nullptr, FILE_ATTRIBUTE_NORMAL, share,
		disposition, kind | synchronous | openReparsePoint, nullptr, 0);
	if (result >= 0 && value) { return Handle(value); }
	switch (static_cast<ULONG>(result)) {
		case 0xc0000034: // STATUS_OBJECT_NAME_NOT_FOUND
		case 0xc000003a: // STATUS_OBJECT_PATH_NOT_FOUND
			if (disposition == openExisting) { return Handle(); }
			fail("identityChanged");
		case 0xc0000035: fail(kind == directoryFile ? "identityChanged" : "alreadyExists");
		case 0xc0000033: // STATUS_OBJECT_NAME_INVALID
		case 0xc0000103: // STATUS_NOT_A_DIRECTORY
		case 0xc00000ba: // STATUS_FILE_IS_A_DIRECTORY
		case 0xc000050b: // STATUS_REPARSE_POINT_ENCOUNTERED
			fail("invalidTarget");
		default: fail("io");
	}
}

template<class T> T information(HANDLE handle, FILE_INFO_BY_HANDLE_CLASS type) {
	T result{};
	if (!GetFileInformationByHandleEx(handle, type, &result, sizeof(result))) { fail("io"); }
	return result;
}

struct Metadata {
	string id;
	string state;
	size_t size;
};

Metadata metadata(HANDLE handle, bool directory) {
	const auto basic = information<FILE_BASIC_INFO>(handle, FileBasicInfo);
	const auto standard = information<FILE_STANDARD_INFO>(handle, FileStandardInfo);
	const auto id = information<FILE_ID_INFO>(handle, FileIdInfo);
	if (GetFileType(handle) != FILE_TYPE_DISK || standard.DeletePending || !!standard.Directory != directory
		|| basic.FileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE | FILE_ATTRIBUTE_OFFLINE)
		|| (!directory && standard.NumberOfLinks != 1)) { fail("invalidTarget"); }
	const auto size = standard.EndOfFile.QuadPart;
	if (!directory && (size < 0 || size > static_cast<LONGLONG>(limit))) { fail("tooLarge"); }
	const auto &fileId = id.FileId.Identifier;
	if (std::all_of(fileId, fileId + sizeof(fileId), [](UCHAR byte) { return byte == 0; })) { fail("unsupported"); }
	const auto object = to_string(id.VolumeSerialNumber) + "/" + hex(id.FileId.Identifier, sizeof(id.FileId.Identifier))
		+ "/" + to_string(basic.CreationTime.QuadPart);
	return {object, object + "/" + to_string(size) + "/" + to_string(basic.LastWriteTime.QuadPart) + "/"
		+ to_string(basic.ChangeTime.QuadPart) + "/" + to_string(basic.FileAttributes), static_cast<size_t>(size)};
}

// Reject short-name aliases and case substitutions before returning any
// content, even if they happen to identify the same object.
void canonical(HANDLE handle, const wstring &expected) {
	wstring actual(32768, L'\0');
	const auto length = GetFinalPathNameByHandleW(handle, actual.data(), static_cast<DWORD>(actual.size()),
		FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
	if (!length || length >= actual.size()) { fail("invalidTarget"); }
	actual.resize(length);
	if (actual != expected) { fail("invalidTarget"); }
}

class Directories {
	struct Entry { Handle handle; string id; wstring path; };
	std::vector<Entry> chain;
	size_t boundary = 0;
	void append(Handle handle, const wstring &path) {
		const auto item = metadata(handle.get(), true);
		canonical(handle.get(), path);
		chain.push_back({std::move(handle), item.id, path});
	}
	string scope() const {
		string result = "ntfs-v1/" + to_string(boundary);
		for (const auto &entry : chain) { result += "/" + entry.id; }
		return result + "/" + key(chain.back().path);
	}
public:
	explicit Directories(wstring root) {
		if (root.size() < 3 || root[1] != L':' || root[2] != L'\\') { fail("invalidTarget"); }
		if (root[0] >= L'a' && root[0] <= L'z') { root[0] = static_cast<wchar_t>(root[0] - 32); }
		if (root[0] < L'A' || root[0] > L'Z') { fail("invalidTarget"); }
		const auto drive = root.substr(0, 3);
		append(driveRoot(drive), L"\\\\?\\" + drive);
		if (root.size() > 3) {
			for (const auto &part : components(root.substr(3), L'\\')) {
				if (!enter(part)) { fail("notFound"); }
			}
		}
		boundary = chain.size();
	}
	HANDLE parent() const { return chain.back().handle.get(); }
	wstring child(const wstring &name) const {
		const auto &path = chain.back().path;
		return path + (path.back() == L'\\' ? L"" : L"\\") + name;
	}
	bool enter(const wstring &name, ULONG disposition = openExisting, ACCESS_MASK access = 0, PSECURITY_DESCRIPTOR acl = nullptr) {
		auto handle = relative(parent(), name, FILE_TRAVERSE | access, sharing, disposition, directoryFile, acl);
		if (!handle.get()) { return false; }
		append(std::move(handle), child(name));
		return true;
	}
	void verify() const {
		for (const auto &entry : chain) {
			if (metadata(entry.handle.get(), true).id != entry.id) { fail("identityChanged"); }
			canonical(entry.handle.get(), entry.path);
		}
	}
	string identity(const wstring &name, const Metadata &info) const {
		return digest(scope() + "/" + info.id + "/" + key(name));
	}
	string creationIdentity(const wstring &path, const wstring &missing, bool leaf) const {
		verify();
		if (relative(parent(), missing, 0, sharing | FILE_SHARE_DELETE, openExisting, 0).get()) {
			fail(leaf ? "alreadyExists" : "identityChanged");
		}
		return digest("create/" + scope() + "/" + key(path));
	}
};

string readFileBytes(HANDLE file, size_t size) {
	string bytes(size, '\0');
	if (!SetFilePointerEx(file, {}, nullptr, FILE_BEGIN)) { fail("io"); }
	for (size_t offset = 0; offset < size;) {
		DWORD count{};
		if (!ReadFile(file, bytes.data() + offset, static_cast<DWORD>(size - offset), &count, nullptr)) { fail("io"); }
		if (!count) { fail("versionChanged"); }
		offset += count;
	}
	return bytes;
}

void writeFileBytes(HANDLE file, const string &bytes, size_t &written) {
	if (!SetFilePointerEx(file, {}, nullptr, FILE_BEGIN)) { fail("io"); }
	while (written < bytes.size()) {
		DWORD count{};
		if (!WriteFile(file, bytes.data() + written, static_cast<DWORD>(bytes.size() - written), &count, nullptr)
			|| !count) { fail("io"); }
		written += count;
	}
	if (!SetEndOfFile(file) || !FlushFileBuffers(file)) { fail("io"); }
}

struct Receipt {
	string header;
	string data;
};

struct Snapshot {
	string identity;
	string version;
	string data;
};

string binding(const string &id, const Metadata &info) { return digest("probe/" + id + "/" + info.state); }

Snapshot snapshot(const Directories &dirs, const wstring &name, HANDLE file, size_t budget,
	const string &expected = {}, const string &probe = {}) {
	const auto before = metadata(file, false);
	dirs.verify();
	canonical(file, dirs.child(name));
	const auto id = dirs.identity(name, before);
	if ((!expected.empty() && expected != id) || (!probe.empty() && binding(id, before) != probe)) { fail("identityChanged"); }
	if (before.size > budget) { fail("tooLarge"); }
	const auto bytes = readFileBytes(file, before.size);
	if (metadata(file, false).state != before.state) { fail("versionChanged"); }
	dirs.verify();
	return {id, digest(before.state + '\0' + bytes), bytes};
}

void discard(HANDLE file) {
	FILE_DISPOSITION_INFO remove{TRUE};
	if (!SetFileInformationByHandle(file, FileDispositionInfo, &remove, sizeof(remove))) { fail("io"); }
}

// Keep the recovery copy private even when the original file has a more
// restrictive DACL than its containing directory.
class PrivateAcl {
	PSECURITY_DESCRIPTOR descriptor{};
public:
	explicit PrivateAcl(bool needed, bool inherit = false) {
		const auto policy = inherit ? L"D:P(A;OICI;FA;;;OW)(A;OICI;FA;;;SY)" : L"D:P(A;;FA;;;OW)(A;;FA;;;SY)";
		if (needed && !ConvertStringSecurityDescriptorToSecurityDescriptorW(policy,
			SDDL_REVISION_1, &descriptor, nullptr)) { fail("io"); }
	}
	~PrivateAcl() { if (descriptor) { LocalFree(descriptor); } }
	PSECURITY_DESCRIPTOR get() const { return descriptor; }
};

class Material {
	bool owned = true;
public:
	const string name;
	Handle file;
	Material(const Directories &dirs, bool recovery)
		: name(temporaryName()), file(relative(dirs.parent(), utf16(name), GENERIC_READ | GENERIC_WRITE | DELETE,
			0, createNew, nonDirectoryFile, PrivateAcl(recovery).get())) { }
	~Material() {
		if (owned && file.get()) {
			try { discard(file.get()); } catch (...) { /* Never remove a different file by name. */ }
		}
	}
	void prepare(const string &data) {
		size_t written = 0;
		writeFileBytes(file.get(), data, written);
		const auto info = metadata(file.get(), false);
		if (info.size != data.size() || readFileBytes(file.get(), data.size()) != data) { fail("io"); }
	}
	void keep() { owned = false; }
	void remove() {
		discard(file.get());
		owned = false;
		file.close();
	}
	void publish(const wstring &target) {
		// NtSetInformationFile accepts a single leaf name in the directory
		// containing the open object. Avoid Win32 process-relative resolution.
		static const auto setInfo = nativeFunction<SetInfo>("NtSetInformationFile");
		const auto size = static_cast<DWORD>(target.size() * sizeof(wchar_t));
		std::vector<unsigned char> buffer(sizeof(FILE_RENAME_INFO) + size);
		auto *rename = reinterpret_cast<FILE_RENAME_INFO *>(buffer.data());
		rename->ReplaceIfExists = FALSE;
		rename->RootDirectory = nullptr;
		rename->FileNameLength = size;
		std::memcpy(rename->FileName, target.data(), size);
		IO_STATUS_BLOCK status{};
		const auto result = setInfo(file.get(), &status, rename, static_cast<ULONG>(buffer.size()), static_cast<FILE_INFORMATION_CLASS>(10));
		if (result < 0) { fail(static_cast<ULONG>(result) == 0xc0000035 ? "alreadyExists" : "io"); }
		owned = false;
	}
};

// NTFS may not finalize its write times until the writing handle closes.
// Obtain the receipt from a fresh read handle under the pinned parent, and
// check object identity before reading. Never repair a reopened name.
Snapshot published(const Directories &dirs, const wstring &name, Handle &file, const string &id, const string &data) {
	try {
		file.close();
		auto saved = relative(dirs.parent(), name, GENERIC_READ, FILE_SHARE_READ, openExisting, nonDirectoryFile);
		if (!saved.get()) { fail("incomplete"); }
		auto result = snapshot(dirs, name, saved.get(), limit, id);
		if (result.data != data) { fail("incomplete"); }
		return result;
	} catch (...) { fail("incomplete"); }
}

Snapshot create(const Directories &dirs, const wstring &name, const string &data) {
	Material staged(dirs, false);
	staged.prepare(data);
	dirs.verify();
	staged.publish(name);
	try {
		// Renaming into a recently deleted name can affect NTFS creation
		// time. Bind the final metadata while we still hold the same object.
		const auto id = dirs.identity(name, metadata(staged.file.get(), false));
		return published(dirs, name, staged.file, id, data);
	} catch (...) { fail("incomplete"); }
}

Snapshot update(const Directories &dirs, const wstring &name, Handle &file, const Snapshot &original, const string &data) {
	Material recovery(dirs, true);
	recovery.prepare(original.data);
	const auto current = snapshot(dirs, name, file.get(), limit, original.identity);
	if (current.version != original.version) { fail("versionChanged"); }
	size_t written = 0;
	try {
		writeFileBytes(file.get(), data, written);
		if (snapshot(dirs, name, file.get(), limit, original.identity).data != data) { fail("io"); }
	} catch (...) {
		try {
			const auto partial = snapshot(dirs, name, file.get(), limit, original.identity);
			string prefix = original.data;
			prefix.replace(0, written, data, 0, written);
			if (partial.data != prefix && !(written == data.size() && partial.data == data)) { fail("versionChanged"); }
			if (partial.data != original.data) {
				size_t restored = 0;
				writeFileBytes(file.get(), original.data, restored);
			}
			if (snapshot(dirs, name, file.get(), limit, original.identity).data != original.data) { fail("io"); }
			recovery.remove();
		} catch (...) {
			recovery.keep();
			fail("incomplete", recovery.name);
		}
		fail("io");
	}
	try {
		auto result = published(dirs, name, file, original.identity, data);
		recovery.remove();
		return result;
	} catch (...) {
		recovery.keep();
		fail("incomplete", recovery.name);
	}
}

void removeVerified(const Directories &dirs, const wstring &name, Handle &file, const Snapshot &original) {
	const auto current = snapshot(dirs, name, file.get(), limit, original.identity);
	if (current.version != original.version) { fail("versionChanged"); }
	discard(file.get());
	try {
		file.close();
		dirs.verify();
		if (relative(dirs.parent(), name, 0, sharing | FILE_SHARE_DELETE, openExisting, 0).get()) { fail("incomplete"); }
	} catch (...) { fail("incomplete"); }
}

size_t number(const char *text, size_t maximum) {
	size_t result = 0;
	if (!*text) { fail("invalidTarget"); }
	for (; *text; ++text) {
		if (*text < '0' || *text > '9') { fail("invalidTarget"); }
		result = result * 10 + static_cast<size_t>(*text - '0');
		if (result > maximum) { fail("invalidTarget"); }
	}
	return result;
}

string receive(size_t size) {
	string bytes(size, '\0');
	if (size && std::fread(bytes.data(), 1, size, stdin) != size) { fail("io"); }
	return bytes;
}

bool token(const string &value) {
	return value.size() == 64 && value.find_first_not_of("0123456789abcdef") == string::npos;
}

Receipt success(Snapshot snapshot, bool bound = false) {
	return {(bound ? "bound " : "ok ") + snapshot.identity + " " + snapshot.version, std::move(snapshot.data)};
}

// Main-process Git plumbing holds this pipe open while it inspects a
// checkout. Only the fixed administrative directories are eligible. This
// operation never returns file data, accepts Git commands or grants a
// general read of .git through the file API.
void ownedAdmin(HANDLE handle) {
	HANDLE tokenValue{};
	if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &tokenValue)) { fail("io"); }
	Handle tokenHandle(tokenValue);
	DWORD size = 0;
	GetTokenInformation(tokenHandle.get(), TokenUser, nullptr, 0, &size);
	if (!size || size > 65536) { fail("io"); }
	std::vector<BYTE> user(size);
	if (!GetTokenInformation(tokenHandle.get(), TokenUser, user.data(), size, &size)) { fail("io"); }
	const auto sid = reinterpret_cast<TOKEN_USER *>(user.data())->User.Sid;
	auto flags = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
	size = 0;
	GetKernelObjectSecurity(handle, flags, nullptr, 0, &size);
	if (!size || size > 1024 * 1024) { fail("io"); }
	std::vector<BYTE> descriptor(size);
	if (!GetKernelObjectSecurity(handle, flags, descriptor.data(), size, &size)) { fail("io"); }
	PSID owner{};
	PACL acl{};
	BOOL present{}, inherited{};
	if (!GetSecurityDescriptorOwner(descriptor.data(), &owner, &inherited) || !owner
		|| !GetSecurityDescriptorDacl(descriptor.data(), &present, &acl, &inherited) || !present || !acl || !IsValidAcl(acl)) {
		fail("invalidTarget");
	}
	BOOL administrator{};
	if (!EqualSid(owner, sid) && (!IsWellKnownSid(owner, WinBuiltinAdministratorsSid)
		|| !CheckTokenMembership(nullptr, owner, &administrator) || !administrator)) { fail("invalidTarget"); }
	// Reject writable administrative directories shared with other users.
	// Unknown grant types cannot establish a private checkout.
	for (DWORD i = 0; i < acl->AceCount; ++i) {
		void *entry{};
		if (!GetAce(acl, i, &entry)) { fail("io"); }
		const auto header = static_cast<ACE_HEADER *>(entry);
		if ((header->AceFlags & INHERIT_ONLY_ACE) || header->AceType == ACCESS_DENIED_ACE_TYPE) { continue; }
		if (header->AceType != ACCESS_ALLOWED_ACE_TYPE) { fail("invalidTarget"); }
		const auto grant = static_cast<ACCESS_ALLOWED_ACE *>(entry);
		if (!(grant->Mask & (GENERIC_WRITE | GENERIC_ALL | DELETE | WRITE_DAC | WRITE_OWNER | FILE_ADD_FILE
			| FILE_ADD_SUBDIRECTORY | FILE_DELETE_CHILD | FILE_WRITE_ATTRIBUTES | FILE_WRITE_EA))) { continue; }
		const auto principal = &grant->SidStart;
		if (!EqualSid(principal, sid) && !IsWellKnownSid(principal, WinBuiltinAdministratorsSid)
			&& !IsWellKnownSid(principal, WinLocalSystemSid)) { fail("invalidTarget"); }
	}
}

Receipt holdGitDirectory(const wstring &root, const wstring &path, bool reserve) {
	Directories dirs(root);
	if (reserve) {
		// Host-generated sibling name only. No existing entry may be adopted.
		validate(path);
		const auto suffix = path.rfind(L"-studio-");
		if (!suffix || suffix == wstring::npos || suffix + 16 != path.size()
			|| path.find_first_not_of(L"0123456789abcdef", suffix + 8) != wstring::npos) { fail("invalidTarget"); }
		PrivateAcl acl(true, true);
		if (!dirs.enter(path, createNew, 0, acl.get())) { fail("identityChanged"); }
	} else if (path != L"workspace") {
		if (!dirs.enter(L".git", openExisting, READ_CONTROL)) { fail("notFound"); }
		ownedAdmin(dirs.parent());
		if (path != L"repository") {
			if (path.rfind(L"worktrees/", 0) != 0) { fail("invalidTarget"); }
			const auto registration = path.substr(10);
			validate(registration);
			if (!dirs.enter(L"worktrees", openExisting, READ_CONTROL)) { fail("notFound"); }
			ownedAdmin(dirs.parent());
			if (!dirs.enter(registration, openExisting, READ_CONTROL)) { fail("notFound"); }
			ownedAdmin(dirs.parent());
		}
	}
	dirs.verify();
	if (std::fputs("held\n", stdout) == EOF || std::fflush(stdout) || std::fgetc(stdin) != '!') { fail("io"); }
	dirs.verify();
	return {"released", {}};
}

Receipt run(int argc, char **argv) {
	if (argc != 9 || string(argv[8]) != "v1") { fail("invalidTarget"); }
	const string op = argv[1], identity = argv[6], version = argv[7];
	const auto root = utf16(receive(number(argv[2], 4096)));
	const auto path = utf16(receive(number(argv[3], 4096)));
	const auto budget = number(argv[4], limit);
	const string data = receive(number(argv[5], limit));
	if (op == "holdGitDirectory" || op == "reserveGitCheckout") {
		if (budget || !data.empty() || identity != "-" || version != "-") { fail("invalidTarget"); }
		return holdGitDirectory(root, path, op == "reserveGitCheckout");
	}
	const bool creation = op == "create" || op == "createBound" || op == "probeParent";
	const bool probe = op == "probeFile" || op == "probeParent";
	const bool change = op == "update" || op == "remove";
	const bool needsIdentity = change || op == "createBound" || op == "readBound";
	if (op == "createCheckout") { fail("unsupported"); }
	if ((!creation && !change && !probe && op != "read" && op != "readBound")
		|| (needsIdentity ? !token(identity) : identity != "-") || (change ? !token(version) : version != "-")
		|| (probe && budget) || (!data.empty() && op != "update" && op != "create" && op != "createBound")
		|| data.size() > budget) { fail("invalidTarget"); }
	auto parts = components(path, L'/');
	const auto name = parts.back();
	parts.pop_back();
	Directories dirs(root);
	size_t depth = 0;
	while (depth < parts.size() && dirs.enter(parts[depth])) { ++depth; }
	if (creation) {
		const bool leaf = depth == parts.size();
		const auto parent = dirs.creationIdentity(path, leaf ? name : parts[depth], leaf);
		if (op == "probeParent") { return {"parent " + parent, {}}; }
		if (op == "createBound" && parent != identity) { fail("identityChanged"); }
		for (; depth < parts.size(); ++depth) {
			dirs.verify();
			if (!dirs.enter(parts[depth], createNew)) { fail("identityChanged"); }
		}
		return success(create(dirs, name, data));
	}
	if (depth != parts.size()) { fail("notFound"); }
	ACCESS_MASK access = probe ? 0 : GENERIC_READ;
	if (op == "update") { access |= GENERIC_WRITE; }
	if (op == "remove") { access |= DELETE; }
	// Hold a non-delete-sharing handle through verification and commit. A
	// DELETE disposition applies to this handle only, never to a reopened path.
	auto file = relative(dirs.parent(), name, access, op == "remove" ? 0 : FILE_SHARE_READ, openExisting, nonDirectoryFile);
	if (!file.get()) { fail("notFound"); }
	if (probe) {
		const auto info = metadata(file.get(), false);
		canonical(file.get(), dirs.child(name));
		dirs.verify();
		return {"binding " + binding(dirs.identity(name, info), info), {}};
	}
	const bool bound = op == "readBound";
	auto original = snapshot(dirs, name, file.get(), budget, change ? identity : "", bound ? identity : "");
	if (change && original.version != version) { fail("versionChanged"); }
	if (op == "update") { return success(update(dirs, name, file, original, data)); }
	if (op == "remove") { removeVerified(dirs, name, file, original); }
	return success(std::move(original), bound);
}
} // namespace

int main(int argc, char **argv) {
	// The v1 pipe is binary, including the single LF terminating the header.
	if (_setmode(_fileno(stdin), _O_BINARY) == -1 || _setmode(_fileno(stdout), _O_BINARY) == -1) { return 1; }
	try {
		const auto result = run(argc, argv);
		if (std::printf("%s\n", result.header.c_str()) < 0) { return 1; }
		if (!result.data.empty() && std::fwrite(result.data.data(), 1, result.data.size(), stdout) != result.data.size()) { return 1; }
	} catch (const Failure &error) {
		std::printf("err %s %s\n", error.reason, error.recovery.c_str());
	} catch (...) { std::printf("err io\n"); }
	return std::fflush(stdout) == 0 ? 0 : 1;
}

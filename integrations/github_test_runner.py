#!/usr/bin/env python3
"""Source-only, offline Node test executor for a disposable credential-free Linux host.

No shell, HTTP listener, checkout, package install, Git credential or cloud API.
Run `python3 integrations/github_test_runner.py --run snapshot.json`.
This is an optional LOCAL execution path; it does not provision a service binding.
"""
import argparse
import ctypes
import ctypes.util
import errno
import json
import os
from pathlib import Path
import re
import resource
import selectors
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time

MAX_INPUT = 1200000
MAX_OUTPUT = 24000


class Comparison(ctypes.Structure):
    _fields_ = [("arg", ctypes.c_uint), ("op", ctypes.c_uint),
                ("a", ctypes.c_uint64), ("b", ctypes.c_uint64)]


class Header(ctypes.Structure):
    _fields_ = [("version", ctypes.c_uint32), ("pid", ctypes.c_int)]


class Data(ctypes.Structure):
    _fields_ = [("effective", ctypes.c_uint32), ("permitted", ctypes.c_uint32), ("inheritable", ctypes.c_uint32)]


def validate(value):
    if not isinstance(value, dict) or set(value) != {"version", "commit", "command", "files"} or value["version"] != 1:
        raise ValueError("Use the version-1 source-only runner envelope.")
    if not isinstance(value["commit"], str) or not re.fullmatch(r"[a-f0-9]{40}", value["commit"]):
        raise ValueError("Tests must identify an immutable commit SHA.")
    if not isinstance(value["command"], str) or len(value["command"]) > 500:
        raise ValueError("Use node --test, optionally followed by exact test file paths.")
    args = shlex.split(value["command"])
    if args[:2] != ["node", "--test"] or any(arg.startswith("-") for arg in args[2:]):
        raise ValueError("Only node --test and optional exact test paths are supported; no shell/options.")
    files = value["files"]
    if not isinstance(files, list) or not 1 <= len(files) <= 60:
        raise ValueError("Provide 1–60 regular UTF-8 source files.")
    seen = set()
    total = 0
    for file in files:
        if not isinstance(file, dict) or set(file) != {"path", "content"}:
            raise ValueError("Only source path/content pairs are accepted.")
        path = file["path"]
        if not isinstance(path, str) or not re.fullmatch(r"[A-Za-z0-9_./@ -]{1,500}", path):
            raise ValueError("Invalid source path.")
        parts = path.split("/")
        if any(part in ("", ".", "..", ".git") for part in parts) or path in seen:
            raise ValueError("No traversal, .git paths, directories or duplicate files.")
        if not isinstance(file["content"], str):
            raise ValueError("Sources must be regular UTF-8 text, never archives or symlinks.")
        size = len(file["content"].encode("utf-8"))
        if size > 65536:
            raise ValueError("A source file exceeds 64 KiB.")
        total += size
        seen.add(path)
    if total > 1048576 or any(arg not in seen for arg in args[2:]):
        raise ValueError("Snapshot exceeds 1 MiB or names an absent test path.")
    return args[2:]


def copy_runtime(root, node):
    """Only trusted host runtime + its linked libraries, never a host mount."""
    paths = {str(Path(node).resolve())}
    result = subprocess.run(["ldd", node], check=True, capture_output=True, text=True,
                            env={"PATH": "/usr/bin:/bin"}, timeout=5)
    for line in result.stdout.splitlines():
        match = re.search(r"(/[^\s()]+)", line)
        if match:
            paths.add(match.group(1))
    for source in paths:
        destination = root / source.lstrip("/")
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, destination)
        destination.chmod(0o555)
    # Always expose exactly one stable executable location inside the jail.
    destination = root / "usr/bin/node"
    destination.parent.mkdir(parents=True, exist_ok=True)
    if not destination.exists():
        shutil.copyfile(node, destination)
        destination.chmod(0o555)


def confined_file(root, relative):
    """Canonical confinement is enforced at the filesystem sink as well as parsing."""
    if not isinstance(relative, str) or not re.fullmatch(r"[A-Za-z0-9_./@ -]{1,500}", relative):
        raise ValueError("Invalid source path.")
    if relative.startswith("-") or any(part in ("", ".", "..", ".git") for part in relative.split("/")):
        raise ValueError("Invalid source path components.")
    base = root.resolve()
    destination = (base / relative).resolve()
    if not destination.is_relative_to(base) or destination == base:
        raise ValueError("Source path escapes its private snapshot.")
    return destination


def seccomp(libc, sec):
    """Inherited deny rules; clone only for runtime threads, never processes."""
    sec.seccomp_init.restype = ctypes.c_void_p
    sec.seccomp_init.argtypes = [ctypes.c_uint32]
    sec.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    sec.seccomp_rule_add.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint]
    sec.seccomp_load.argtypes = [ctypes.c_void_p]
    sec.seccomp_release.argtypes = [ctypes.c_void_p]
    context = sec.seccomp_init(0x7FFF0000)  # SCMP_ACT_ALLOW
    if not context:
        raise RuntimeError("Cannot allocate syscall filter.")
    deny = 0x00050000 | errno.EPERM
    try:
        names = ("socket connect bind listen accept accept4 sendto recvfrom mount umount2 "
                 "pivot_root chroot unshare setns ptrace process_vm_readv process_vm_writev "
                 "bpf perf_event_open keyctl add_key request_key open_by_handle_at "
                 "init_module finit_module delete_module reboot kexec_load swapon swapoff "
                 "setuid setgid setreuid setregid setresuid setresgid setgroups capset "
                 "chmod fchmod fchmodat fchmodat2 fork vfork").split()
        for name in names:
            syscall = sec.seccomp_syscall_resolve_name(name.encode())
            if syscall >= 0 and sec.seccomp_rule_add(context, deny, syscall, 0) != 0:
                raise RuntimeError("Cannot install syscall deny rule.")
        # clone3 cannot be inspected (its flags live behind a pointer). ENOSYS
        # makes glibc fall back to clone, whose flags are checked below.
        syscall = sec.seccomp_syscall_resolve_name(b"clone3")
        if syscall >= 0 and sec.seccomp_rule_add(context, 0x00050000 | errno.ENOSYS, syscall, 0) != 0:
            raise RuntimeError("Cannot restrict clone3.")
        sec.seccomp_rule_add_array.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int,
                                              ctypes.c_uint, ctypes.POINTER(Comparison)]
        # Block clone unless CLONE_THREAD is present. Threads inherit the jail.
        check = Comparison(0, 7, 0x10000, 0)  # SCMP_CMP_MASKED_EQ
        if sec.seccomp_rule_add_array(context, deny, sec.seccomp_syscall_resolve_name(b"clone"), 1, ctypes.byref(check)) != 0:
            raise RuntimeError("Cannot restrict process creation.")
        if libc.prctl(38, 1, 0, 0, 0) != 0 or sec.seccomp_load(context) != 0:
            raise RuntimeError("Cannot activate no-new-privileges/syscall filter.")
    finally:
        sec.seccomp_release(context)


def child(root):
    # Called only by the trusted parent under a fresh user/mount/PID/network
    # namespace. No untrusted code runs before every check succeeds.
    libc = ctypes.CDLL(None, use_errno=True)
    root = Path(root).resolve()
    if os.getpid() != 1:
        raise RuntimeError("Fresh PID namespace required; refusing execution.")
    if root.parent != Path("/tmp") or not re.fullmatch(r"router-tests-[A-Za-z0-9_-]+", root.name) or not root.is_dir():
        raise RuntimeError("Only the parent's private temporary snapshot is accepted.")
    control = root / ".router-runtime.json"
    if not control.is_file() or control.is_symlink() or control.stat().st_size > 32000:
        raise RuntimeError("Missing private runtime control.")
    paths = json.loads(control.read_text())
    if not isinstance(paths, list) or len(paths) > 60:
        raise RuntimeError("Invalid runtime test paths.")
    for path in paths:
        if not confined_file(root / "workspace", path).is_file():
            raise RuntimeError("Test path is absent from the snapshot.")
    # Bounded writable scratch; the copied runtime and source stay read-only.
    scratch = root / "scratch"
    if libc.mount(b"tmpfs", str(scratch).encode(), b"tmpfs", 2 | 4,
                  b"size=16m,mode=0700") != 0:  # MS_NOSUID | MS_NODEV
        raise RuntimeError("Private bounded scratch mount failed.")
    sec = ctypes.util.find_library("seccomp")
    if not sec:
        raise RuntimeError("libseccomp is required.")
    # Resolve/load seccomp before chroot hides the host library catalogue.
    library = ctypes.CDLL(sec, use_errno=True)
    # ctypes caches the handle; seccomp() will use this absolute copied path.
    os.environ.clear()
    # Keep only fds 0/1/2; there is no inherited directory descriptor.
    os.closerange(3, 1024)
    resource.setrlimit(resource.RLIMIT_CPU, (3, 3))
    resource.setrlimit(resource.RLIMIT_AS, (2 * 1024**3, 2 * 1024**3))
    resource.setrlimit(resource.RLIMIT_FSIZE, (1024**2, 1024**2))
    resource.setrlimit(resource.RLIMIT_NOFILE, (32, 32))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_NPROC, (32, 32))
    # Build and activate the filter before chroot (trusted setup still needs
    # chroot); load it immediately after the filesystem boundary instead.
    # Libraries are copied below solely for trusted filter setup.
    os.chroot(root)
    os.chdir("/workspace")
    # Disable uid-0 special capability semantics, lock it, drop the bounding
    # set and all effective/permitted/inheritable capabilities before exec.
    if libc.prctl(28, 3, 0, 0, 0) != 0:  # SECBIT_NOROOT | LOCKED
        raise RuntimeError("Cannot disable root capability semantics.")
    for capability in range(41):
        libc.prctl(24, capability, 0, 0, 0)  # PR_CAPBSET_DROP
    header, data = Header(0x20080522, 0), (Data * 2)()
    if libc.capset(ctypes.byref(header), ctypes.byref(data)) != 0:
        raise RuntimeError("Cannot drop process capabilities.")
    # Use the already loaded handle, not a subprocess/lib lookup in the jail.
    seccomp(libc, library)
    os.execve("/usr/bin/node", ["/usr/bin/node", "--max-old-space-size=64",
              "--test", "--experimental-test-isolation=none", "--", *paths],
              {"PATH": "/usr/bin", "HOME": "/scratch", "TMPDIR": "/scratch", "LANG": "C.UTF-8"})


def execute(value):
    paths = validate(value)
    if sys.platform != "linux":
        raise RuntimeError("Linux user/mount/PID/network namespaces and libseccomp are required.")
    node, unshare = shutil.which("node"), shutil.which("unshare")
    if not node or not unshare or not ctypes.util.find_library("seccomp"):
        raise RuntimeError("Install trusted Node 22+, util-linux unshare and libseccomp; execution refused.")
    with tempfile.TemporaryDirectory(prefix="router-tests-", dir="/tmp") as temporary:
        root = Path(temporary)
        copy_runtime(root, node)
        # Trusted setup library for the child; not a host mount.
        sec = ctypes.util.find_library("seccomp")
        library = next((p for p in (Path("/lib/x86_64-linux-gnu") / sec,
                       Path("/usr/lib/x86_64-linux-gnu") / sec) if p.exists()), None)
        if not library:
            raise RuntimeError("This reference runner requires x86_64 libseccomp.")
        target = root / "lib/x86_64-linux-gnu" / sec
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(library, target)
        target.chmod(0o555)
        (root / "workspace").mkdir()
        for file in value["files"]:
            destination = confined_file(root / "workspace", file["path"])
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_text(file["content"], encoding="utf-8")
            destination.chmod(0o444)
        (root / "scratch").mkdir()
        control = root / ".router-runtime.json"
        control.write_text(json.dumps(paths))
        control.chmod(0o444)
        for directory in sorted((p for p in root.rglob("*") if p.is_dir()), reverse=True):
            directory.chmod(0o555)
        root.chmod(0o555)
        command = [unshare, "--user", "--map-root-user", "--mount", "--pid", "--fork",
                   "--net", "--ipc", "--uts", "--kill-child=SIGKILL",
                   sys.executable, str(Path(__file__).resolve()), "--child", str(root)]
        process = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                   stderr=subprocess.STDOUT, env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"},
                                   start_new_session=True, close_fds=True)
        output, timed_out, truncated = bytearray(), False, False
        selector = selectors.DefaultSelector()
        selector.register(process.stdout, selectors.EVENT_READ)
        deadline = time.monotonic() + 8
        while selector.get_map():
            if time.monotonic() > deadline:
                timed_out = True
                os.killpg(process.pid, signal.SIGKILL)
                break
            for key, _ in selector.select(0.1):
                chunk = os.read(key.fileobj.fileno(), 4096)
                if not chunk:
                    selector.unregister(key.fileobj)
                    break
                output.extend(chunk)
                if len(output) > MAX_OUTPUT:
                    truncated = True
                    os.killpg(process.pid, signal.SIGKILL)
                    selector.unregister(key.fileobj)
                    break
        process.wait(timeout=3)
        selector.close()
        # Directory mode is reset only by trusted parent after the child exits.
        root.chmod(0o700)
        return {"commit": value["commit"], "exit_code": 124 if timed_out else process.returncode,
                "output": output[:MAX_OUTPUT].decode("utf-8", errors="replace"),
                "timed_out": timed_out, "truncated": truncated,
                "isolation": "fresh Linux user/mount/PID/network namespaces; source-only chroot; no capabilities; seccomp"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run", metavar="SNAPSHOT_JSON")
    parser.add_argument("--child", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.child:
        child(args.child)
        return
    if not args.run:
        parser.error("Use --run SNAPSHOT_JSON on a disposable credential-free Linux host.")
    try:
        if args.run == "-":
            raw = sys.stdin.buffer.read(MAX_INPUT + 1)
        else:
            # A model-suggested CLI argument must never read an arbitrary host
            # path. Only a regular JSON snapshot within the invocation folder.
            folder = Path.cwd().resolve()
            snapshot_file = (folder / args.run).resolve()
            if not snapshot_file.is_relative_to(folder) or snapshot_file.suffix != ".json" or not snapshot_file.is_file():
                raise ValueError("Use a regular snapshot.json within the current folder, or stdin.")
            if snapshot_file.stat().st_size > MAX_INPUT:
                raise ValueError("Snapshot input is too large.")
            raw = snapshot_file.read_bytes()
        if len(raw) > MAX_INPUT:
            raise ValueError("Snapshot input is too large.")
        result = execute(json.loads(raw))
    except Exception as error:
        result = {"exit_code": 125, "output": "Execution refused: " + str(error)}
    print(json.dumps(result))
    sys.exit(0 if result["exit_code"] == 0 else 1)


if __name__ == "__main__":
    main()

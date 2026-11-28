"""Populate a *new*, indexed linked worktree. Exit 78 only before any worker file was copied."""
import ctypes
import errno
import fcntl
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile


def native_copy(src, dst):
    if sys.platform == 'darwin':
        if clonefile(os.fsencode(src), os.fsencode(dst), 0):
            code = ctypes.get_errno()
            raise OSError(code, os.strerror(code), str(src))
    else:  # Linux FICLONE: fail rather than silently copying or hard-linking.
        with open(src, 'rb') as source, open(dst, 'xb') as target:
            fcntl.ioctl(target, 0x40049409, source.fileno())
        shutil.copymode(src, dst)


def populate(base, target):
    # One rolling, private seed per worker volume/repository. flock also coordinates
    # other Pi processes and is automatically released on timeout or host death.
    cache = target.parent / '.pi-delegation-cow-v1'
    cache.mkdir(mode=0o700, exist_ok=True)
    if cache.is_symlink() or cache.stat().st_uid != os.getuid() or cache.stat().st_mode & 0o077:
        raise RuntimeError('Unsafe CoW cache directory: ' + str(cache))
    with tempfile.TemporaryDirectory(dir=cache) as probe:
        src = Path(probe) / 'probe'
        src.write_bytes(b'clone')
        try:
            native_copy(src, src.with_suffix('.copy'))
        except OSError as e:
            if e.errno not in (errno.ENOSYS, errno.ENOTSUP, errno.ENOTTY, errno.EXDEV, errno.EINVAL):
                raise
            return 78
    seed, ready, index = cache / 'files', cache / 'ready', cache / 'index'
    def matches():
        return ready.is_file() and ready.read_text() == base
    with open(cache / 'lock', 'a+b') as lock:
        while True:
            fcntl.flock(lock, fcntl.LOCK_SH)
            if matches():
                break
            fcntl.flock(lock, fcntl.LOCK_UN)
            fcntl.flock(lock, fcntl.LOCK_EX)
            if not matches():
                # The seed has its own index, not the parent's or the worker's. Moving
                # it to another commit keeps unchanged files (and their shared blocks).
                # Invalidate before writing; rebuild from scratch after an interruption.
                incremental = ready.is_file() and index.is_file() and seed.is_dir()
                if ready.exists():
                    ready.unlink()
                if not incremental:
                    if seed.exists():
                        shutil.rmtree(seed)
                    for stale in (index, cache / 'index.lock'):
                        if stale.exists():
                            stale.unlink()
                    seed.mkdir(mode=0o700)
                gitdir = subprocess.check_output(['git', 'rev-parse', '--absolute-git-dir'], cwd=target, text=True).rstrip('\n')
                env = dict(os.environ, GIT_DIR=gitdir, GIT_WORK_TREE=str(seed), GIT_INDEX_FILE=str(index))
                subprocess.run(['git', '-c', 'core.fsmonitor=false', '-c', 'core.splitIndex=false',
                                'read-tree', '--reset', '-u', base], cwd=seed, env=env, check=True)
                ready.write_text(base)
            # Keep the exclusive lock for this first clone; warm clones share a read lock.
            break
        for directory, dirs, files in os.walk(seed):
            source = Path(directory)
            dest = target / source.relative_to(seed)
            for name in dirs + files:
                if name.lower() == '.git':
                    raise RuntimeError('Unexpected Git metadata in CoW seed')
                src, dst = source / name, dest / name
                mode = src.lstat().st_mode
                if stat.S_ISLNK(mode):
                    dst.symlink_to(os.readlink(src))
                elif stat.S_ISDIR(mode):
                    dst.mkdir()
                elif stat.S_ISREG(mode):
                    native_copy(src, dst)
                else:
                    raise RuntimeError('Unexpected special file in CoW seed')
    return 0


if __name__ == '__main__':
    if sys.platform == 'darwin':
        clonefile = ctypes.CDLL(None, use_errno=True).clonefile
        clonefile.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_int]
    sys.exit(populate(sys.argv[1], Path(sys.argv[2])))

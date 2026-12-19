"""Scanner: capture-ALL walk of each store tree, minus exclude globs.

- relpath is POSIX (forward slashes), relative to the store root.
- *.sqlite files are snapshot-copied via the sqlite3 backup API and the snapshot bytes
  are what get hashed/uploaded under the original relpath (never read a live DB directly).
- Live-file race: stat first, read exactly st_size bytes, hash THAT buffer. A file that
  grows between stat and read yields the captured prefix; uploaded_size == bytes sent.
"""

from __future__ import annotations

import fnmatch
import hashlib
import os
import sqlite3
import stat
import tempfile
import time
import urllib.parse
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator

# Snapshot deadline: a DB held in BEGIN EXCLUSIVE would otherwise block backup() forever
# while the run holds the overlap lock. Past this we abort and skip the file this run.
SNAPSHOT_DEADLINE_S = 30.0
SNAPSHOT_PAGES = 128  # copy this many pages per backup step, so the progress abort fires often

# Snapshot outcomes. Only NOT_A_DB is safe to raw-capture; LOCKED/FAILED are real databases
# we couldn't snapshot this run, so they are skipped (never raw-upload a WAL-inconsistent DB).
SNAPSHOT_OK = "ok"
SNAPSHOT_NOT_A_DB = "not_a_db"       # source isn't a database -> raw capture is safe
SNAPSHOT_LOCKED = "locked_timeout"   # source held (BEGIN EXCLUSIVE) -> skip + event
SNAPSHOT_FAILED = "snapshot_failed"  # valid DB but backup failed (e.g. dst ENOSPC) -> skip + event

SQLITE_NOTADB = 26  # sqlite_errorcode for "file is not a database"


def _is_not_a_db_error(e: sqlite3.Error) -> bool:
    """True only for the "file is not a database" error, distinguishing a genuine non-DB from
    any other failure (locked, I/O, disk full). Uses sqlite_errorcode (Python 3.11+), falling
    back to a message sniff on the floor version."""
    code = getattr(e, "sqlite_errorcode", None)
    if code is not None:
        return code == SQLITE_NOTADB
    return "not a database" in str(e).lower()

# A directory is pruned during the walk iff a direct child file would be excluded. This
# neutral probe name can't accidentally match a filename glob (*.key, *-wal, .credentials…)
# but still matches every subtree pattern (cache/**) and the oauth* candidate.
_DIR_PROBE = "\x00"


def path_matches(relpath: str, pattern: str) -> bool:
    """Exclude match on a POSIX relpath. Filename-only patterns match the basename at any
    depth; patterns containing a slash match the full relative path. A leading ``**/`` is
    optional, so ``**/oauth*`` also catches a root-level ``oauth.json``.

    Matching is CASE-INSENSITIVE (both sides lowercased, fnmatchcase to avoid Windows double
    normalization), so ``ID_RSA.PEM`` / ``AUTH.JSON`` are excluded by ``*.pem`` / ``auth.json``
    on Linux too — differently-cased credential files must never slip through."""
    relpath = relpath.lower()
    pattern = pattern.lower()
    base = relpath.rsplit("/", 1)[-1]
    if pattern.startswith("**/"):
        root_pattern = pattern[3:]
        return (
            fnmatch.fnmatchcase(relpath, pattern)
            or fnmatch.fnmatchcase(relpath, root_pattern)
            or fnmatch.fnmatchcase(base, root_pattern)
        )
    candidate = relpath if "/" in pattern else base
    return fnmatch.fnmatchcase(candidate, pattern)


def first_matching_pattern(relpath: str, patterns: list[str]) -> str | None:
    for pat in patterns:
        if path_matches(relpath, pat):
            return pat
    return None


@dataclass
class ScanItem:
    store: str
    relpath: str
    size: int          # bytes to hash/send: st_size at stat time, or snapshot size
    mtime_ns: int      # from the ORIGINAL file, so change-detection tracks the live file
    source_path: Path  # where to read the bytes from (original file or snapshot temp file)
    is_snapshot: bool


def _safe_unlink(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


# Reparse tags (Windows SDK winnt.h; CPython's stat module exports none of them) whose files
# lstat reports as regular but that cannot be opened and read as files: AF_UNIX sockets (e.g.
# codex's app-server-daemon socket) and WSL's LX symlink/FIFO/character/block-device entries.
_UNOPENABLE_REPARSE_TAGS = frozenset({
    0x80000023,  # IO_REPARSE_TAG_AF_UNIX
    0xA000001D,  # IO_REPARSE_TAG_LX_SYMLINK
    0x80000024,  # IO_REPARSE_TAG_LX_FIFO
    0x80000025,  # IO_REPARSE_TAG_LX_CHR
    0x80000026,  # IO_REPARSE_TAG_LX_BLK
})

# Directory-entry kinds (enum, not a bool): only ENTRY_REGULAR is captured.
ENTRY_REGULAR = "regular"
ENTRY_NOT_REGULAR = "not_regular"  # symlink, socket, FIFO, device, unopenable reparse point
ENTRY_GONE = "gone"                # lstat: FileNotFoundError (deleted since listing)
ENTRY_UNREADABLE = "unreadable"    # lstat: any other OSError (permission, EIO, sharing)

# Per-store walk outcome (enum). Only a complete walk proves an unseen file is gone.
WALK_COMPLETE = "complete"
WALK_INCOMPLETE = "incomplete"     # missing root, walk_error, or an unreadable entry


def _entry_kind(path: Path, root: Path | None = None) -> str:
    """Classify a walked entry from ONE lstat.

    Symlinks, sockets and FIFOs fail S_ISREG. On Windows, AF_UNIX sockets and WSL LX special
    files are reparse points that lstat still reports as regular files, and opening them fails;
    their reparse tag excludes them. Other reparse points (OneDrive/cloud placeholders, dedup
    files) hold real transcripts and stay. POSIX stat results have no st_reparse_tag, so that
    check is inert there.
    """
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        # Gone only if the directory no longer lists it; a MAX_PATH miss proves nothing.
        return ENTRY_GONE if path_vanished(path, root) else ENTRY_UNREADABLE
    except OSError:
        return ENTRY_UNREADABLE
    if getattr(st, "st_reparse_tag", 0) in _UNOPENABLE_REPARSE_TAGS:
        return ENTRY_NOT_REGULAR
    return ENTRY_REGULAR if stat.S_ISREG(st.st_mode) else ENTRY_NOT_REGULAR


def path_vanished(path: str | os.PathLike, stop_at: str | os.PathLike | None = None) -> bool:
    """True only when the entry is proven gone: the nearest ancestor that still lists cleanly no
    longer contains the topmost missing directory on the way down to it.

    A FileNotFoundError alone is not proof. Windows also maps ERROR_PATH_NOT_FOUND (WinError 3)
    to it for a path past MAX_PATH, where the entry still exists and its transcripts would be
    lost without a signal. Listing an ancestor tells those cases apart: a too-long path is still
    listed by its first short-enough ancestor.

    A tool that prunes a whole subtree (agy's brain/<uuid>/...) removes the parent along with the
    entry, so the check climbs while a parent is itself missing. It never climbs to or above
    ``stop_at`` (the store root): a vanished store root is not churn inside the store.
    """
    cur = Path(path)
    stop = Path(stop_at) if stop_at is not None else None
    if not cur.name or cur.name in (".", "..") or cur.parent == cur:
        return False
    if stop is not None and (cur == stop or stop not in cur.parents):
        return False
    while True:
        try:
            names = os.listdir(cur.parent)
        except FileNotFoundError:
            parent = cur.parent
            if parent == stop or parent.parent == parent:
                return False
            cur = parent
            continue
        except OSError:
            return False
        return cur.name not in names


def _snapshot_sqlite(src: Path, dst: Path, deadline_s: float = SNAPSHOT_DEADLINE_S) -> str:
    """Bounded consistent snapshot via the backup API. Returns one of SNAPSHOT_OK /
    SNAPSHOT_NOT_A_DB / SNAPSHOT_LOCKED / SNAPSHOT_FAILED.

    The progress callback fires after every backup step, including on SQLITE_BUSY retries,
    so a source held in BEGIN EXCLUSIVE hits the deadline and aborts (SNAPSHOT_LOCKED)
    instead of hanging while the run holds the overlap lock. Only a genuine "file is not a
    database" error is SNAPSHOT_NOT_A_DB (safe to raw-capture); any OTHER post-open failure
    (dst ENOSPC, I/O error, ...) is SNAPSHOT_FAILED so the live DB is never raw-uploaded.
    """
    # Percent-encode the path: an unencoded '?' or '#' in the filename is parsed as a URI
    # query/fragment, so 'weird?name.sqlite' would open an EMPTY 'weird' DB (silent data loss).
    uri = "file:" + urllib.parse.quote(src.as_posix(), safe="/:") + "?mode=ro"
    try:
        src_conn = sqlite3.connect(uri, uri=True, timeout=deadline_s)
    except sqlite3.Error as e:
        return SNAPSHOT_NOT_A_DB if _is_not_a_db_error(e) else SNAPSHOT_FAILED
    deadline = time.monotonic() + deadline_s

    def _progress(_status, _remaining, _total):
        if time.monotonic() > deadline:
            raise TimeoutError("sqlite snapshot exceeded deadline")

    try:
        busy_ms = min(1000, max(1, int(deadline_s * 1000)))
        sleep_s = min(0.1, max(0.005, deadline_s / 4))
        src_conn.execute(f"PRAGMA busy_timeout = {busy_ms}")
        dst_conn = sqlite3.connect(str(dst))
        try:
            dst_conn.execute("PRAGMA synchronous = OFF")
            with dst_conn:
                src_conn.backup(dst_conn, pages=SNAPSHOT_PAGES, progress=_progress, sleep=sleep_s)
        finally:
            dst_conn.close()
    except TimeoutError:
        return SNAPSHOT_LOCKED
    except sqlite3.Error as e:
        return SNAPSHOT_NOT_A_DB if _is_not_a_db_error(e) else SNAPSHOT_FAILED
    finally:
        src_conn.close()
    return SNAPSHOT_OK


def read_exact(path: Path, size: int) -> bytes:
    """Reader seam: read AT MOST size bytes (prefix capture on a growing file)."""
    with open(path, "rb") as f:
        return f.read(size)


def read_range(path: Path, offset: int, length: int) -> bytes:
    """Read a byte slice [offset, offset+length) — one multipart part — without materializing the
    whole file. The file is append-only and we only ever read within the [0, size) prefix captured
    at scan time, so every slice is stable even if the live file keeps growing."""
    with open(path, "rb") as f:
        f.seek(offset)
        return f.read(length)


def hash_file_prefix(path: Path, size: int) -> str:
    """Stream the first `size` bytes and return their sha256 without holding them in memory.

    Used by backfill so hashing the corpus never materializes it. Reads AT MOST size bytes,
    so growing-file prefix semantics match read_exact.
    """
    h = hashlib.sha256()
    remaining = size
    with open(path, "rb") as f:
        while remaining > 0:
            chunk = f.read(min(65536, remaining))
            if not chunk:
                break
            h.update(chunk)
            remaining -= len(chunk)
    return h.hexdigest()


def hash_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


# SQLite-family databases we snapshot rather than read live. _snapshot_sqlite falls back
# to a raw read if the file is not actually a valid DB, so this list can be liberal.
DB_SUFFIXES = (".sqlite", ".sqlite3", ".db", ".vscdb")


class Scanner:
    def __init__(self, excludes: list[str]):
        self.excludes = excludes
        self._tmp = tempfile.TemporaryDirectory(prefix="agent-collector-")
        self.tmp_root = Path(self._tmp.name)
        self._snap_seq = 0
        self.snapshot_deadline_s = SNAPSHOT_DEADLINE_S  # overridable in tests
        # store -> pattern -> count
        self.excluded_counts: dict[str, dict[str, int]] = defaultdict(
            lambda: defaultdict(int)
        )
        # Heartbeat warning events raised during the walk (snapshot_timeout, walk_error).
        # Drained by run/backfill so they reach the hub, and printed by doctor.
        self.events: list[dict] = []
        self.walk_states: dict[str, str] = {}

    def walk_state(self, store: str) -> str:
        """WALK_COMPLETE only if the latest scan_store(store) walked everything it listed."""
        return self.walk_states.get(store, WALK_INCOMPLETE)

    def close(self) -> None:
        self._tmp.cleanup()

    def __enter__(self) -> "Scanner":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def scan_store(self, store: str, root: Path) -> Iterator[ScanItem]:
        if not root.exists():
            self.walk_states[store] = WALK_INCOMPLETE
            return
        self.walk_states[store] = WALK_COMPLETE

        def _onerror(err: OSError) -> None:
            # os.walk silently drops an unreadable/vanished subtree without a callback;
            # surface it so capture-all never loses transcripts without a signal.
            filename = getattr(err, "filename", None)
            if isinstance(err, FileNotFoundError) and filename and path_vanished(filename, root):
                # The tool deleted this directory after its parent was listed (agy prunes its
                # own trees mid-walk). Like a file deleted since listing, it is proven gone, so
                # the walk stays complete; a warning keeps the churn visible.
                self.events.append({
                    "level": "warn", "code": "walk_vanished",
                    "message": f"{filename}: deleted during the walk"[:500],
                    "count": 1, "store": store,
                })
                return
            self.walk_states[store] = WALK_INCOMPLETE
            self.events.append({
                "level": "error", "code": "walk_error",
                "message": f"{getattr(err, 'filename', root)}: {err} "
                           f"(errno={getattr(err, 'errno', None)})"[:500],
                "count": 1, "store": store,
            })

        # os.walk(topdown=True) so we can PRUNE excluded directories in-place before
        # descending — never pay the I/O of walking cache/**, statsig/**, etc. Names are
        # sorted at each level for deterministic order.
        for dirpath, dirnames, filenames in os.walk(root, topdown=True, onerror=_onerror):
            rel_dir = Path(dirpath).relative_to(root)
            rel_prefix = "" if str(rel_dir) == "." else rel_dir.as_posix() + "/"

            kept = []
            for d in sorted(dirnames):
                child_rel = rel_prefix + d
                hit = first_matching_pattern(child_rel + "/" + _DIR_PROBE, self.excludes)
                if hit:
                    self.excluded_counts[store][hit] += 1  # count the pruned subtree once
                    continue
                kept.append(d)
            dirnames[:] = kept

            for fname in sorted(filenames):
                relpath = rel_prefix + fname
                hit = first_matching_pattern(relpath, self.excludes)
                if hit:
                    self.excluded_counts[store][hit] += 1
                    continue
                path = Path(dirpath) / fname
                kind = _entry_kind(path, root)
                if kind == ENTRY_UNREADABLE:
                    self.walk_states[store] = WALK_INCOMPLETE
                    continue
                if kind != ENTRY_REGULAR:
                    continue  # not a regular file, or deleted since listing (proven gone)
                item = self._make_item(store, relpath, path, root)
                if item:
                    yield item

    def _make_item(self, store: str, relpath: str, path: Path,
                   root: Path | None = None) -> ScanItem | None:
        try:
            st = path.stat()
        except FileNotFoundError:
            if path_vanished(path, root):
                return None  # deleted since listing: proven gone, the walk stays complete
            self.walk_states[store] = WALK_INCOMPLETE
            return None
        except OSError:
            self.walk_states[store] = WALK_INCOMPLETE
            return None
        if path.name.lower().endswith(DB_SUFFIXES):  # case-insensitive: State.DB is a DB too
            self._snap_seq += 1
            dst = self.tmp_root / f"snap-{self._snap_seq}.sqlite"
            outcome = _snapshot_sqlite(path, dst, self.snapshot_deadline_s)
            if outcome == SNAPSHOT_OK:
                snap_size = dst.stat().st_size
                return ScanItem(store, relpath, snap_size, st.st_mtime_ns, dst, True)
            if outcome in (SNAPSHOT_LOCKED, SNAPSHOT_FAILED):
                # A real DB we couldn't snapshot this run (locked, or backup failed e.g. dst
                # full): skip it — never raw-upload a live, WAL-inconsistent database. Retried
                # next run; surfaced in the heartbeat. Drop the partial snapshot dst that
                # sqlite3.connect created so failed snapshots don't accumulate in tmp_root.
                _safe_unlink(dst)
                code, why = (
                    ("snapshot_timeout", "SQLite locked; snapshot timed out")
                    if outcome == SNAPSHOT_LOCKED
                    else ("snapshot_failed", "SQLite snapshot backup failed")
                )
                self.events.append({
                    "level": "warn", "code": code,
                    "message": f"{relpath}: {why}, skipped this run",
                    "count": 1, "store": store,
                })
                return None
            # SNAPSHOT_NOT_A_DB: it isn't really a database, so raw-capture the bytes.
        return ScanItem(store, relpath, st.st_size, st.st_mtime_ns, path, False)

    def top_excluded(self, store: str, n: int = 10) -> list[tuple[str, int]]:
        counts = self.excluded_counts.get(store, {})
        return sorted(counts.items(), key=lambda kv: kv[1], reverse=True)[:n]

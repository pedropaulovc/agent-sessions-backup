import hashlib
import os
import socket
import sqlite3
import stat
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from agent_collector import config
from agent_collector import scanner as scanner_mod
from agent_collector.scanner import (
    Scanner, path_matches, read_exact, hash_bytes, hash_file_prefix, _snapshot_sqlite,
    SNAPSHOT_OK, SNAPSHOT_NOT_A_DB, SNAPSHOT_LOCKED, SNAPSHOT_FAILED,
)


def _tree(root):
    root.mkdir(parents=True, exist_ok=True)


def test_path_matches_security_globs():
    # basename anchored even when nested
    assert path_matches("projects/x/.credentials.json", "*.credentials.json*")
    assert path_matches("projects/x/.credentials.json.bak", "*.credentials.json*")
    assert path_matches("..credentials.json.swp", "*.credentials.json*")
    assert path_matches(".#.credentials.json", "*.credentials.json*")
    assert path_matches("#.credentials.json#", "*.credentials.json*")
    assert path_matches(".auth.json.swp", "*auth.json*")
    assert path_matches(".#auth.json", "*auth.json*")
    assert path_matches("#auth.json#", "*auth.json*")
    assert not path_matches("projects/auth.json-migration/session.jsonl", "*auth.json*")
    assert not path_matches("auth.json-tests/keep.jsonl", "*auth.json*")
    assert path_matches("cred-profiles/gmail.json", "**/cred-profiles/**")
    assert path_matches("nested/cred-profiles/vezza.json.bak", "**/cred-profiles/**")
    # **/oauth* also catches root-level files and directory probes (leading **/ optional)
    assert path_matches("oauth.json", "**/oauth*")
    assert path_matches("a/b/oauth-token", "**/oauth*")
    assert path_matches("oauth_tokens/\0", "**/oauth*")
    assert path_matches("a/oauth_tokens/\0", "**/oauth*")
    # extensions anywhere in the tree
    assert path_matches("a/b/private.key", "*.key")
    assert path_matches("deep/dir/id_rsa.pem", "*.pem")
    # sqlite sidecars excluded but the .sqlite itself is NOT
    assert path_matches("session.jsonl.assets/abc/file.jpeg", "*.assets/**")
    assert path_matches("session.jsonl.assets/\x00", "*.assets/**")
    assert path_matches("db.sqlite-wal", "*.sqlite-wal")
    assert not path_matches("db.sqlite", "*.sqlite-wal")
    # directory globs
    assert path_matches("cache/blob/x", "**/cache/**")
    assert path_matches("plugins/cache/pkg/file", "**/cache/**")
    assert path_matches("projects/a/b/backups/old.jsonl", "projects/**/backups/**")


def test_scan_includes_and_excludes_with_nested_subagents(tmp_path):
    root = tmp_path / ".claude"
    (root / "projects" / "slug").mkdir(parents=True)
    (root / "projects" / "slug" / "11111111-1111-1111-1111-111111111111.jsonl").write_text("{}")
    subdir = root / "projects" / "slug" / "subagents"
    subdir.mkdir()
    (subdir / "agent-22222222-2222-2222-2222-222222222222.jsonl").write_text("{}")
    # things that must be excluded
    (root / ".credentials.json").write_text("secret")
    (root / ".credentials.json.bak").write_text("secret backup")
    (root / "..credentials.json.swp").write_text("editor swap")
    (root / ".#auth.json").write_text("editor lock")
    profiles = root / "cred-profiles"
    profiles.mkdir()
    (profiles / "gmail.json").write_text("oauth")
    (profiles / "vezza.json.bak").write_text("oauth backup")
    (root / "cache").mkdir()
    (root / "cache" / "blob").write_text("x")
    nested_cache = root / "plugins" / "cache" / "package"
    nested_cache.mkdir(parents=True)
    (nested_cache / "metadata.json").write_text("x")
    (root / "oauth_state.json").write_text("token")
    oauth_tokens = root / "oauth_tokens"
    oauth_tokens.mkdir()
    (oauth_tokens / "token.json").write_text("token")
    nested_oauth_tokens = root / "nested" / "oauth_tokens"
    nested_oauth_tokens.mkdir(parents=True)
    (nested_oauth_tokens / "token.json").write_text("token")
    (root / "id.pem").write_text("key")
    (root / "shell-snapshots").mkdir()
    (root / "shell-snapshots" / "snap.sh").write_text("x")

    scanner = Scanner(config.DEFAULT_EXCLUDES)
    try:
        found = {item.relpath for item in scanner.scan_store("claude", root)}
    finally:
        scanner.close()

    assert "projects/slug/11111111-1111-1111-1111-111111111111.jsonl" in found
    assert "projects/slug/subagents/agent-22222222-2222-2222-2222-222222222222.jsonl" in found
    assert ".credentials.json" not in found
    assert ".credentials.json.bak" not in found
    assert "..credentials.json.swp" not in found
    assert ".#auth.json" not in found
    assert "cred-profiles/gmail.json" not in found
    assert "cred-profiles/vezza.json.bak" not in found
    assert "cache/blob" not in found
    assert "plugins/cache/package/metadata.json" not in found
    assert "oauth_state.json" not in found
    assert "oauth_tokens/token.json" not in found
    assert "nested/oauth_tokens/token.json" not in found
    assert "id.pem" not in found
    assert "shell-snapshots/snap.sh" not in found


def test_scan_default_omp_root_from_temp_home(tmp_env):
    root = tmp_env / "home" / ".omp" / "agent" / "sessions"
    nested = root / "project" / "subagents"
    nested.mkdir(parents=True)
    session = nested / "human-readable-sidecar.jsonl"
    session.write_text('{"type":"session"}\n')

    cfg = config.Config(machine_id="m", hub_url="http://h")
    with Scanner(cfg.effective_excludes()) as scanner:
        items = [
            item
            for store, store_root in cfg.store_roots().items()
            for item in scanner.scan_store(store, store_root)
            if store == "omp"
        ]

    assert len(items) == 1
    assert items[0].store == "omp"
    assert items[0].relpath == "project/subagents/human-readable-sidecar.jsonl"
    assert items[0].source_path == session
    assert items[0].size == session.stat().st_size


def test_scan_default_omp_managed_skills_root_from_temp_home(tmp_env):
    root = tmp_env / "home" / ".omp" / "agent" / "managed-skills"
    nested = root / "example" / "references"
    nested.mkdir(parents=True)
    skill = root / "example" / "SKILL.md"
    skill.write_text("---\nname: example\n---\n")
    reference = nested / "guide.md"
    reference.write_text("guide")

    cfg = config.Config(machine_id="m", hub_url="http://h")
    with Scanner(cfg.effective_excludes()) as scanner:
        items = [
            item
            for store, store_root in cfg.store_roots().items()
            for item in scanner.scan_store(store, store_root)
            if store == "omp-skills"
        ]

    assert [(item.relpath, item.source_path) for item in items] == [
        ("example/SKILL.md", skill),
        ("example/references/guide.md", reference),
    ]


def test_scan_default_omp_memories_root_from_temp_home(tmp_env):
    root = tmp_env / "home" / ".omp" / "agent" / "memories"
    scope = root / "--home-user-src-demo--"
    examples = scope / "skills" / "safe-reset" / "examples"
    examples.mkdir(parents=True)
    memory_doc = scope / "MEMORY.md"
    memory_doc.write_text("# Memory\n")
    skill = scope / "skills" / "safe-reset" / "SKILL.md"
    skill.write_text("---\nname: safe-reset\n---\n")
    example = examples / "usage.md"
    example.write_text("usage")

    cfg = config.Config(machine_id="m", hub_url="http://h")
    with Scanner(cfg.effective_excludes()) as scanner:
        items = [
            item
            for store, store_root in cfg.store_roots().items()
            for item in scanner.scan_store(store, store_root)
            if store == "omp-memories"
        ]

    assert [(item.relpath, item.source_path) for item in items] == [
        ("--home-user-src-demo--/MEMORY.md", memory_doc),
        ("--home-user-src-demo--/skills/safe-reset/SKILL.md", skill),
        ("--home-user-src-demo--/skills/safe-reset/examples/usage.md", example),
    ]


def test_scan_default_agy_and_antigravity_roots_and_excludes(tmp_env):
    sid = "1c8be7ee-bfa4-42b3-844c-13d71a0fca7a"
    child_id = "4297c3c4-5b32-4681-b021-c05c8457ea35"
    agy_root = tmp_env / "home" / ".gemini" / "antigravity-cli"
    app_root = tmp_env / "home" / ".gemini" / "antigravity"

    # Keep: transcripts, subagent descriptors, history.jsonl, artifacts
    agy_logs = agy_root / "brain" / sid / ".system_generated" / "logs"
    agy_logs.mkdir(parents=True)
    (agy_logs / "transcript_full.jsonl").write_text('{"type":"USER_INPUT"}\n')
    (agy_logs / "transcript.jsonl").write_text('{"type":"USER_INPUT"}\n')
    agy_sub = agy_root / "brain" / sid / ".system_generated" / "subagents"
    agy_sub.mkdir(parents=True)
    (agy_sub / f"{child_id}.json").write_text('{"conversationId":"' + child_id + '"}\n')
    (agy_root / "history.jsonl").write_text('{"display":"hi","timestamp":1795558242850}\n')
    (agy_root / "brain" / sid / "plan_for_oauth.md").write_text("# Keep non-token artifacts mentioning oauth\n")

    # Exclude: credentials, binaries, builtins, updater, crashes, presence, cli.log, chunks, conversations
    (agy_root / "antigravity-oauth-token").write_text("secret-token")
    (agy_root / "antigravity-oauth-token.bak").write_text("secret-token-bak")
    (agy_root / "mcp_config.json").write_text('{"apiKey":"secret"}')
    (agy_root / "bin").mkdir()
    (agy_root / "bin" / "agy.exe").write_bytes(b"MZ")
    (agy_root / "builtin").mkdir()
    (agy_root / "builtin" / "skill.md").write_text("builtin")
    (agy_root / "updater").mkdir()
    (agy_root / "updater" / "state.json").write_text("{}")
    (agy_root / "crashes").mkdir()
    (agy_root / "crashes" / "dump.dmp").write_bytes(b"x")
    (agy_root / "presence").mkdir()
    (agy_root / "presence" / "live.json").write_text("{}")
    (agy_root / "cli.log").write_text("debug")
    (agy_root / "last_check.timestamp").write_text("")
    chunks = agy_logs / "chunks" / "transcript_full"
    chunks.mkdir(parents=True)
    (chunks / "00000000.jsonl").write_text('{"type":"USER_INPUT"}\n')
    (agy_root / "conversations").mkdir()
    (agy_root / "conversations" / f"{sid}.db").write_bytes(b"not-a-db-blob")

    # Antigravity App store (~/.gemini/antigravity)
    app_sid = "ec147dc8-c704-4ea1-8c53-e1a3c2162f1a"
    app_logs = app_root / "brain" / app_sid / ".system_generated" / "logs"
    app_logs.mkdir(parents=True)
    (app_logs / "transcript_full.jsonl").write_text('{"type":"USER_INPUT"}\n')
    (app_root / "conversations").mkdir()
    (app_root / "conversations" / f"{app_sid}.pb").write_bytes(b"\x85\x48\xc8")
    (app_root / "bin").mkdir()
    (app_root / "bin" / "antigravity.exe").write_bytes(b"MZ")

    cfg = config.Config(machine_id="m", hub_url="http://h")
    with Scanner(cfg.effective_excludes()) as scanner:
        found = {
            (store, item.relpath)
            for store, store_root in cfg.store_roots().items()
            for item in scanner.scan_store(store, store_root)
            if store in ("agy", "antigravity")
        }

    assert ("agy", f"brain/{sid}/.system_generated/logs/transcript_full.jsonl") in found
    assert ("agy", f"brain/{sid}/.system_generated/subagents/{child_id}.json") in found
    assert ("agy", f"brain/{sid}/plan_for_oauth.md") in found
    assert ("agy", "history.jsonl") in found
    assert ("antigravity", f"brain/{app_sid}/.system_generated/logs/transcript_full.jsonl") in found

    excluded = {
        ("agy", "antigravity-oauth-token"),
        ("agy", "antigravity-oauth-token.bak"),
        ("agy", "mcp_config.json"),
        ("agy", "bin/agy.exe"),
        ("agy", "builtin/skill.md"),
        ("agy", "updater/state.json"),
        ("agy", "crashes/dump.dmp"),
        ("agy", "presence/live.json"),
        ("agy", "cli.log"),
        ("agy", "last_check.timestamp"),
        ("agy", f"brain/{sid}/.system_generated/logs/chunks/transcript_full/00000000.jsonl"),
        ("agy", f"conversations/{sid}.db"),
        ("antigravity", f"conversations/{app_sid}.pb"),
        ("antigravity", "bin/antigravity.exe"),
    }
    assert found.isdisjoint(excluded)


def test_prefix_capture_on_growing_file(tmp_path):
    root = tmp_path / ".claude"
    root.mkdir()
    f = root / "log.jsonl"
    f.write_bytes(b"A" * 50)

    scanner = Scanner([])
    try:
        items = list(scanner.scan_store("claude", root))
        assert len(items) == 1
        item = items[0]
        assert item.size == 50
        # File grows AFTER stat, before we read the bytes.
        with open(f, "ab") as fh:
            fh.write(b"B" * 50)
        data = read_exact(item.source_path, item.size)
    finally:
        scanner.close()

    assert data == b"A" * 50  # captured prefix, not the grown file
    assert hash_bytes(data) == hashlib.sha256(b"A" * 50).hexdigest()


def test_sqlite_snapshot_and_sidecar_exclusion(tmp_path):
    root = tmp_path / ".claude"
    root.mkdir()
    db = root / "todos.sqlite"
    conn = sqlite3.connect(db)
    conn.execute("CREATE TABLE t (x TEXT)")
    conn.execute("INSERT INTO t VALUES ('hello')")
    conn.commit()
    conn.close()
    # sidecar files that must never be uploaded
    (root / "todos.sqlite-wal").write_bytes(b"junk")
    (root / "todos.sqlite-shm").write_bytes(b"junk")

    scanner = Scanner(config.DEFAULT_EXCLUDES)
    try:
        items = {item.relpath: item for item in scanner.scan_store("claude", root)}
        assert "todos.sqlite" in items
        assert "todos.sqlite-wal" not in items
        assert "todos.sqlite-shm" not in items
        snap = items["todos.sqlite"]
        assert snap.is_snapshot
        assert snap.source_path != db  # reads the snapshot copy, not the live DB
        data = read_exact(snap.source_path, snap.size)
        assert data.startswith(b"SQLite format 3\x00")
        # the snapshot is a real, queryable DB
        snap_conn = sqlite3.connect(snap.source_path)
        assert snap_conn.execute("SELECT x FROM t").fetchone()[0] == "hello"
        snap_conn.close()
    finally:
        scanner.close()


def test_snapshot_bounded_when_source_locked(tmp_path):
    # A DB held in BEGIN EXCLUSIVE must not hang backup() forever; the deadline aborts and
    # _snapshot_sqlite reports SNAPSHOT_LOCKED so the file is skipped this run.
    db = tmp_path / "locked.sqlite"
    c = sqlite3.connect(db)
    c.execute("CREATE TABLE t(x)")
    c.execute("INSERT INTO t VALUES('a')")
    c.commit()
    c.close()
    holder = sqlite3.connect(db, isolation_level=None)
    holder.execute("BEGIN EXCLUSIVE")
    try:
        start = time.monotonic()
        outcome = _snapshot_sqlite(db, tmp_path / "snap.sqlite", deadline_s=0.15)
        elapsed = time.monotonic() - start
    finally:
        holder.execute("ROLLBACK")
        holder.close()
    assert outcome == SNAPSHOT_LOCKED  # distinct from not_a_db, so caller can skip not raw-upload
    assert elapsed < 10  # bounded by the deadline, not hanging on the exclusive lock


def test_uppercase_db_suffix_is_snapshotted(tmp_path):
    # State.DB is a real SQLite DB; a case-sensitive check would raw-upload it (WAL-stale).
    root = tmp_path / ".claude"
    root.mkdir()
    db = root / "State.DB"
    c = sqlite3.connect(db)
    c.execute("CREATE TABLE t(x)")
    c.commit()
    c.close()
    scanner = Scanner([])
    try:
        items = {it.relpath: it for it in scanner.scan_store("claude", root)}
    finally:
        scanner.close()
    assert items["State.DB"].is_snapshot is True


def test_path_matches_case_insensitive():
    # differently-cased credential files must not slip past the built-in security excludes
    assert path_matches("AUTH.JSON", "auth.json")
    assert path_matches("secrets/ID_RSA.PEM", "*.pem")
    assert path_matches("OAuth-Token.txt", "**/oauth*")
    assert path_matches("id_rsa.pem", "*.PEM")  # uppercase pattern normalized too


def test_uppercase_credential_files_excluded(tmp_path):
    root = tmp_path / ".claude"
    root.mkdir()
    (root / "AUTH.JSON").write_text("secret")
    (root / "AUTH.JSON.BAK").write_text("secret backup")
    profiles = root / "CRED-PROFILES"
    profiles.mkdir()
    (profiles / "Work.JSON").write_text("oauth")
    (root / "ID_RSA.PEM").write_text("key")
    (root / "OAuth-Token.txt").write_text("token")
    (root / "keep.jsonl").write_text("{}")
    scanner = Scanner(config.DEFAULT_EXCLUDES)
    try:
        found = {it.relpath for it in scanner.scan_store("claude", root)}
    finally:
        scanner.close()
    assert found == {"keep.jsonl"}


def test_snapshot_dst_failure_is_snapshot_failed(tmp_path):
    src = tmp_path / "real.sqlite"
    c = sqlite3.connect(src)
    c.execute("CREATE TABLE t(x)")
    c.commit()
    c.close()
    # dst parent dir missing -> a valid DB whose backup can't complete (post-open failure)
    assert _snapshot_sqlite(src, tmp_path / "missing_dir" / "snap.sqlite") == SNAPSHOT_FAILED
    # a genuine non-DB is still classified NOT_A_DB (safe to raw-capture)
    garbage = tmp_path / "junk.db"
    garbage.write_bytes(b"not a database at all")
    assert _snapshot_sqlite(garbage, tmp_path / "g.sqlite") == SNAPSHOT_NOT_A_DB


def test_snapshot_failed_db_skipped_with_event_garbage_raw_captured(tmp_path, monkeypatch):
    root = tmp_path / ".claude"
    root.mkdir()
    (root / "real.sqlite").write_bytes(b"")
    (root / "notes.db").write_bytes(b"just text, not sqlite")

    def fake_snapshot(src, dst, deadline_s):
        return SNAPSHOT_FAILED if src.name == "real.sqlite" else SNAPSHOT_NOT_A_DB

    monkeypatch.setattr(scanner_mod, "_snapshot_sqlite", fake_snapshot)
    scanner = Scanner([])
    try:
        items = {it.relpath: it for it in scanner.scan_store("claude", root)}
    finally:
        scanner.close()
    assert "real.sqlite" not in items          # backup failed -> skipped, never raw-uploaded
    assert items["notes.db"].is_snapshot is False  # not-a-db -> raw-captured
    assert "snapshot_failed" in {e["code"] for e in scanner.events}


def test_failed_snapshot_dst_is_cleaned_up(tmp_path, monkeypatch):
    # sqlite3.connect(dst) creates the dst file before backup runs, so a LOCKED/FAILED
    # outcome leaves a partial snapshot behind unless _make_item unlinks it. Model that: the
    # fake writes dst then reports failure, and no snap-*.sqlite may survive the scan.
    root = tmp_path / ".claude"
    root.mkdir()
    (root / "real.sqlite").write_bytes(b"")

    def fake_snapshot(src, dst, deadline_s):
        dst.write_bytes(b"partial snapshot")  # what sqlite3.connect(dst) would leave behind
        return SNAPSHOT_FAILED

    monkeypatch.setattr(scanner_mod, "_snapshot_sqlite", fake_snapshot)
    scanner = Scanner([])
    tmp_root = scanner.tmp_root
    try:
        list(scanner.scan_store("claude", root))
        assert list(tmp_root.glob("snap-*.sqlite")) == []  # dropped mid-scan, not accumulated
    finally:
        scanner.close()


def test_snapshot_outcomes_ok_and_not_a_db(tmp_path):
    db = tmp_path / "real.sqlite"
    c = sqlite3.connect(db)
    c.execute("CREATE TABLE t(x)")
    c.commit()
    c.close()
    assert _snapshot_sqlite(db, tmp_path / "ok.sqlite") == SNAPSHOT_OK
    garbage = tmp_path / "junk.db"
    garbage.write_bytes(b"not a database at all")
    assert _snapshot_sqlite(garbage, tmp_path / "no.sqlite") == SNAPSHOT_NOT_A_DB


@pytest.mark.parametrize("name", ["weird?name.sqlite", "hash#name.sqlite"])
def test_snapshot_uri_delimiters_in_filename(tmp_path, name):
    # Codex repro: an unencoded '?'/'#' in the path is parsed as a URI query/fragment, so
    # the snapshot would come from an EMPTY 'weird'/'hash' DB. Assert the real tables survive.
    src = tmp_path / name
    try:
        c = sqlite3.connect(src)
    except sqlite3.OperationalError:
        pytest.skip("filesystem rejects this filename")
    c.execute("CREATE TABLE marker(x)")
    c.execute("INSERT INTO marker VALUES('present')")
    c.commit()
    c.close()

    dst = tmp_path / "snap.sqlite"
    assert _snapshot_sqlite(src, dst) == SNAPSHOT_OK
    snap = sqlite3.connect(dst)
    try:
        assert snap.execute("SELECT x FROM marker").fetchone()[0] == "present"
    finally:
        snap.close()


def test_locked_db_skipped_with_event_garbage_db_raw_captured(tmp_path):
    root = tmp_path / ".claude"
    root.mkdir()
    # a real DB, locked EXCLUSIVE -> must be skipped (not raw-uploaded) + snapshot_timeout event
    locked = root / "locked.sqlite"
    c = sqlite3.connect(locked)
    c.execute("CREATE TABLE t(x)")
    c.commit()
    c.close()
    holder = sqlite3.connect(locked, isolation_level=None)
    holder.execute("BEGIN EXCLUSIVE")
    # a non-DB file with a .db suffix -> raw-captured
    garbage = root / "notes.db"
    garbage.write_bytes(b"just text, not sqlite")

    scanner = Scanner([])
    scanner.snapshot_deadline_s = 0.15  # short deadline so the locked DB aborts fast
    try:
        items = {it.relpath: it for it in scanner.scan_store("claude", root)}
    finally:
        holder.execute("ROLLBACK")
        holder.close()
        scanner.close()

    assert "locked.sqlite" not in items  # skipped, never raw-uploaded
    assert "notes.db" in items
    assert items["notes.db"].is_snapshot is False  # garbage .db raw-captured
    codes = {e["code"] for e in scanner.events}
    assert "snapshot_timeout" in codes
    ev = next(e for e in scanner.events if e["code"] == "snapshot_timeout")
    assert ev["store"] == "claude" and "locked.sqlite" in ev["message"]


def test_hash_file_prefix_matches_read_exact(tmp_path):
    f = tmp_path / "f.bin"
    f.write_bytes(b"A" * 200)
    # streams the first `size` bytes; prefix semantics identical to read_exact
    assert hash_file_prefix(f, 120) == hash_bytes(read_exact(f, 120))
    assert hash_file_prefix(f, 200) == hash_bytes(b"A" * 200)


def test_scan_prunes_excluded_directories(tmp_path):
    root = tmp_path / ".claude"
    (root / "cache" / "deep").mkdir(parents=True)
    (root / "cache" / "deep" / "big.bin").write_text("x")
    (root / "statsig").mkdir()
    (root / "statsig" / "events.json").write_text("x")
    (root / "projects" / "slug").mkdir(parents=True)
    (root / "projects" / "slug" / "s.jsonl").write_text("{}")

    real_walk = os.walk
    walked = []

    def counting_walk(top, **kw):
        for dirpath, dirnames, filenames in real_walk(top, **kw):
            walked.append(dirpath)
            yield dirpath, dirnames, filenames

    import agent_collector.scanner as scanner_mod
    scanner = Scanner(config.DEFAULT_EXCLUDES)
    orig = scanner_mod.os.walk
    scanner_mod.os.walk = counting_walk
    try:
        found = {item.relpath for item in scanner.scan_store("claude", root)}
    finally:
        scanner_mod.os.walk = orig
        scanner.close()

    assert found == {"projects/slug/s.jsonl"}
    # excluded dirs are pruned: os.walk never descends into cache/deep or statsig
    assert not any(d.endswith("deep") for d in walked)
    assert not any(d.endswith("statsig") for d in walked)


def test_walk_error_recorded_as_event(tmp_path):
    root = tmp_path / ".claude"
    (root / "projects").mkdir(parents=True)
    (root / "projects" / "a.jsonl").write_text("{}")

    real_walk = os.walk

    def erroring_walk(top, topdown=True, onerror=None, followlinks=False):
        if onerror:  # simulate an unreadable subtree os.walk would otherwise drop silently
            err = OSError(13, "Permission denied")
            err.filename = str(top) + "/secret"
            onerror(err)
        yield from real_walk(top, topdown=topdown, onerror=onerror, followlinks=followlinks)

    import agent_collector.scanner as scanner_mod
    scanner = Scanner([])
    orig = scanner_mod.os.walk
    scanner_mod.os.walk = erroring_walk
    try:
        found = {it.relpath for it in scanner.scan_store("claude", root)}
    finally:
        scanner_mod.os.walk = orig
        scanner.close()

    assert "projects/a.jsonl" in found  # scan continues past the error
    ev = next(e for e in scanner.events if e["code"] == "walk_error")
    assert ev["store"] == "claude" and "secret" in ev["message"]


@pytest.mark.parametrize("reparse_tag, scanned", [
    (0x80000023, False),  # IO_REPARSE_TAG_AF_UNIX: codex app-server-daemon socket
    (0xA000001D, False),  # IO_REPARSE_TAG_LX_SYMLINK: WSL symlink
    (0x80000024, False),  # IO_REPARSE_TAG_LX_FIFO
    (0x80000025, False),  # IO_REPARSE_TAG_LX_CHR
    (0x80000026, False),  # IO_REPARSE_TAG_LX_BLK
    (0x9000001A, True),   # IO_REPARSE_TAG_CLOUD_A: OneDrive placeholder holding a real file
    (0x80000013, True),   # IO_REPARSE_TAG_DEDUP: deduplicated real file
])
def test_scan_windows_reparse_point_skipped_only_for_unopenable_tags(tmp_path, monkeypatch,
                                                                     reparse_tag, scanned):
    # Windows lstat reports these reparse points as regular-mode files carrying
    # FILE_ATTRIBUTE_REPARSE_POINT. AF_UNIX sockets and WSL LX special files cannot be opened
    # as files, so only those tags are skipped.
    root = tmp_path / ".codex"
    daemon = root / "app-server-daemon"
    daemon.mkdir(parents=True)
    (daemon / "control.sock").write_text("")
    (root / "session.jsonl").write_text("{}")
    real_lstat = os.lstat

    def windows_lstat(path, *args, **kwargs):
        result = real_lstat(path, *args, **kwargs)
        if not os.fspath(path).endswith("control.sock"):
            return result
        assert stat.S_ISREG(result.st_mode)  # the tag alone must decide
        return SimpleNamespace(st_mode=result.st_mode,
                               st_file_attributes=stat.FILE_ATTRIBUTE_REPARSE_POINT,
                               st_reparse_tag=reparse_tag)

    monkeypatch.setattr(scanner_mod.os, "lstat", windows_lstat)
    with Scanner([]) as s:
        found = [i.relpath for i in s.scan_store("codex", root)]
    expected = {"app-server-daemon/control.sock", "session.jsonl"} if scanned else {"session.jsonl"}
    assert set(found) == expected


@pytest.mark.skipif(not hasattr(socket, "AF_UNIX") or os.name == "nt",
                    reason="POSIX AF_UNIX sockets only")
def test_scan_skips_posix_unix_socket_and_fifo():
    # AF_UNIX paths are capped near 100 bytes; pytest's tmp_path can exceed that.
    with tempfile.TemporaryDirectory(prefix="ac-", dir="/tmp") as tmp:
        root = os.path.join(tmp, "r")
        os.mkdir(root)
        with open(os.path.join(root, "session.jsonl"), "w") as f:
            f.write("{}")
        os.mkfifo(os.path.join(root, "pipe"))
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            sock.bind(os.path.join(root, "daemon.sock"))
            with Scanner([]) as s:
                found = [i.relpath for i in s.scan_store("codex", Path(root))]
        finally:
            sock.close()
    assert found == ["session.jsonl"]


@pytest.mark.parametrize("stage", ["lstat", "stat"])
@pytest.mark.parametrize("error, delete, walk", [
    (FileNotFoundError(2, "vanished"), True, "complete"),   # deleted since listing: proven gone
    # Still listed (a Windows MAX_PATH miss raises the same error): proves nothing.
    (FileNotFoundError(2, "not found"), False, "incomplete"),
    (PermissionError(13, "denied"), False, "incomplete"),    # exists but unreadable
    (OSError(5, "I/O error"), False, "incomplete"),
])
def test_walk_state_after_an_entry_fails_to_stat(tmp_path, monkeypatch, stage, error, delete, walk):
    root = tmp_path / ".claude"
    root.mkdir()
    (root / "a.jsonl").write_text("{}")
    (root / "b.jsonl").write_text("{}")
    with Scanner([]) as s:
        assert [i.relpath for i in s.scan_store("claude", root)] == ["a.jsonl", "b.jsonl"]
        assert s.walk_state("claude") == scanner_mod.WALK_COMPLETE
        if stage == "lstat":
            real_lstat = os.lstat

            def failing_lstat(path, *args, **kwargs):
                if os.fspath(path).endswith("b.jsonl"):
                    if delete:
                        os.unlink(path)
                    raise error
                return real_lstat(path, *args, **kwargs)

            monkeypatch.setattr(scanner_mod.os, "lstat", failing_lstat)
        else:
            real_stat = Path.stat

            def failing_stat(self, *args, **kwargs):
                if self.name == "b.jsonl":
                    if delete:
                        os.unlink(self)
                    raise error
                return real_stat(self, *args, **kwargs)

            monkeypatch.setattr(Path, "stat", failing_stat)
        assert [i.relpath for i in s.scan_store("claude", root)] == ["a.jsonl"]
        assert s.walk_state("claude") == walk
        assert s.walk_state("never-scanned") == scanner_mod.WALK_INCOMPLETE


def test_default_excludes_skip_lifetime_lock_files(tmp_path):
    """Codex's provisioning guard and Office owner files are held locked for their owner's whole
    lifetime, so on Windows every read fails with EACCES and the error repeats each run. They carry
    no transcript content, so the walk never yields them, while their neighbors are still captured."""
    root = tmp_path / ".codex"
    (root / "sessions").mkdir(parents=True)
    (root / ".codex-provisioning-0123abcd.guard").write_text("")
    (root / ".codex-provisioning-ffee.guard").write_text("")  # renamed on every Codex restart
    (root / "sessions" / "rollout.jsonl").write_text("{}")
    (root / "sessions" / "~$dryloader-deck-v2.pptx").write_text("owner")
    (root / "sessions" / "~$Report.DOCX").write_text("owner")
    (root / "sessions" / "dryloader-deck-v2.pptx").write_text("deck")
    (root / "provisioning.guard.jsonl").write_text("{}")  # not a guard file

    scanner = Scanner(config.DEFAULT_EXCLUDES)
    try:
        found = {it.relpath for it in scanner.scan_store("codex", root)}
    finally:
        scanner.close()

    assert found == {
        "sessions/rollout.jsonl", "sessions/dryloader-deck-v2.pptx", "provisioning.guard.jsonl",
    }
    counts = scanner.excluded_counts["codex"]
    assert counts[".codex-provisioning-*.guard"] == 2
    assert counts["~$*"] == 2


def _walk_raising(real_walk, err_factory):
    def walk(top, topdown=True, onerror=None, followlinks=False):
        if onerror:
            onerror(err_factory(top))
        yield from real_walk(top, topdown=topdown, onerror=onerror, followlinks=followlinks)
    return walk


def test_walk_vanished_directory_is_warning_and_walk_stays_complete(tmp_path, monkeypatch):
    """agy deletes its own directories mid-walk. A subtree whose parent no longer lists it is
    proven gone, like a file deleted since listing: a warning, not an error, and the walk stays
    complete so asset-event pruning still runs."""
    root = tmp_path / "antigravity-cli"
    root.mkdir()
    (root / "a.jsonl").write_text("{}")

    def gone(top):
        err = FileNotFoundError(2, "No such file or directory")
        err.filename = str(Path(top) / "brain-deleted")
        return err

    monkeypatch.setattr(scanner_mod.os, "walk", _walk_raising(os.walk, gone))
    scanner = Scanner([])
    try:
        found = {it.relpath for it in scanner.scan_store("agy", root)}
    finally:
        scanner.close()

    assert found == {"a.jsonl"}
    assert [e["code"] for e in scanner.events] == ["walk_vanished"]
    assert scanner.events[0]["level"] == "warn" and scanner.events[0]["store"] == "agy"
    assert scanner.walk_state("agy") == scanner_mod.WALK_COMPLETE


def test_walk_not_found_for_listed_directory_stays_error(tmp_path, monkeypatch):
    """FileNotFoundError is not proof of deletion: Windows raises WinError 3 for a path past
    MAX_PATH that still exists. When the parent still lists the entry it stays a walk_error and the
    walk is incomplete, so transcripts are never dropped without an error."""
    root = tmp_path / "antigravity-cli"
    (root / "too-long").mkdir(parents=True)

    def not_found(top):
        err = FileNotFoundError(2, "The system cannot find the path specified")
        err.filename = str(Path(top) / "too-long")
        return err

    monkeypatch.setattr(scanner_mod.os, "walk", _walk_raising(os.walk, not_found))
    scanner = Scanner([])
    try:
        list(scanner.scan_store("agy", root))
    finally:
        scanner.close()

    ev = next(e for e in scanner.events if e["code"] == "walk_error")
    assert ev["level"] == "error" and "too-long" in ev["message"]
    assert scanner.walk_state("agy") == scanner_mod.WALK_INCOMPLETE


def test_walk_not_found_for_root_stays_error(tmp_path, monkeypatch):
    """A store root that disappears after the exists() check is not churn inside the store."""
    root = tmp_path / "antigravity-cli"
    root.mkdir()

    def root_gone(top):
        err = FileNotFoundError(2, "No such file or directory")
        err.filename = str(top)
        return err

    def walk(top, topdown=True, onerror=None, followlinks=False):
        Path(top).rmdir()  # really gone, so only the store-root boundary keeps this an error
        if onerror:
            onerror(root_gone(top))
        return iter(())

    monkeypatch.setattr(scanner_mod.os, "walk", walk)
    scanner = Scanner([])
    try:
        list(scanner.scan_store("agy", root))
    finally:
        scanner.close()

    assert [e["code"] for e in scanner.events] == ["walk_error"]
    assert scanner.walk_state("agy") == scanner_mod.WALK_INCOMPLETE


def test_path_vanished_requires_a_clean_ancestor_listing(tmp_path):
    root = tmp_path / "store"
    (root / "kept").mkdir(parents=True)
    (root / "here.jsonl").write_text("{}")
    assert scanner_mod.path_vanished(root / "gone.jsonl", root)
    assert not scanner_mod.path_vanished(root / "here.jsonl", root)
    # A pruned subtree removes the parent too: climb to the first listable ancestor.
    assert scanner_mod.path_vanished(root / "brain" / "uuid" / ".system_generated", root)
    # A missing child under a directory that still exists and lists it is not proof.
    assert not scanner_mod.path_vanished(root / "kept", root)
    # Never climb to or above the store root, and never call the root itself vanished.
    gone_root = tmp_path / "gone-store"
    assert not scanner_mod.path_vanished(gone_root / "a" / "b.jsonl", gone_root)
    assert not scanner_mod.path_vanished(root, root)
    assert not scanner_mod.path_vanished(tmp_path / "elsewhere.jsonl", root)


@pytest.mark.parametrize("path", ["/", ".", "..", "", "a/.."])
def test_path_vanished_rejects_roots_and_dot_entries(path):
    assert not scanner_mod.path_vanished(path)


def test_walk_vanished_subtree_whose_parent_is_also_gone(tmp_path, monkeypatch):
    """agy prunes brain/<uuid>/... whole: by the time os.walk scans the buffered child, its parent
    is gone too. That is still proven deletion, not a walk_error."""
    root = tmp_path / "antigravity-cli"
    (root / "brain").mkdir(parents=True)
    (root / "a.jsonl").write_text("{}")

    def gone(top):
        err = FileNotFoundError(3, "The system cannot find the path specified")
        err.filename = str(Path(top) / "brain" / "0f1e" / ".system_generated")
        return err

    monkeypatch.setattr(scanner_mod.os, "walk", _walk_raising(os.walk, gone))
    scanner = Scanner([])
    try:
        list(scanner.scan_store("agy", root))
    finally:
        scanner.close()

    assert [e["code"] for e in scanner.events] == ["walk_vanished"]
    assert scanner.walk_state("agy") == scanner_mod.WALK_COMPLETE

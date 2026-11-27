import base64
import gzip
import json
import os
import sqlite3
import sys
import tempfile

CHUNK_RAW_SIZE = 384 * 1024


def emit(obj):
    sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")


def stat_info(p):
    st = os.stat(p)
    mtime_ns = getattr(st, "st_mtime_ns", int(st.st_mtime * 1e9))
    return st.st_size, int(mtime_ns)


def walk_files(root, exts, max_depth=6):
    if not os.path.isdir(root):
        return []
    out = []
    root_depth = root.rstrip(os.sep).count(os.sep)
    for cur, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d != "node_modules"]
        depth = cur.rstrip(os.sep).count(os.sep) - root_depth
        if depth >= max_depth:
            dirs[:] = []
        for f in files:
            if any(f.endswith(ext) for ext in exts):
                out.append(os.path.join(cur, f))
    return out


def discover(home, env, tools_filter):
    allow = lambda t: (not tools_filter) or (t in tools_filter)

    def env_path(var, default_rel):
        v = env.get(var)
        if v:
            return os.path.expanduser(v) if v.startswith("~") else v
        return os.path.join(home, default_rel)

    items = []

    if allow("claude"):
        cdir = env.get("CLAUDE_CONFIG_DIR")
        root = os.path.join(os.path.expanduser(cdir), "projects") if cdir else os.path.join(home, ".claude", "projects")
        for p in walk_files(root, (".jsonl",), 6):
            items.append(("claude", p, "delta", None))

    if allow("codex"):
        chome = env_path("CODEX_HOME", ".codex")
        for sub in ("sessions", "archived_sessions"):
            for p in walk_files(os.path.join(chome, sub), (".jsonl", ".jsonl.zst", ".jsonl.zstd"), 5):
                if os.path.basename(p).startswith("rollout-"):
                    items.append(("codex", p, "full", None))

    if allow("kimi"):
        kroots = []
        if env.get("KIMI_CODE_HOME"):
            kroots.append(os.path.join(os.path.expanduser(env["KIMI_CODE_HOME"]), "sessions"))
        else:
            kroots.extend([os.path.join(home, ".kimi-code", "sessions"), os.path.join(home, ".kimi", "sessions")])
        for kroot in kroots:
            if not os.path.isdir(kroot):
                continue
            try:
                for ws in os.listdir(kroot):
                    wsp = os.path.join(kroot, ws)
                    if not os.path.isdir(wsp):
                        continue
                    for sess in os.listdir(wsp):
                        ag_root = os.path.join(wsp, sess, "agents")
                        if not os.path.isdir(ag_root):
                            continue
                        for ag in os.listdir(ag_root):
                            wp = os.path.join(ag_root, ag, "wire.jsonl")
                            if os.path.isfile(wp):
                                items.append(("kimi", wp, "full", None))
            except OSError:
                pass

    if allow("dsh"):
        dhome = env_path("DSH_HOME", ".dsh")
        for p in walk_files(os.path.join(dhome, "sessions"), ("session.v4.jsonl.zstd", "session.v4.jsonl"), 3):
            b = os.path.basename(p)
            if b in ("session.v4.jsonl.zstd", "session.v4.jsonl"):
                items.append(("dsh", p, "delta", None))

    if allow("omp"):
        ohome = env.get("PI_CODING_AGENT_DIR")
        root = os.path.join(os.path.expanduser(ohome), "sessions") if ohome else os.path.join(home, ".omp", "agent", "sessions")
        for p in walk_files(root, (".jsonl",), 4):
            items.append(("omp", p, "delta", None))

    if allow("pi"):
        psess = env.get("PI_CODING_AGENT_SESSION_DIR")
        root = os.path.expanduser(psess) if psess else os.path.join(home, ".pi", "agent", "sessions")
        for p in walk_files(root, (".jsonl",), 4):
            items.append(("pi", p, "delta", None))

    if allow("agy"):
        roots = []
        if env.get("ANTIGRAVITY_CLI_HOME"):
            roots.append(os.path.join(os.path.expanduser(env["ANTIGRAVITY_CLI_HOME"]), "brain"))
        else:
            roots.extend([
                os.path.join(home, ".gemini", "antigravity-cli", "brain"),
                os.path.join(home, ".gemini", "antigravity", "brain"),
            ])
            t3_base = os.path.join(home, ".t3", "userdata", "providers", "antigravity")
            if os.path.isdir(t3_base):
                try:
                    for inst in os.listdir(t3_base):
                        b = os.path.join(t3_base, inst, "antigravity-acp", "brain")
                        if os.path.isdir(b):
                            roots.append(b)
                except OSError:
                    pass
        for aroot in roots:
            if not os.path.isdir(aroot):
                continue
            app_root = os.path.dirname(aroot)
            try:
                for sid in os.listdir(aroot):
                    sdir = os.path.join(aroot, sid)
                    if not os.path.isdir(sdir):
                        continue
                    conv_db = os.path.join(app_root, "conversations", f"{sid}.db")
                    for name in ("transcript_full.jsonl", "transcript.jsonl"):
                        tp = os.path.join(sdir, ".system_generated", "logs", name)
                        if os.path.isfile(tp):
                            items.append(("agy", tp, "delta", conv_db))
                            break
                    for sub in os.listdir(sdir):
                        if sub == ".system_generated":
                            continue
                        subdir = os.path.join(sdir, sub)
                        if not os.path.isdir(subdir):
                            continue
                        sub_conv_db = os.path.join(app_root, "conversations", f"{sub}.db")
                        use_conv = sub_conv_db if os.path.isfile(sub_conv_db) else conv_db
                        for name in ("transcript_full.jsonl", "transcript.jsonl"):
                            tp = os.path.join(subdir, ".system_generated", "logs", name)
                            if os.path.isfile(tp):
                                items.append(("agy", tp, "delta", use_conv))
                                break
            except OSError:
                pass

    if allow("zcode"):
        zhome = env_path("ZCODE_HOME", ".zcode")
        zp = os.path.join(zhome, "cli", "db", "db.sqlite")
        if os.path.isfile(zp):
            items.append(("zcode", zp, "sqlite", None))

    if allow("gemini"):
        ghome = env_path("GEMINI_CLI_HOME", ".gemini")
        for p in walk_files(os.path.join(ghome, "tmp"), (".json", ".jsonl"), 3):
            if os.path.basename(p).startswith("session-") and os.path.basename(os.path.dirname(p)) == "chats":
                items.append(("gemini", p, "full", None))

    if allow("copilot"):
        ch = env_path("COPILOT_HOME", ".copilot")
        sdir = os.path.join(ch, "session-state")
        if os.path.isdir(sdir):
            try:
                for sid in os.listdir(sdir):
                    ep = os.path.join(sdir, sid, "events.jsonl")
                    if os.path.isfile(ep):
                        items.append(("copilot", ep, "delta", None))
            except OSError:
                pass

    if allow("codebuddy"):
        cb = env_path("CODEBUDDY_HOME", ".codebuddy")
        for p in walk_files(os.path.join(cb, "projects"), (".jsonl",), 4):
            items.append(("codebuddy", p, "delta", None))

    if allow("opencode"):
        oc = env_path("OPENCODE_DATA_HOME", os.path.join(".local", "share", "opencode"))
        op = os.path.join(oc, "opencode.db")
        if os.path.isfile(op):
            items.append(("opencode", op, "sqlite", None))

    return items


def stream_compressed_payload(file_id, raw_bytes, header):
    gz = gzip.compress(raw_bytes, compresslevel=6)
    if len(gz) <= CHUNK_RAW_SIZE:
        header["t"] = "file"
        header["gz"] = base64.b64encode(gz).decode("ascii")
        emit(header)
        return len(gz)

    emit({"t": "file_start", "id": file_id, **header})
    for off in range(0, len(gz), CHUNK_RAW_SIZE):
        emit({
            "t": "chunk",
            "id": file_id,
            "b64": base64.b64encode(gz[off : off + CHUNK_RAW_SIZE]).decode("ascii"),
        })
    emit({"t": "file_end", "id": file_id})
    return len(gz)


def snapshot_sqlite_bytes(db_path):
    fd, tmp_path = tempfile.mkstemp(prefix="ccs-db-", suffix=".sqlite")
    os.close(fd)
    try:
        src = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=3.0)
        try:
            dst = sqlite3.connect(tmp_path)
            try:
                src.backup(dst)
            finally:
                dst.close()
        finally:
            src.close()
        with open(tmp_path, "rb") as fh:
            return fh.read()
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass


def main():
    req_path = sys.argv[1]
    with open(req_path, "r", encoding="utf-8") as fh:
        req = json.load(fh)

    cursors = req.get("cursors") or {}
    env = req.get("env") or {}
    tools_filter = req.get("tools")
    max_bytes = int(req.get("maxBytes") or 16 * 1024 * 1024)
    force = bool(req.get("force"))

    home = os.path.expanduser("~")
    discovered = discover(home, env, tools_filter)

    changed = []
    for tool, abs_path, scan_mode, conv_db in discovered:
        try:
            size, mtime_ns = stat_info(abs_path)
            if scan_mode == "sqlite":
                for sfx in ("-wal", "-shm"):
                    sp = abs_path + sfx
                    if os.path.isfile(sp):
                        ssz, smt = stat_info(sp)
                        size += ssz
                        if smt > mtime_ns:
                            mtime_ns = smt
        except OSError:
            continue

        native_sig = "none"
        has_native_db = False
        if tool == "agy" and conv_db and os.path.isfile(conv_db):
            try:
                csz, cmt = stat_info(conv_db)
                wal_part = "0:0"
                if os.path.isfile(conv_db + "-wal"):
                    wsz, wmt = stat_info(conv_db + "-wal")
                    wal_part = f"{wmt}:{wsz}"
                native_sig = f"{cmt}:{csz}:{wal_part}"
                has_native_db = True
            except OSError:
                pass

        rel_sub = os.path.relpath(abs_path, home).replace("\\", "/")
        if rel_sub.startswith(".."):
            rel_path = f"{tool}:{abs_path}"
        else:
            rel_path = f"{tool}/{rel_sub}"

        c = None if force else cursors.get(rel_path)
        upgrade_needed = bool(
            c and (
                (tool == "agy" and not c.get("hasSteps"))
                or (tool == "kimi" and not c.get("hasKimiV2"))
                or (tool == "claude" and not c.get("hasClaudeTimings"))
            )
        )
        native_changed = bool(tool == "agy" and c and str(c.get("nativeSig", "none")) != native_sig)
        if (
            c
            and not upgrade_needed
            and not native_changed
            and str(c.get("lastModifiedNs", "0")) == str(mtime_ns)
            and int(c.get("fileSize", -1)) == size
        ):
            continue

        changed.append((mtime_ns, tool, rel_path, abs_path, scan_mode, size, c, upgrade_needed, conv_db if has_native_db else None, native_sig))

    # Process newest files first so active sessions always land within maxBytes
    changed.sort(key=lambda x: x[0], reverse=True)

    sent_bytes = 0
    sent_files = 0
    deferred = 0

    for idx, (mtime_ns, tool, rel_path, abs_path, scan_mode, size, c, upgrade_needed, conv_db, native_sig) in enumerate(changed):
        if sent_files > 0 and sent_bytes >= max_bytes:
            deferred = len(changed) - idx
            break
        native_gz = None
        try:
            if scan_mode == "sqlite":
                raw = snapshot_sqlite_bytes(abs_path)
                mode = "sqlite-single"
                base_offset = 0
            else:
                prev_offset = int(c.get("byteOffset", 0)) if (c and not upgrade_needed) else 0
                can_delta = scan_mode == "delta" and prev_offset > 0 and size >= prev_offset
                base_offset = prev_offset if can_delta else 0
                mode = "delta" if can_delta else "full"
                with open(abs_path, "rb") as fh:
                    if base_offset:
                        fh.seek(base_offset)
                    raw = fh.read()
                if tool == "agy" and conv_db:
                    native_gz = base64.b64encode(gzip.compress(snapshot_sqlite_bytes(conv_db), compresslevel=6)).decode("ascii")
        except Exception as exc:
            emit({"t": "warn", "rel": rel_path, "error": str(exc)})
            continue

        header = {
            "tool": tool,
            "rel": rel_path,
            "abs": abs_path,
            "scanMode": scan_mode,
            "mode": mode,
            "baseOffset": base_offset,
            "size": size,
            "mtimeNs": str(mtime_ns),
            "enrichExisting": bool(upgrade_needed or native_changed or force),
        }
        if tool == "agy":
            header["nativeSig"] = native_sig
            if native_gz:
                header["nativeGz"] = native_gz
                header["nativeMode"] = "sqlite-single"

        gz_len = stream_compressed_payload(idx + 1, raw, header)
        sent_bytes += gz_len
        sent_files += 1

    emit({
        "t": "meta",
        "home": home,
        "hostname": os.uname().nodename if hasattr(os, "uname") else "",
        "discovered": len(discovered),
        "changed": len(changed),
        "sent": sent_files,
        "deferred": deferred,
        "bytesGz": sent_bytes,
    })


if __name__ == "__main__":
    main()

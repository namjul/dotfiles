#!/usr/bin/env python3
"""Append-only Gmail IMAP -> Maildir retriever with bounded UID windowing."""

from __future__ import annotations

import imaplib
import json
import mailbox
import os
import re
import sys
import time
from pathlib import Path

WINDOW_SIZE = 10_000
PROGRESS_EVERY = 50


def quote_mailbox(name: str) -> str:
    escaped = name.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def parse_status_response(entries: list[bytes]) -> tuple[int, int, int]:
    joined = b" ".join(e for e in entries if isinstance(e, (bytes, bytearray)))
    uidvalidity = _extract_int(joined, b"UIDVALIDITY")
    uidnext = _extract_int(joined, b"UIDNEXT")
    messages = _extract_int(joined, b"MESSAGES")
    return uidvalidity, uidnext, messages


def _extract_int(raw: bytes, key: bytes) -> int:
    match = re.search(key + rb"\s+(\d+)", raw)
    if not match:
        raise RuntimeError(f"IMAP STATUS missing {key.decode()}: {raw!r}")
    return int(match.group(1))


def parse_uid_search(data: list[bytes], low: int, high: int) -> list[int]:
    if not data or not data[0]:
        return []
    uids = [int(tok) for tok in data[0].split() if tok.isdigit()]
    # RFC 3501 UID ranges can return the highest existing UID even when out of range.
    return sorted(u for u in uids if low <= u <= high)


def extract_fetch_payload(msg_data: list[object]) -> tuple[bytes | None, float | None]:
    for part in msg_data:
        if isinstance(part, tuple) and len(part) >= 2 and isinstance(part[1], (bytes, bytearray)):
            header = part[0] if isinstance(part[0], (bytes, bytearray)) else b""
            raw_bytes = bytes(part[1])
            mtime: float | None = None
            ts_tuple = imaplib.Internaldate2tuple(header)
            if ts_tuple is not None:
                mtime = time.mktime(ts_tuple)
            return raw_bytes, mtime
    return None, None


def load_state(state_file: Path, mailbox_name: str, uidvalidity: int) -> dict[str, object]:
    if not state_file.exists():
        state = {
            "mailbox": mailbox_name,
            "uidvalidity": uidvalidity,
            "last_uid": 0,
            "messages_downloaded": 0,
        }
        save_state(state_file, state)
        return state

    state = json.loads(state_file.read_text(encoding="utf-8"))
    if state.get("mailbox") != mailbox_name:
        raise RuntimeError(
            f"State mailbox mismatch: state has {state.get('mailbox')!r}, config has {mailbox_name!r}"
        )
    if state.get("uidvalidity") != uidvalidity:
        raise RuntimeError(
            f"IMAP UIDVALIDITY changed ({state.get('uidvalidity')} -> {uidvalidity}); refusing to guess state"
        )
    return state


def save_state(state_file: Path, state: dict[str, object]) -> None:
    tmp_file = state_file.with_suffix(".json.tmp")
    payload = json.dumps(state, indent=2, sort_keys=True) + "\n"
    fd = os.open(tmp_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
    except BaseException:
        tmp_file.unlink(missing_ok=True)
        raise
    os.replace(tmp_file, state_file)


def deliver_maildir(mdir: mailbox.Maildir, maildir_path: Path, raw_bytes: bytes, mtime: float | None) -> str:
    key = mdir.add(raw_bytes)
    if mtime is not None:
        delivered = maildir_path / "new" / key
        if delivered.exists():
            os.utime(delivered, (mtime, mtime))
    return key


def sync() -> None:
    host = os.environ.get("MAIL_IMAP_HOST", "imap.gmail.com")
    port = int(os.environ.get("MAIL_IMAP_PORT", "993"))
    timeout = int(os.environ.get("MAIL_IMAP_TIMEOUT", "60"))
    user = os.environ["MAIL_GMAIL_USER"]
    mailbox_name = os.environ["MAIL_GMAIL_MAILBOX"]
    password_file = Path(os.environ["MAIL_PASSWORD_FILE"])
    maildir_path = Path(os.environ["MAIL_DIR"])
    state_dir = Path(os.environ["MAIL_STATE_DIR"])
    max_messages = int(os.environ.get("MAIL_MAX_MESSAGES_PER_SESSION", "1000"))
    max_bytes = int(os.environ.get("MAIL_MAX_BYTES_PER_SESSION", "80000000"))

    password = password_file.read_text(encoding="utf-8").strip()
    state_dir.mkdir(parents=True, exist_ok=True)
    state_file = state_dir / "gmail.json"
    mdir = mailbox.Maildir(str(maildir_path), create=True)
    quoted = quote_mailbox(mailbox_name)

    with imaplib.IMAP4_SSL(host, port, timeout=timeout) as client:
        client.login(user, password)

        st_code, st_data = client.status(quoted, "(UIDVALIDITY UIDNEXT MESSAGES)")
        if st_code != "OK" or not st_data:
            raise RuntimeError(f"IMAP STATUS failed: {st_code} {st_data}")
        uidvalidity, uidnext, server_messages = parse_status_response(st_data)

        sel_code, sel_data = client.select(quoted, readonly=True)
        if sel_code != "OK":
            raise RuntimeError(f"IMAP EXAMINE failed for {mailbox_name!r}: {sel_code} {sel_data}")

        state = load_state(state_file, mailbox_name, uidvalidity)
        last_uid = int(state["last_uid"])
        total_downloaded = int(state["messages_downloaded"])
        max_uid = max(0, uidnext - 1)

        print(
            f"mail: connected mailbox={mailbox_name!r} server_messages={server_messages} "
            f"uidvalidity={uidvalidity} last_uid={last_uid} max_uid={max_uid}",
            flush=True,
        )

        if last_uid >= max_uid:
            print(f"mail: up to date (total_downloaded={total_downloaded})", flush=True)
            return

        fetched_count = 0
        fetched_bytes = 0
        hit_cap = False
        cursor = last_uid + 1

        while cursor <= max_uid and not hit_cap:
            window_end = min(cursor + WINDOW_SIZE - 1, max_uid)
            s_code, s_data = client.uid("SEARCH", None, f"UID {cursor}:{window_end}")
            if s_code != "OK":
                raise RuntimeError(f"IMAP UID SEARCH {cursor}:{window_end} failed: {s_code} {s_data}")

            uids = parse_uid_search(s_data, cursor, window_end)
            if not uids:
                last_uid = window_end
                state["last_uid"] = last_uid
                save_state(state_file, state)
                cursor = window_end + 1
                continue

            for uid in uids:
                f_code, f_data = client.uid("FETCH", str(uid), "(INTERNALDATE BODY.PEEK[])")
                if f_code != "OK":
                    raise RuntimeError(f"IMAP UID FETCH {uid} failed: {f_code}")

                raw_bytes, mtime = extract_fetch_payload(f_data or [])
                if raw_bytes is None:
                    print(f"mail: uid={uid} vanished before fetch; skipping", flush=True)
                    last_uid = uid
                    state["last_uid"] = last_uid
                    save_state(state_file, state)
                    continue

                deliver_maildir(mdir, maildir_path, raw_bytes, mtime)
                fetched_count += 1
                fetched_bytes += len(raw_bytes)
                total_downloaded += 1
                last_uid = uid
                state["last_uid"] = last_uid
                state["messages_downloaded"] = total_downloaded
                save_state(state_file, state)

                if fetched_count % PROGRESS_EVERY == 0:
                    mb = fetched_bytes / (1024 * 1024)
                    print(
                        f"mail: progress fetched={fetched_count} ({mb:.1f} MiB) "
                        f"total={total_downloaded} last_uid={last_uid}/{max_uid}",
                        flush=True,
                    )

                if fetched_count >= max_messages or fetched_bytes >= max_bytes:
                    hit_cap = True
                    break

            if not hit_cap:
                last_uid = max(last_uid, window_end)
                state["last_uid"] = last_uid
                save_state(state_file, state)
                cursor = window_end + 1

        mb = fetched_bytes / (1024 * 1024)
        pct = (last_uid / max_uid * 100.0) if max_uid > 0 else 100.0
        reason = "session cap reached" if hit_cap else "caught up"
        print(
            f"mail: done ({reason}) fetched={fetched_count} ({mb:.2f} MiB) "
            f"total={total_downloaded} last_uid={last_uid}/{max_uid} ({pct:.1f}%)",
            flush=True,
        )


if __name__ == "__main__":
    try:
        sync()
    except Exception as exc:
        print(f"mail: error: {exc}", file=sys.stderr, flush=True)
        raise SystemExit(1)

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
import traceback
from collections.abc import Callable, Sequence
from pathlib import Path

WINDOW_SIZE = 10_000
PROGRESS_EVERY = 50
RETRY_BACKOFF_SECONDS: tuple[float, ...] = (2, 5, 15)
TRANSIENT_ERRORS = (imaplib.IMAP4.abort, OSError)


class SyncOperationError(RuntimeError):
    """Expected IMAP, transport, or state error tagged with the failing operation."""

    def __init__(self, operation: str, cause: Exception) -> None:
        self.operation = operation
        self.cause = cause
        super().__init__(f"{operation}: {type(cause).__name__}: {cause}")


class TransientIMAPError(SyncOperationError):
    """Retryable transport or server-abort error during an IMAP call."""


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


def _default_client_factory(host: str, port: int, timeout: int) -> imaplib.IMAP4:
    return imaplib.IMAP4_SSL(host, port, timeout=timeout)


def close_quietly(client: imaplib.IMAP4 | None) -> None:
    """Close an IMAP client without letting logout errors mask an earlier failure."""
    if client is None:
        return
    try:
        if getattr(client, "state", None) != "LOGOUT":
            client.logout()
    except (imaplib.IMAP4.error, OSError):
        shutdown = getattr(client, "shutdown", None)
        if shutdown is not None:
            try:
                shutdown()
            except OSError:
                pass


def open_mailbox(
    client_factory: Callable[[str, int, int], imaplib.IMAP4],
    host: str,
    port: int,
    timeout: int,
    user: str,
    password: str,
    mailbox_name: str,
    quoted: str,
) -> tuple[imaplib.IMAP4, int, int, int]:
    op = "connect"
    client: imaplib.IMAP4 | None = None
    try:
        client = client_factory(host, port, timeout)

        op = "login"
        client.login(user, password)

        op = "status"
        st_code, st_data = client.status(quoted, "(UIDVALIDITY UIDNEXT MESSAGES)")
        if st_code != "OK" or not st_data:
            raise RuntimeError(f"IMAP STATUS failed: {st_code} {st_data}")
        uidvalidity, uidnext, server_messages = parse_status_response(st_data)

        op = "examine"
        sel_code, sel_data = client.select(quoted, readonly=True)
        if sel_code != "OK":
            raise RuntimeError(f"IMAP EXAMINE failed for {mailbox_name!r}: {sel_code} {sel_data}")

        return client, uidvalidity, uidnext, server_messages
    except TRANSIENT_ERRORS as exc:
        close_quietly(client)
        raise TransientIMAPError(op, exc) from exc
    except (imaplib.IMAP4.error, RuntimeError) as exc:
        close_quietly(client)
        raise SyncOperationError(op, exc) from exc
    except BaseException:
        close_quietly(client)
        raise


def sync(
    *,
    client_factory: Callable[[str, int, int], imaplib.IMAP4] = _default_client_factory,
    sleep_fn: Callable[[float], None] = time.sleep,
    retry_delays: Sequence[float] = RETRY_BACKOFF_SECONDS,
) -> None:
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

    fetched_count = 0
    fetched_bytes = 0
    hit_cap = False
    reconnects = 0
    connected_once = False
    last_uid = 0
    total_downloaded = 0
    max_uid = 0

    while True:
        client: imaplib.IMAP4 | None = None
        try:
            client, uidvalidity, uidnext, server_messages = open_mailbox(
                client_factory, host, port, timeout, user, password, mailbox_name, quoted
            )

            try:
                state = load_state(state_file, mailbox_name, uidvalidity)
            except RuntimeError as exc:
                raise SyncOperationError("load_state", exc) from exc

            last_uid = int(state["last_uid"])
            total_downloaded = int(state["messages_downloaded"])
            max_uid = max(0, uidnext - 1)

            if not connected_once:
                print(
                    f"mail: connected mailbox={mailbox_name!r} server_messages={server_messages} "
                    f"uidvalidity={uidvalidity} last_uid={last_uid} max_uid={max_uid}",
                    flush=True,
                )
                connected_once = True
            else:
                print(
                    f"mail: reconnected attempt={reconnects} last_uid={last_uid}/{max_uid} "
                    f"fetched={fetched_count}",
                    flush=True,
                )

            if last_uid >= max_uid:
                if fetched_count == 0:
                    print(f"mail: up to date (total_downloaded={total_downloaded})", flush=True)
                    return
                break

            cursor = last_uid + 1

            while cursor <= max_uid and not hit_cap:
                window_end = min(cursor + WINDOW_SIZE - 1, max_uid)
                search_op = f"search {cursor}:{window_end}"
                try:
                    s_code, s_data = client.uid("SEARCH", None, f"UID {cursor}:{window_end}")
                except TRANSIENT_ERRORS as exc:
                    raise TransientIMAPError(search_op, exc) from exc
                except imaplib.IMAP4.error as exc:
                    raise SyncOperationError(search_op, exc) from exc

                if s_code != "OK":
                    raise SyncOperationError(
                        search_op,
                        RuntimeError(f"IMAP UID SEARCH {cursor}:{window_end} failed: {s_code} {s_data}"),
                    )

                uids = parse_uid_search(s_data, cursor, window_end)
                if not uids:
                    last_uid = window_end
                    state["last_uid"] = last_uid
                    save_state(state_file, state)
                    cursor = window_end + 1
                    continue

                for uid in uids:
                    fetch_op = f"fetch uid={uid}"
                    try:
                        f_code, f_data = client.uid("FETCH", str(uid), "(INTERNALDATE BODY.PEEK[])")
                    except TRANSIENT_ERRORS as exc:
                        raise TransientIMAPError(fetch_op, exc) from exc
                    except imaplib.IMAP4.error as exc:
                        raise SyncOperationError(fetch_op, exc) from exc

                    if f_code != "OK":
                        raise SyncOperationError(
                            fetch_op,
                            RuntimeError(f"IMAP UID FETCH {uid} failed: {f_code}"),
                        )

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

            break
        except TransientIMAPError as exc:
            close_quietly(client)
            client = None
            if reconnects >= len(retry_delays):
                raise
            delay = retry_delays[reconnects]
            reconnects += 1
            print(
                f"mail: transient error during {exc.operation} "
                f"({type(exc.cause).__name__}: {exc.cause}); "
                f"reconnecting in {delay}s ({reconnects}/{len(retry_delays)})",
                file=sys.stderr,
                flush=True,
            )
            sleep_fn(delay)
        finally:
            close_quietly(client)

    mb = fetched_bytes / (1024 * 1024)
    pct = (last_uid / max_uid * 100.0) if max_uid > 0 else 100.0
    reason = "session cap reached" if hit_cap else "caught up"
    reconnect_suffix = f" reconnects={reconnects}" if reconnects > 0 else ""
    print(
        f"mail: done ({reason}) fetched={fetched_count} ({mb:.2f} MiB) "
        f"total={total_downloaded} last_uid={last_uid}/{max_uid} ({pct:.1f}%){reconnect_suffix}",
        flush=True,
    )


def _record_error_file(message: str) -> None:
    err_path = os.environ.get("MAIL_ERROR_FILE")
    if not err_path:
        return
    single_line = " ".join(message.splitlines()).strip()
    try:
        Path(err_path).write_text(single_line + "\n", encoding="utf-8")
    except OSError:
        pass


def main(
    *,
    client_factory: Callable[[str, int, int], imaplib.IMAP4] = _default_client_factory,
    sleep_fn: Callable[[float], None] = time.sleep,
    retry_delays: Sequence[float] = RETRY_BACKOFF_SECONDS,
) -> int:
    try:
        sync(client_factory=client_factory, sleep_fn=sleep_fn, retry_delays=retry_delays)
        return 0
    except SyncOperationError as exc:
        msg = str(exc)
        _record_error_file(msg)
        print(f"mail: error: {msg}", file=sys.stderr, flush=True)
        return 1
    except Exception as exc:
        msg = f"unexpected {type(exc).__name__}: {exc}"
        _record_error_file(msg)
        print(f"mail: error: {msg}", file=sys.stderr, flush=True)
        traceback.print_exc(file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

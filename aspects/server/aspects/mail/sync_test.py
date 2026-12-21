#!/usr/bin/env python3
"""Tests for aspects/server/aspects/mail/sync.py."""

from __future__ import annotations

import contextlib
import errno
import imaplib
import io
import json
import os
import ssl
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import sync


class FakeIMAPClient:
    """In-memory IMAP adapter at sync.py's client_factory seam."""

    def __init__(
        self,
        messages: dict[int, bytes],
        *,
        uidvalidity: int = 42,
        uidnext: int | None = None,
        login_error: Exception | None = None,
        search_error: Exception | None = None,
        fetch_errors: dict[int, Exception] | None = None,
        logout_error: Exception | None = None,
    ) -> None:
        self.messages = messages
        self.uidvalidity = uidvalidity
        self.uidnext = uidnext if uidnext is not None else (max(messages) + 1 if messages else 1)
        self.login_error = login_error
        self.search_error = search_error
        self.fetch_errors = dict(fetch_errors or {})
        self.logout_error = logout_error
        self.state = "NONAUTH"
        self.logged_out = False
        self.shut_down = False

    def login(self, user: str, password: str) -> tuple[str, list[bytes]]:
        if self.login_error is not None:
            raise self.login_error
        self.state = "AUTH"
        return "OK", [b"logged in"]

    def status(self, mailbox_name: str, query: str) -> tuple[str, list[bytes]]:
        payload = (
            f'{mailbox_name} (MESSAGES {len(self.messages)} '
            f'UIDNEXT {self.uidnext} UIDVALIDITY {self.uidvalidity})'
        ).encode("utf-8")
        return "OK", [payload]

    def select(self, mailbox_name: str, readonly: bool = False) -> tuple[str, list[bytes]]:
        if not readonly:
            raise AssertionError("sync.py must open mailbox read-only via EXAMINE")
        self.state = "SELECTED"
        return "OK", [str(len(self.messages)).encode("ascii")]

    def uid(self, command: str, *args: object) -> tuple[str, list[object]]:
        if command == "SEARCH":
            if self.search_error is not None:
                raise self.search_error
            uid_range = str(args[1]).removeprefix("UID ")
            low_s, high_s = uid_range.split(":")
            low, high = int(low_s), int(high_s)
            matching = [str(u).encode("ascii") for u in sorted(self.messages) if low <= u <= high]
            return "OK", [b" ".join(matching)]

        if command == "FETCH":
            uid = int(str(args[0]))
            if uid in self.fetch_errors:
                raise self.fetch_errors[uid]
            body = self.messages.get(uid)
            if body is None:
                return "OK", [None]
            header = f'1 (UID {uid} INTERNALDATE "28-Feb-2021 08:03:15 +0000" BODY[] {{{len(body)}}})'.encode(
                "ascii"
            )
            return "OK", [(header, body), b")"]

        raise AssertionError(f"unexpected IMAP UID command: {command}")

    def logout(self) -> tuple[str, list[bytes]]:
        self.state = "LOGOUT"
        self.logged_out = True
        if self.logout_error is not None:
            raise self.logout_error
        return "BYE", [b"bye"]

    def shutdown(self) -> None:
        self.shut_down = True


class SyncResilienceTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.maildir = self.root / "maildir"
        self.state_dir = self.root / "state"
        self.password_file = self.root / "password"
        self.password_file.write_text("abcdefghijklmnop\n", encoding="utf-8")
        self.env = {
            "MAIL_GMAIL_USER": "user@example.com",
            "MAIL_GMAIL_MAILBOX": "[Gmail]/Alle Nachrichten",
            "MAIL_PASSWORD_FILE": str(self.password_file),
            "MAIL_DIR": str(self.maildir),
            "MAIL_STATE_DIR": str(self.state_dir),
            "MAIL_MAX_MESSAGES_PER_SESSION": "1000",
            "MAIL_MAX_BYTES_PER_SESSION": "80000000",
        }

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _delivered_messages(self) -> list[bytes]:
        new_dir = self.maildir / "new"
        if not new_dir.exists():
            return []
        return sorted(p.read_bytes() for p in new_dir.iterdir() if p.is_file())

    def _state(self) -> dict[str, object]:
        return json.loads((self.state_dir / "gmail.json").read_text(encoding="utf-8"))

    def test_mid_fetch_tls_eof_reconnects_and_completes_without_duplicates(self) -> None:
        messages = {
            10: b"Subject: msg 10\r\n\r\nbody 10",
            11: b"Subject: msg 11\r\n\r\nbody 11",
            12: b"Subject: msg 12\r\n\r\nbody 12",
            13: b"Subject: msg 13\r\n\r\nbody 13",
        }
        first = FakeIMAPClient(
            messages,
            fetch_errors={12: imaplib.IMAP4.abort("socket error: EOF occurred in violation of protocol (_ssl.c:2495)")},
            logout_error=imaplib.IMAP4.abort("socket error: logout on dead socket"),
        )
        second = FakeIMAPClient(messages)
        clients = iter([first, second])
        sleeps: list[float] = []
        stdout, stderr = io.StringIO(), io.StringIO()

        with (
            mock.patch.dict(os.environ, self.env, clear=False),
            contextlib.redirect_stdout(stdout),
            contextlib.redirect_stderr(stderr),
        ):
            sync.sync(
                client_factory=lambda _h, _p, _t: next(clients),
                sleep_fn=sleeps.append,
                retry_delays=(2, 5, 15),
            )

        self.assertEqual(sleeps, [2])
        self.assertTrue(first.shut_down)
        self.assertTrue(second.logged_out)
        self.assertEqual(self._delivered_messages(), sorted(messages.values()))
        self.assertEqual(self._state()["last_uid"], 13)
        self.assertEqual(self._state()["messages_downloaded"], 4)
        self.assertIn("reconnected attempt=1", stdout.getvalue())
        self.assertIn("reconnects=1", stdout.getvalue())
        self.assertIn("fetch uid=12", stderr.getvalue())

    def test_reconnect_preserves_session_message_cap(self) -> None:
        messages = {uid: f"Subject: {uid}\r\n\r\nbody".encode("ascii") for uid in range(1, 6)}
        first = FakeIMAPClient(messages, fetch_errors={3: ssl.SSLEOFError("EOF occurred in violation of protocol")})
        second = FakeIMAPClient(messages)
        clients = iter([first, second])
        sleeps: list[float] = []
        env = {**self.env, "MAIL_MAX_MESSAGES_PER_SESSION": "3"}
        stdout, stderr = io.StringIO(), io.StringIO()

        with (
            mock.patch.dict(os.environ, env, clear=False),
            contextlib.redirect_stdout(stdout),
            contextlib.redirect_stderr(stderr),
        ):
            sync.sync(
                client_factory=lambda _h, _p, _t: next(clients),
                sleep_fn=sleeps.append,
                retry_delays=(2, 5, 15),
            )

        self.assertEqual(sleeps, [2])
        self.assertEqual(len(self._delivered_messages()), 3)
        self.assertEqual(self._state()["last_uid"], 3)
        self.assertEqual(self._state()["messages_downloaded"], 3)
        self.assertIn("session cap reached", stdout.getvalue())
        self.assertIn("reconnects=1", stdout.getvalue())

    def test_initial_connect_timeout_retries_and_succeeds(self) -> None:
        messages = {10: b"Subject: msg 10\r\n\r\nbody 10"}
        attempts = 0

        def factory(_h: str, _p: int, _t: int) -> FakeIMAPClient:
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise TimeoutError("timed out")
            return FakeIMAPClient(messages)

        sleeps: list[float] = []
        stdout, stderr = io.StringIO(), io.StringIO()

        with (
            mock.patch.dict(os.environ, self.env, clear=False),
            contextlib.redirect_stdout(stdout),
            contextlib.redirect_stderr(stderr),
        ):
            sync.sync(client_factory=factory, sleep_fn=sleeps.append, retry_delays=(2, 5, 15))

        self.assertEqual(attempts, 2)
        self.assertEqual(sleeps, [2])
        self.assertEqual(len(self._delivered_messages()), 1)
        self.assertIn("transient error during connect", stderr.getvalue())

    def test_exhausted_retries_surface_original_fetch_error_unmasked_by_logout(self) -> None:
        messages = {10: b"Subject: 10\r\n\r\nok", 11: b"Subject: 11\r\n\r\nbad"}
        attempts = 0

        def factory(_h: str, _p: int, _t: int) -> FakeIMAPClient:
            nonlocal attempts
            attempts += 1
            return FakeIMAPClient(
                messages,
                fetch_errors={11: ssl.SSLEOFError("EOF occurred in violation of protocol")},
                logout_error=imaplib.IMAP4.abort("secondary logout failure"),
            )

        sleeps: list[float] = []
        stdout, stderr = io.StringIO(), io.StringIO()

        with (
            mock.patch.dict(os.environ, self.env, clear=False),
            contextlib.redirect_stdout(stdout),
            contextlib.redirect_stderr(stderr),
        ):
            with self.assertRaises(sync.TransientIMAPError) as ctx:
                sync.sync(client_factory=factory, sleep_fn=sleeps.append, retry_delays=(2, 5, 15))

        self.assertEqual(attempts, 4)
        self.assertEqual(sleeps, [2, 5, 15])
        self.assertEqual(ctx.exception.operation, "fetch uid=11")
        self.assertIsInstance(ctx.exception.cause, ssl.SSLEOFError)
        self.assertNotIn("secondary logout failure", str(ctx.exception))
        self.assertEqual(self._state()["last_uid"], 10)
        self.assertEqual(len(self._delivered_messages()), 1)

    def test_non_transient_auth_error_fails_fast_without_retry_or_masking(self) -> None:
        attempts = 0

        def factory(_h: str, _p: int, _t: int) -> FakeIMAPClient:
            nonlocal attempts
            attempts += 1
            return FakeIMAPClient(
                {},
                login_error=imaplib.IMAP4.error("b'[AUTHENTICATIONFAILED] Invalid credentials'"),
                logout_error=imaplib.IMAP4.abort("secondary logout failure"),
            )

        sleeps: list[float] = []

        with mock.patch.dict(os.environ, self.env, clear=False):
            with self.assertRaises(sync.SyncOperationError) as ctx:
                sync.sync(client_factory=factory, sleep_fn=sleeps.append, retry_delays=(2, 5, 15))

        self.assertEqual(attempts, 1)
        self.assertEqual(sleeps, [])
        self.assertEqual(ctx.exception.operation, "login")
        self.assertIn("AUTHENTICATIONFAILED", str(ctx.exception))
        self.assertNotIn("secondary logout failure", str(ctx.exception))

    def test_uidvalidity_change_on_reconnect_fails_immediately(self) -> None:
        messages = {10: b"Subject: 10\r\n\r\nok", 11: b"Subject: 11\r\n\r\nnext"}
        first = FakeIMAPClient(messages, uidvalidity=42, fetch_errors={11: ConnectionResetError("reset")})
        second = FakeIMAPClient(messages, uidvalidity=99)
        clients = iter([first, second])
        sleeps: list[float] = []
        stdout, stderr = io.StringIO(), io.StringIO()

        with (
            mock.patch.dict(os.environ, self.env, clear=False),
            contextlib.redirect_stdout(stdout),
            contextlib.redirect_stderr(stderr),
        ):
            with self.assertRaises(sync.SyncOperationError) as ctx:
                sync.sync(
                    client_factory=lambda _h, _p, _t: next(clients),
                    sleep_fn=sleeps.append,
                    retry_delays=(2, 5, 15),
                )

        self.assertEqual(sleeps, [2])
        self.assertEqual(ctx.exception.operation, "load_state")
        self.assertIn("UIDVALIDITY changed", str(ctx.exception))

    def test_local_disk_oserror_is_not_retried_as_network_drop(self) -> None:
        messages = {10: b"Subject: 10\r\n\r\nok"}
        attempts = 0

        def factory(_h: str, _p: int, _t: int) -> FakeIMAPClient:
            nonlocal attempts
            attempts += 1
            return FakeIMAPClient(messages)

        sleeps: list[float] = []
        stdout = io.StringIO()

        with (
            mock.patch.dict(os.environ, self.env, clear=False),
            mock.patch.object(sync, "deliver_maildir", side_effect=OSError(errno.ENOSPC, "No space left on device")),
            contextlib.redirect_stdout(stdout),
        ):
            with self.assertRaises(OSError) as ctx:
                sync.sync(client_factory=factory, sleep_fn=sleeps.append, retry_delays=(2, 5, 15))

        self.assertEqual(ctx.exception.errno, errno.ENOSPC)
        self.assertEqual(attempts, 1)
        self.assertEqual(sleeps, [])

    def test_main_writes_error_file_without_traceback_for_expected_imap_error(self) -> None:
        err_file = self.root / "err.txt"
        env = {**self.env, "MAIL_ERROR_FILE": str(err_file)}
        stderr = io.StringIO()

        def factory(_h: str, _p: int, _t: int) -> FakeIMAPClient:
            return FakeIMAPClient({}, login_error=imaplib.IMAP4.error("AUTHENTICATIONFAILED"))

        with mock.patch.dict(os.environ, env, clear=False), contextlib.redirect_stderr(stderr):
            rc = sync.main(client_factory=factory, sleep_fn=lambda _: None, retry_delays=())

        self.assertEqual(rc, 1)
        recorded = err_file.read_text(encoding="utf-8").strip()
        self.assertEqual(recorded, "login: error: AUTHENTICATIONFAILED")
        self.assertIn(f"mail: error: {recorded}", stderr.getvalue())
        self.assertNotIn("Traceback", stderr.getvalue())

    def test_main_writes_error_file_with_traceback_for_unexpected_error(self) -> None:
        err_file = self.root / "err.txt"
        env = {**self.env, "MAIL_ERROR_FILE": str(err_file), "MAIL_MAX_MESSAGES_PER_SESSION": "not-an-int"}
        stderr = io.StringIO()

        with mock.patch.dict(os.environ, env, clear=False), contextlib.redirect_stderr(stderr):
            rc = sync.main()

        self.assertEqual(rc, 1)
        recorded = err_file.read_text(encoding="utf-8").strip()
        self.assertTrue(recorded.startswith("unexpected ValueError: "))
        self.assertIn("Traceback (most recent call last):", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()

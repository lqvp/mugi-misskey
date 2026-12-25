import os
import unittest
import urllib.error
from unittest import mock

from mugi_runtime import config, misskey_api


class FakeResponse:
    def __init__(self, payload):
        self.payload = payload

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def read(self):
        return self.payload


class MisskeyApiRetryTests(unittest.TestCase):
    def setUp(self):
        self.patches = [
            mock.patch.dict(os.environ, {"MISSKEY_TOKEN": "test-token"}),
            mock.patch.object(config, "MISSKEY_HOST", "https://misskey.example.com"),
        ]
        for patch in self.patches:
            patch.start()

    def tearDown(self):
        for patch in reversed(self.patches):
            patch.stop()

    def test_retries_503_and_honors_retry_after(self):
        attempts = []

        def fake_urlopen(request, timeout=0):
            attempts.append(request.full_url)
            if len(attempts) < 3:
                error = urllib.error.HTTPError(
                    request.full_url, 503, "busy", {"Retry-After": "0"}, None
                )
                error.close()
                raise error
            return FakeResponse(b'{"ok": true}')

        with mock.patch.object(
            misskey_api.urllib.request, "urlopen", side_effect=fake_urlopen
        ), mock.patch.object(misskey_api.time, "sleep") as sleep:
            self.assertEqual(misskey_api.api("i", {}), {"ok": True})
        self.assertEqual(len(attempts), 3)
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [0.0, 0.0])

    def test_does_not_retry_404(self):
        def fake_urlopen(request, timeout=0):
            error = urllib.error.HTTPError(request.full_url, 404, "missing", {}, None)
            error.close()
            raise error

        with mock.patch.object(
            misskey_api.urllib.request, "urlopen", side_effect=fake_urlopen
        ), mock.patch.object(misskey_api.time, "sleep") as sleep:
            with self.assertRaises(misskey_api.MisskeyApiError) as raised:
                misskey_api.api("i", {})
        sleep.assert_not_called()
        self.assertFalse(raised.exception.outcome_unknown)

    def test_retry_false_does_not_retry_503(self):
        attempts = []

        def fake_urlopen(request, timeout=0):
            attempts.append(request.full_url)
            error = urllib.error.HTTPError(request.full_url, 503, "busy", {}, None)
            error.close()
            raise error

        with mock.patch.object(
            misskey_api.urllib.request, "urlopen", side_effect=fake_urlopen
        ):
            with self.assertRaises(misskey_api.MisskeyApiError) as raised:
                misskey_api.api("notes/create", {}, retry=False)
        self.assertEqual(len(attempts), 1)
        self.assertTrue(raised.exception.outcome_unknown)

    def test_body_read_error_is_unknown(self):
        class BrokenResponse(FakeResponse):
            def read(self):
                raise ConnectionResetError("reset")

        with mock.patch.object(
            misskey_api.urllib.request, "urlopen", return_value=BrokenResponse(b"")
        ):
            with self.assertRaises(misskey_api.MisskeyApiError) as raised:
                misskey_api.api("notes/create", {})
        self.assertTrue(raised.exception.outcome_unknown)


if __name__ == "__main__":
    unittest.main()

import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


def load(name):
    path = Path(__file__).resolve().parents[1] / "automations" / "preflight" / f"{name}.py"
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


wander = load("wander_check")
webhook = load("webhook_check")


class WanderCheck(unittest.TestCase):
    def test_home_item_and_repeat_slot_skip(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "state.json"
            output = Path(tmp) / "out.json"
            with patch.dict(os.environ, STATE_FILE=str(state), OUTPUT_FILE=str(output), RUN_ID="slot-example"):
                with patch.object(wander.time, "time", return_value=1_800_000_000):
                    with patch.object(wander.random, "random", return_value=0.4):
                        wander.main()
                        item, = json.loads(output.read_text())["items"]
                        self.assertEqual(item["timeline"], "home")
                        self.assertEqual(item["id"], "slot-example")
                        self.assertIn(item["max_reactions"], range(1, 6))
                        self.assertIs(item["may_reply"], True)
                        self.assertIs(item["may_post"], False)
                    wander.main()
                    self.assertEqual(json.loads(output.read_text()), {"run": False, "reason": "too soon"})
                    self.assertEqual(json.loads(state.read_text())["count"], 1)


class WebhookCheck(unittest.TestCase):
    def test_reply_and_mention_share_key_and_ignore_nested_bot_author(self):
        note = {"id": "note-example", "user": {"username": "alice", "isBot": False},
                "reply": {"user": {"username": webhook.BOT_USERNAME, "isBot": True}}}
        for event_type in ("reply", "mention"):
            with self.subTest(event_type=event_type):
                item, = webhook.decide({"payload": {"type": event_type, "body": {"note": note}}})["items"]
                self.assertEqual(item["id"], "note:note-example")
                self.assertEqual(item["actor"], "@alice")

    def test_reaction_uses_actor_not_note_author(self):
        ev = {"payload": {"body": {"type": "reaction", "eventId": "event-example", "body": {
            "user": {"username": "alice"}, "note": {"user": {"isBot": True}},
        }}}}
        item, = webhook.decide(ev)["items"]
        self.assertEqual(item["id"], "event:event-example")
        self.assertEqual(item["actor"], "@alice")


    def test_quote_like_renote_is_accepted_but_pure_renote_is_not(self):
        note = {"id": "quote-example", "text": "comment", "renoteId": "orig-example",
                "user": {"username": "alice", "isBot": False}}
        item, = webhook.decide({"payload": {"type": "renote", "body": {"note": note}}})["items"]
        self.assertEqual(item["type"], "quote")
        self.assertEqual(item["id"], "note:quote-example")
        pure = dict(note)
        pure["text"] = None
        self.assertIs(webhook.decide({"payload": {"type": "renote", "body": {"note": pure}}})["run"], False)

    def test_malformed_payload_fails_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            event = Path(tmp) / "event.json"
            output = Path(tmp) / "out.json"
            event.write_text(json.dumps({"payload": {"type": "mention", "body": {"note": "malformed"}}}))
            with patch.dict(os.environ, EVENT_FILE=str(event), OUTPUT_FILE=str(output)):
                webhook.main()
            self.assertIs(json.loads(output.read_text())["run"], False)

    def test_bot_and_outgoing_follow_are_skipped(self):
        for event_type, actor in (
            ("followed", {"username": webhook.BOT_USERNAME}),
            ("followed", {"username": "alice", "isBot": True}),
            ("follow", {"username": "alice"}),
        ):
            with self.subTest(event_type=event_type, actor=actor):
                self.assertIs(webhook.decide({"payload": {"type": event_type, "body": {"user": actor}}})["run"], False)

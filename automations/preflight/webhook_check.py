"""Select the acting user and deduplication key for a Misskey webhook."""
import json
import os

BOT_USERNAME = "examplebot"
ALLOWED = {"mention", "reply", "quote", "followed", "reaction"}
NOTE_TYPES = {"mention", "reply", "quote"}


def decide(ev):
    payload = ev.get("payload") or {}
    nested = payload.get("body")
    mk = nested if isinstance(nested, dict) and "type" in nested else payload
    typ = mk.get("type")
    if typ not in ALLOWED:
        return {"run": False, "reason": f"type {typ!r} not handled"}
    inner = mk.get("body") or {}
    note = inner.get("note") or {}
    if typ in NOTE_TYPES:
        actor = note.get("user") or {}
    else:
        actor = inner.get("user") or (inner.get("reaction") or {}).get("user") or {}
    if actor.get("isBot") is True:
        return {"run": False, "reason": "actor is bot-flagged"}
    if actor.get("username") == BOT_USERNAME and not actor.get("host"):
        return {"run": False, "reason": "actor is the bot itself"}
    note_id = note.get("id")
    event_id = mk.get("eventId")
    key = f"note:{note_id}" if typ in NOTE_TYPES and note_id else f"event:{event_id or os.environ.get('RUN_ID')}"
    acct = "@" + str(actor.get("username")) + ("@" + actor["host"] if actor.get("host") else "")
    return {"items": [{
        "id": key, "type": typ, "actor": acct, "actor_id": actor.get("id"),
        "actor_host": actor.get("host"), "note_id": note_id,
        "text": (note.get("text") or "")[:3000], "reply_id": note.get("replyId"),
        "reaction": inner.get("reaction") if typ == "reaction" else None, "event_id": event_id,
    }]}


def main():
    with open(os.environ["EVENT_FILE"], encoding="utf-8") as f:
        ev = json.load(f)
    try:
        out = decide(ev)
    except (AttributeError, KeyError, TypeError):
        out = {"run": True}
    with open(os.environ["OUTPUT_FILE"], "w", encoding="utf-8") as f:
        json.dump(out, f)


if __name__ == "__main__":
    main()

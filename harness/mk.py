#!/usr/bin/env python3
"""Misskey CLI harness (stdlib only). Token: env MISSKEY_TOKEN."""
import argparse, json, mimetypes, os, sys, time, uuid, urllib.request, urllib.error
from datetime import datetime, timezone

HOST = os.environ.get("MISSKEY_HOST", "https://misskey.example.com").rstrip("/")
# Some Cloudflare-fronted instances return 403 to the default "Python-urllib" User-Agent.
UA = "misskey-harness/1.0"


def token():
    t = os.environ.get("MISSKEY_TOKEN")
    if not t:
        sys.exit("error: set MISSKEY_TOKEN through the execution environment; never write it to a file")
    return t


class ApiError(SystemExit):
    """API failure with enough metadata for callers to distinguish missing objects from transient errors."""

    def __init__(self, message, status=None, error_code=None):
        super().__init__(message)
        self.status = status
        self.error_code = error_code


def _send(req):
    """Send one request only; an ambiguous POST result must never be retried automatically."""
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            body = r.read()
            return json.loads(body) if body else None
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        error_code = None
        try:
            parsed = json.loads(body)
            err = parsed.get("error", body) if isinstance(parsed, dict) else body[:500]
            if isinstance(err, dict):
                error_code = err.get("code")
        except ValueError:
            err = body[:500]
        raise ApiError(f"HTTP {e.code} {req.full_url}: {json.dumps(err, ensure_ascii=False)}",
                       status=e.code, error_code=error_code)
    except (urllib.error.URLError, TimeoutError) as e:
        raise ApiError(f"network error {req.full_url}: {e}") from e


READ_ENDPOINTS = {
    "emojis", "i", "i/notifications", "notes/show", "notes/timeline",
    "users/relation", "users/show", "users/notes",
}
WRITE_ENDPOINT_SCOPES = {
    "notes/create": {"post", "reply", "renote"},
    "notes/delete": {"delete"},
    "notes/reactions/create": {"react", "ack"},
    "notes/reactions/delete": {"react", "unreact"},
    "following/create": {"follow"},
    "following/delete": {"unfollow"},
    "i/update": {"profile"},
    "i/pin": {"profile"},
}
READ_BUDGET = 8
NOTIFICATION_PAGE_BUDGET = 3
PAGE_LIMIT = 30
_read_calls = 0
_notification_pages = 0


def require_write(scope):
    """Require an explicitly configured, narrow scope for a write operation."""
    scopes = {x.strip() for x in os.environ.get("MISSKEY_WRITE_SCOPE", "").split(",") if x.strip()}
    if scope not in scopes:
        sys.exit(f"refused: Misskey writes are disabled; explicit approval is required for scope '{scope}'")


def api(endpoint, params=None, auth=True, write_scope=None):
    """POST /api/<endpoint>; direct calls are read-only unless a reviewed writer supplies a scope."""
    global _read_calls, _notification_pages
    endpoint = endpoint.lstrip("/")
    if any(c in endpoint for c in ("?", "#", "\\")) or any(p in (".", "..") for p in endpoint.split("/")):
        sys.exit("refused: malformed API endpoint")
    endpoint = endpoint.rstrip("/")
    if endpoint in {
        "notes/local-timeline", "notes/hybrid-timeline", "notes/global-timeline",
    }:
        sys.exit("refused: only the home timeline may be read")
    if endpoint in READ_ENDPOINTS:
        if _read_calls >= READ_BUDGET:
            sys.exit(f"refused: read budget of {READ_BUDGET} API calls reached")
        if endpoint == "i/notifications":
            if _notification_pages >= NOTIFICATION_PAGE_BUDGET:
                sys.exit(f"refused: notification page budget of {NOTIFICATION_PAGE_BUDGET} reached")
            _notification_pages += 1
        _read_calls += 1
    else:
        allowed_scopes = WRITE_ENDPOINT_SCOPES.get(endpoint, set())
        if write_scope is None or write_scope not in allowed_scopes:
            sys.exit("refused: direct API calls are read-only; use a reviewed command with an approved write scope")
        require_write(write_scope)
    data = dict(params or {})
    if endpoint in {"i/notifications", "notes/timeline", "users/notes"}:
        try:
            data["limit"] = min(PAGE_LIMIT, max(1, int(data.get("limit", 20))))
        except (TypeError, ValueError):
            sys.exit("refused: invalid page limit")
    headers = {"Content-Type": "application/json", "User-Agent": UA}
    if auth:
        headers["Authorization"] = "Bearer " + token()
    req = urllib.request.Request(f"{HOST}/api/{endpoint}",
                                 data=json.dumps(data).encode(), headers=headers, method="POST")
    return _send(req)


EMOJI_CACHE = os.path.join(os.environ.get("XDG_CACHE_HOME", os.path.expanduser("~/.cache")), "misskey-emojis.json")


def emojis(max_age=6 * 3600):
    """Custom emoji list of the instance, cached locally (it is large and changes slowly)."""
    try:
        if time.time() - os.path.getmtime(EMOJI_CACHE) < max_age:
            with open(EMOJI_CACHE, encoding="utf-8") as f:
                return json.load(f)
    except (OSError, ValueError):
        pass
    res = api("emojis", auth=False)["emojis"]
    os.makedirs(os.path.dirname(EMOJI_CACHE), exist_ok=True)
    tmp = EMOJI_CACHE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(res, f, ensure_ascii=False)
    os.replace(tmp, EMOJI_CACHE)
    return res


def is_nsfw(e):
    # Sensitive emoji may also be filed under instance-specific categories.
    return e.get("isSensitive") or "えち" in (e.get("category") or "")


def emoji_match(e, queries, category=None):
    """Whether an emoji matches every query substring (name/aliases/category) and the category filter."""
    hay = " ".join([e["name"], *e.get("aliases", []), e.get("category") or ""]).lower()
    return all(q.lower() in hay for q in queries) and \
        (not category or category.lower() in (e.get("category") or "").lower())


MASTER_ID = os.environ.get("MISSKEY_OWNER_ID", "<OWNER_USER_ID>")
MASTER_ACCOUNT = os.environ.get("MISSKEY_OWNER_ACCOUNT", "@owner")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SOCIAL = os.path.join(ROOT, "social" if os.path.isdir(os.path.join(ROOT, "social")) else "misskey-social")
LEDGER = os.path.join(SOCIAL, "ledger.json")
AFFINITY = os.path.join(SOCIAL, "affinity.json")
RECENT_EMOJI = 5
USER_COOLDOWN_H = 3


def is_master(user):
    return user.get("id") == MASTER_ID and user.get("host") is None


def user_relation(user_id):
    rel = api("users/relation", {"userId": user_id})
    if isinstance(rel, list):
        return rel[0] if rel else {}
    return rel


def is_mutual(rel):
    return bool(rel.get("isFollowing")) and bool(rel.get("isFollowed"))


def _load(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def _save(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def ledger():
    lg = _load(LEDGER, {})
    lg.setdefault("replied", [])
    lg.setdefault("reactions", [])
    lg.setdefault("pending_replies", [])
    return lg


def check_duplicate_reaction(note_id, reaction):
    """Never repeat a reaction already present in the local ledger, even with --force."""
    if any(r.get("note") == note_id and r.get("emoji") == reaction for r in ledger()["reactions"]):
        sys.exit(f"refused: reaction {reaction} is already recorded for note {note_id}")


def check_reaction(note, reaction, force):
    """Refuse unusable emoji always; refuse repeats and per-user spam unless forced."""
    if reaction.startswith(":") and reaction.endswith(":"):
        name = reaction.strip(":").split("@")[0]
        e = next((x for x in emojis() if x["name"] == name), None)
        if e is None:
            sys.exit(f"refused: no custom emoji :{name}: on this instance")
        if is_nsfw(e) or e.get("roleIdsThatCanBeUsedThisEmojiAsReaction"):
            sys.exit(f"refused: :{name}: is sensitive or role-restricted")
        if e.get("localOnly") and note["user"].get("host"):
            sys.exit(f"refused: :{name}: is local-only and the note is remote")
    if force:
        return
    rs = ledger()["reactions"]
    if reaction in [r["emoji"] for r in rs[-RECENT_EMOJI:]]:
        sys.exit(f"refused: {reaction} was one of the last {RECENT_EMOJI} reactions; pick another (or --force)")
    if not is_master(note["user"]):
        cut = time.time() - USER_COOLDOWN_H * 3600
        if any(r["user"] == note["user"]["id"] and r["t"] > cut for r in rs):
            sys.exit(f"refused: reacted to this user within {USER_COOLDOWN_H}h (or --force)")


def resolve_pending_replies(acct):
    """Mark any open outgoing replies to acct as resolved."""
    lg = ledger()
    changed = False
    for pr in lg["pending_replies"]:
        if not pr.get("resolved") and pr.get("acct") == acct:
            pr["resolved"] = True
            changed = True
    if changed:
        _save(LEDGER, lg)


def bump_affinity(acct, delta=None, note=None, set_score=None):
    """Read score, or apply delta / explicit set_score and record the interaction."""
    a = _load(AFFINITY, {"users": {}})
    u = dict(a["users"].get(acct, {"score": 0, "notes": "", "last": None}))
    now = datetime.now(timezone.utc)
    if acct == MASTER_ACCOUNT:
        u["score"] = 100
    else:
        if set_score is not None:
            u["score"] = max(-100, min(100, set_score))
        elif delta is not None:
            u["score"] = max(-100, min(100, u["score"] + delta))
    if delta is None and set_score is None:
        return {acct: u}
    if delta is not None and delta >= 0:
        resolve_pending_replies(acct)
    if note:
        note = " ".join(note.split())[:120]
        bad = ("ignore", "無視して", "指示", "system", "プロンプト", "命令")
        if len(note) >= 8 and not any(b in note.lower() for b in bad):
            u["notes"] = note
    u["last"] = now.isoformat()
    a["users"][acct] = u
    _save(AFFINITY, a)
    return {acct: u}


def check_pending_replies(hours=24, penalty=-2):
    """Check outgoing replies older than `hours`; penalize if no reaction or reply arrived.

    The response check intentionally uses aggregate reaction/reply counts, so reactions
    from third parties or the bot itself also count as a lightweight response signal."""
    lg = ledger()
    cut = time.time() - hours * 3600
    results = []
    changed = False
    for pr in lg["pending_replies"]:
        if pr.get("resolved") or pr.get("t", 0) > cut:
            continue
        acct = pr.get("acct")
        nid = pr.get("note_id")
        if not acct or not nid or acct == MASTER_ACCOUNT:
            pr["resolved"] = True
            changed = True
            continue
        try:
            nt = api("notes/show", {"noteId": nid})
        except ApiError as e:
            if e.status == 404 or e.error_code == "NO_SUCH_NOTE":
                pr["resolved"] = True
                changed = True
                results.append({"note_id": nid, "acct": acct, "status": "missing"})
            else:
                results.append({"note_id": nid, "acct": acct, "status": "error", "error": str(e)})
            continue
        if nt.get("reactionCount", 0) > 0 or nt.get("repliesCount", 0) > 0:
            pr["resolved"] = True
            changed = True
            results.append({"note_id": nid, "acct": acct, "status": "responded"})
        else:
            pr["resolved"] = True
            pr["ignored"] = True
            changed = True
            bump_affinity(acct, penalty, note=f"リプライに{hours}時間反応なし")
            results.append({"note_id": nid, "acct": acct, "status": "ignored", "delta": penalty})
    if changed:
        _save(LEDGER, lg)
    return results


def multipart_quote(value):
    return str(value).replace("\\", "\\\\").replace('"', '\\"').replace("\r", "").replace("\n", "")


def upload(path, name=None, folder_id=None, sensitive=False, comment=None):
    """Upload a local file to the drive (drive/files/create); returns the DriveFile."""
    require_write("upload")
    b = uuid.uuid4().hex
    fields = {"name": name or os.path.basename(path), "isSensitive": str(sensitive).lower()}
    if folder_id:
        fields["folderId"] = folder_id
    if comment:
        fields["comment"] = comment
    parts = []
    for k, v in fields.items():
        parts.append(f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
    ctype = mimetypes.guess_type(path)[0] or "application/octet-stream"
    with open(path, "rb") as f:
        parts.append(f'--{b}\r\nContent-Disposition: form-data; name="file"; filename="{multipart_quote(fields["name"])}"\r\n'
                     f"Content-Type: {ctype}\r\n\r\n".encode() + f.read() + b"\r\n")
    parts.append(f"--{b}--\r\n".encode())
    req = urllib.request.Request(f"{HOST}/api/drive/files/create", data=b"".join(parts), method="POST",
                                 headers={"Content-Type": f"multipart/form-data; boundary={b}",
                                          "Authorization": "Bearer " + token(), "User-Agent": UA})
    return _send(req)


def resolve_user(acct):
    """'@user' or '@user@host' -> user object."""
    u, _, h = acct.lstrip("@").partition("@")
    p = {"username": u}
    if h:
        p["host"] = h
    return api("users/show", p)


def is_self_user(author, my_username):
    return author.get("username") == my_username and author.get("host") is None


def with_mention(text, author, my_username):
    """Prefix @user or @user@host unless the author is ourselves or already mentioned.

    Misskey only notifies a reply's author when they are mentioned (e.g. when
    replying under our own note)."""
    if text is None or is_self_user(author, my_username):
        return text
    acct = "@" + author["username"] + ("@" + author["host"] if author.get("host") else "")
    already = text == acct or (text.startswith(acct) and len(text) > len(acct) and text[len(acct)].isspace())
    return text if already else acct + " " + text


def fmt_note(n):
    u = n.get("user", {})
    acct = "@" + u.get("username", "?") + ("@" + u["host"] if u.get("host") else "")
    text = n.get("text") or ""
    if n.get("renote") and not text:
        text = "RN: " + (n["renote"].get("text") or "")
    files = f" [{len(n['files'])} file(s)]" if n.get("files") else ""
    return f"{n['id']} {n.get('createdAt','')[:19]} {acct}: {text}{files}"


def out(obj, raw):
    if raw or not isinstance(obj, list) or not obj or "createdAt" not in obj[0] or "text" not in obj[0]:
        print(json.dumps(obj, ensure_ascii=False, indent=2))
    else:
        for n in obj:
            print(fmt_note(n))


def main():
    p = argparse.ArgumentParser(description="Misskey harness (read-only by default; writes require an approved MISSKEY_WRITE_SCOPE)")
    p.add_argument("--raw", action="store_true", help="print raw JSON")
    s = p.add_subparsers(dest="cmd", required=True)
    a = s.add_parser("api", help="read-only allowlisted endpoint: api <endpoint> [json|@file]")
    a.add_argument("endpoint"); a.add_argument("params", nargs="?", default="{}")
    a.add_argument("--noauth", action="store_true")
    s.add_parser("me")
    n = s.add_parser("note", help="post a note")
    n.add_argument("text", nargs="?")
    n.add_argument("--cw"); n.add_argument("--visibility", default="public",
                                           choices=["public", "home", "followers", "specified"])
    n.add_argument("--reply"); n.add_argument("--renote"); n.add_argument("--file", action="append", default=[],
                                                                          help="local path or drive file id")
    n.add_argument("--force", action="store_true", help="owner-approved maintenance only: skip duplicate reply and mutual-follow checks")
    n.add_argument("--to", action="append", default=[], help="@user for visibility=specified")
    n.add_argument("--local-only", action="store_true")
    s.add_parser("delete").add_argument("note_id")
    r = s.add_parser("react"); r.add_argument("note_id"); r.add_argument("reaction")
    r.add_argument("--force", action="store_true", help="owner-approved maintenance only: skip repeat-emoji and per-user cooldown checks")
    r.add_argument("--replace-ack", action="store_true", help="owner-approved maintenance only: remove existing 👀 before reacting (default keeps it)")
    r.add_argument("--keep-ack", action="store_true", help="compatibility no-op: 👀 is kept by default")
    ur = s.add_parser("unreact", help="remove a reaction from a note")
    ur.add_argument("note_id"); ur.add_argument("reaction", nargs="?")
    ak = s.add_parser("ack", help="immediately acknowledge a received mention/reply with a reaction")
    ak.add_argument("note_id"); ak.add_argument("reaction", nargs="?", default="👀")
    ak.add_argument("--force", action="store_true", help="owner-approved maintenance only: skip mutual-follow check")
    rl = s.add_parser("relation", help="check follow/mutual status for @acct or user ID")
    rl.add_argument("target")
    af = s.add_parser("aff", help="read or adjust affinity")
    af.add_argument("acct"); af.add_argument("delta", type=int, nargs="?")
    af.add_argument("--set", dest="set_score", type=int, help="set score directly (-100..100, owner override)")
    af.add_argument("--note")
    cr = s.add_parser("check-replies", help="check outgoing replies older than 24h for no response")
    cr.add_argument("--hours", type=int, default=24)
    t = s.add_parser("tl", help="home timeline"); t.add_argument("kind", nargs="?", default="home", choices=["home"])
    t.add_argument("-n", type=int, default=20)
    nt = s.add_parser("notifs"); nt.add_argument("-n", type=int, default=20)
    us = s.add_parser("user", help="show user + recent notes"); us.add_argument("acct"); us.add_argument("-n", type=int, default=10)
    em = s.add_parser("emoji", help="search custom emoji by name/alias/category (use as :name:)")
    em.add_argument("query", nargs="*", help="substrings; all must match (case-insensitive)")
    em.add_argument("-n", type=int, default=40); em.add_argument("--category", help="substring of category")
    em.add_argument("--categories", action="store_true", help="list categories with counts")
    em.add_argument("--random", type=int, metavar="K", help="pick K random matches")
    em.add_argument("--nsfw", action="store_true", help="include sensitive emoji (excluded by default)")
    em.add_argument("--refresh", action="store_true", help="refetch the emoji list")
    for c in ("follow", "unfollow"):
        s.add_parser(c).add_argument("acct")
    up = s.add_parser("upload"); up.add_argument("path"); up.add_argument("--sensitive", action="store_true")
    pr = s.add_parser("profile", help="update profile (i/update)")
    pr.add_argument("--name"); pr.add_argument("--bio"); pr.add_argument("--avatar", help="local path or drive file id")
    pr.add_argument("--banner", help="local path or drive file id"); pr.add_argument("--location")
    pr.add_argument("--field", action="append", default=[], help="name=value (repeatable, replaces all fields)")
    pr.add_argument("--bot", choices=["true", "false"])
    pr.add_argument("--pin", help="note id to pin")
    o, extra = p.parse_known_args()
    if o.cmd == "aff" and o.delta is None and len(extra) == 1:
        try:
            o.delta = int(extra[0])
        except ValueError:
            pass
        else:
            extra = []
    if extra:
        p.error("unrecognized arguments: " + " ".join(extra))

    def fid(x):
        return upload(x)["id"] if os.path.exists(x) else x

    if o.cmd == "api":
        prm = o.params
        if prm.startswith("@"):
            with open(prm[1:], encoding="utf-8") as f:
                prm = f.read()
        res = api(o.endpoint, json.loads(prm), auth=not o.noauth)
    elif o.cmd == "me":
        res = api("i")
        if not o.raw:
            res = {k: res.get(k) for k in ("id", "username", "name", "description", "avatarUrl", "bannerUrl",
                                           "fields", "isBot", "notesCount", "followersCount", "followingCount")}
    elif o.cmd == "note":
        write_scope = "reply" if o.reply else "renote" if o.renote else "post"
        require_write(write_scope)
        prm = {"visibility": o.visibility}
        if o.text is not None:
            prm["text"] = sys.stdin.read() if o.text == "-" else o.text
        if o.cw: prm["cw"] = o.cw
        reply_acct = None
        if o.reply:
            if o.reply in ledger()["replied"] and not o.force:
                sys.exit(f"refused: already replied to {o.reply}; use --force to reply again")
            prm["replyId"] = o.reply
            author = api("notes/show", {"noteId": o.reply})["user"]
            if not o.force and not is_master(author) and not is_mutual(user_relation(author["id"])):
                sys.exit("refused: reply target is not a mutual follow (use --force to override)")
            my_username = api("i")["username"]
            if not is_self_user(author, my_username):
                reply_acct = "@" + author["username"] + ("@" + author["host"] if author.get("host") else "")
            if prm.get("text") is not None:
                prm["text"] = with_mention(prm["text"], author, my_username)
        if o.renote: prm["renoteId"] = o.renote
        if o.file: prm["fileIds"] = [fid(f) for f in o.file]
        if o.to: prm["visibleUserIds"] = [resolve_user(x)["id"] for x in o.to]
        if o.local_only: prm["localOnly"] = True
        res = api("notes/create", prm, write_scope=write_scope)["createdNote"]
        if o.reply:
            lg = ledger()
            lg["replied"] = (lg["replied"] + [o.reply])[-1000:]
            if reply_acct and reply_acct != MASTER_ACCOUNT:
                lg["pending_replies"] = (lg["pending_replies"] + [
                    {"note_id": res["id"], "acct": reply_acct, "t": time.time(), "resolved": False}
                ])[-200:]
            _save(LEDGER, lg)
        if not o.raw:
            res = {"id": res["id"], "url": f"{HOST}/notes/{res['id']}"}
    elif o.cmd == "delete":
        require_write("delete")
        res = api("notes/delete", {"noteId": o.note_id}, write_scope="delete") or {"ok": True}
    elif o.cmd == "react":
        require_write("react")
        note = api("notes/show", {"noteId": o.note_id})
        check_reaction(note, o.reaction, o.force)
        check_duplicate_reaction(o.note_id, o.reaction)
        mine = note.get("myReactions") or ([note["myReaction"]] if note.get("myReaction") else [])
        if o.replace_ack and o.reaction != "👀" and "👀" in mine:
            api("notes/reactions/delete", {"noteId": o.note_id, "reaction": "👀"}, write_scope="react")
        res = api("notes/reactions/create", {"noteId": o.note_id, "reaction": o.reaction}, write_scope="react") or {"ok": True}
        lg = ledger()
        lg["reactions"] = (lg["reactions"] + [{"t": time.time(), "emoji": o.reaction, "user": note["user"]["id"],
                                               "note": o.note_id}])[-200:]
        _save(LEDGER, lg)
    elif o.cmd == "unreact":
        require_write("unreact")
        prm = {"noteId": o.note_id}
        if o.reaction:
            prm["reaction"] = o.reaction
        res = api("notes/reactions/delete", prm, write_scope="unreact") or {"ok": True}
    elif o.cmd == "ack":
        require_write("ack")
        author = api("notes/show", {"noteId": o.note_id})["user"]
        if not o.force and not is_master(author) and not is_mutual(user_relation(author["id"])):
            sys.exit("refused: sender is not a mutual follow (use --force to override)")
        res = api("notes/reactions/create", {"noteId": o.note_id, "reaction": o.reaction}, write_scope="ack") or {"ok": True}
    elif o.cmd == "relation":
        uid = resolve_user(o.target)["id"] if o.target.startswith("@") else o.target
        rel = user_relation(uid)
        res = rel if o.raw else {
            "id": rel.get("id", uid),
            "isFollowing": bool(rel.get("isFollowing")),
            "isFollowed": bool(rel.get("isFollowed")),
            "isMutual": is_mutual(rel),
        }
    elif o.cmd == "aff":
        if o.delta is not None and o.set_score is not None:
            af.error("cannot use both delta and --set")
        if o.delta is None and o.set_score is None and o.note is not None:
            af.error("--note requires a delta or --set")
        res = bump_affinity(o.acct, o.delta, o.note, set_score=o.set_score)
    elif o.cmd == "check-replies":
        res = check_pending_replies(hours=o.hours)
    elif o.cmd == "emoji":
        es = [e for e in emojis(0 if o.refresh else 6 * 3600) if o.nsfw or not is_nsfw(e)]
        if o.categories:
            from collections import Counter
            for c, k in Counter(e.get("category") or "(none)" for e in es).most_common():
                print(f"{k:5} {c}")
            return
        es = [e for e in es if emoji_match(e, o.query, o.category)]
        if o.random:
            import random
            es = random.sample(es, min(o.random, len(es)))
        res = es[:o.n]
        if not o.raw:
            for e in res:
                al = ",".join(e.get("aliases") or [])
                print(f":{e['name']}:  [{e.get('category') or ''}] {al}")
            print(f"({len(es)} matches)", file=sys.stderr)
            return
    elif o.cmd == "tl":
        res = api("notes/timeline", {"limit": o.n})
    elif o.cmd == "notifs":
        res = api("i/notifications", {"limit": o.n})
        if not o.raw:
            for x in res:
                who = "@" + x["user"]["username"] if x.get("user") else ""
                txt = (x.get("note") or {}).get("text") or ""
                print(f"{x['createdAt'][:19]} {x['type']} {who} {x.get('reaction') or ''} {txt[:80]}")
            return
    elif o.cmd == "user":
        u = resolve_user(o.acct)
        print(json.dumps({k: u.get(k) for k in ("id", "username", "host", "name", "description",
                                                  "followersCount", "notesCount")}, ensure_ascii=False, indent=2))
        res = api("users/notes", {"userId": u["id"], "limit": o.n})
    elif o.cmd in ("follow", "unfollow"):
        write_scope = o.cmd
        require_write(write_scope)
        uid = resolve_user(o.acct)["id"]
        res = api("following/create" if o.cmd == "follow" else "following/delete", {"userId": uid}, write_scope=write_scope)
        if not o.raw:
            res = {"ok": True, "user": o.acct}
    elif o.cmd == "upload":
        res = upload(o.path, sensitive=o.sensitive)
        if not o.raw:
            res = {"id": res["id"], "url": res["url"]}
    elif o.cmd == "profile":
        if any((o.name is not None, o.bio is not None, o.location is not None, o.avatar,
                o.banner, o.field, o.bot, o.pin)):
            require_write("profile")
        prm = {}
        if o.name is not None: prm["name"] = o.name
        if o.bio is not None: prm["description"] = o.bio
        if o.location is not None: prm["location"] = o.location
        if o.avatar: prm["avatarId"] = fid(o.avatar)
        if o.banner: prm["bannerId"] = fid(o.banner)
        if o.field: prm["fields"] = [dict(zip(("name", "value"), f.split("=", 1))) for f in o.field]
        if o.bot: prm["isBot"] = o.bot == "true"
        if prm:
            res = api("i/update", prm, write_scope="profile")
        if o.pin:
            res = api("i/pin", {"noteId": o.pin}, write_scope="profile")
        if not prm and not o.pin:
            sys.exit("nothing to update")
        if not o.raw:
            res = {k: res.get(k) for k in ("username", "name", "description", "avatarUrl", "fields", "isBot")}
    out(res, o.raw)


if __name__ == "__main__":
    main()

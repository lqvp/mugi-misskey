"""Choose whether an hourly slot wanders and suggest a mode for it."""
import datetime
import json
import os
import random
import time

P_RUN = float(os.environ.get("WANDER_P_RUN", "0.5"))
MIN_GAP_MIN = 55
MAX_PER_DAY = 10


def main():
    state_file = os.environ["STATE_FILE"]
    try:
        with open(state_file, encoding="utf-8") as f:
            state = json.load(f) or {}
    except (OSError, ValueError):
        state = {}
    now = time.time()
    jst = datetime.timezone(datetime.timedelta(hours=9))
    today = datetime.datetime.fromtimestamp(now, jst).date().isoformat()
    if state.get("day") != today:
        state = {
            "day": today,
            "count": 0,
            "last": state.get("last", 0),
            "last_mode": state.get("last_mode"),
        }
    state.setdefault("count", 0)
    state.setdefault("last", 0)

    if state["count"] >= MAX_PER_DAY:
        out = {"run": False, "reason": "daily cap"}
    elif now - state.get("last", 0) < MIN_GAP_MIN * 60:
        out = {"run": False, "reason": "too soon"}
    elif random.random() > P_RUN:
        out = {"run": False, "reason": "dice"}
    else:
        state["count"] += 1
        state["last"] = now
        hour = datetime.datetime.fromtimestamp(now, jst).hour
        if 9 <= hour <= 11:
            candidates = ["explore", "social"]
        elif 12 <= hour <= 15:
            candidates = ["social", "explore"]
        elif 16 <= hour <= 20:
            candidates = ["create", "explore", "social"]
        else:
            candidates = ["diary", "social"]
        last_mode = state.get("last_mode")
        if last_mode in candidates and len(candidates) > 1:
            candidates = [mode for mode in candidates if mode != last_mode]
        suggested_mode = random.choice(candidates)
        state["last_mode"] = suggested_mode
        max_reactions = random.choices([1, 2, 3, 4, 5], weights=[2, 3, 3, 2, 1])[0]
        out = {"items": [{
            "id": os.environ.get("RUN_ID", str(int(now))),
            "timeline": "home",
            "max_reactions": max_reactions,
            "suggested_mode": suggested_mode,
            "curiosity_path": "files/misskey-social/curiosity.md",
            "diary_path": f"files/misskey-social/diary/{today}.md",
            "sandbox_dir": "files/misskey-social/sandbox",
            "soft_budget": {
                "reactions": max_reactions,
                "posts": 2,
                "replies": 2,
            },
        }], "run": True}
    with open(os.environ["OUTPUT_FILE"], "w", encoding="utf-8") as f:
        json.dump(out, f)
    with open(state_file, "w", encoding="utf-8") as f:
        json.dump(state, f)


if __name__ == "__main__":
    main()

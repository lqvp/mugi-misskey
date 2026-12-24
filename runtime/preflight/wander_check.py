"""Choose whether an hourly slot wanders and how many actions it can take."""
import datetime
import json
import os
import random
import time

P_RUN = 0.5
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
        state = {"day": today, "count": 0, "last": state.get("last", 0)}

    if state["count"] >= MAX_PER_DAY:
        out = {"run": False, "reason": "daily cap"}
    elif now - state.get("last", 0) < MIN_GAP_MIN * 60:
        out = {"run": False, "reason": "too soon"}
    elif random.random() > P_RUN:
        out = {"run": False, "reason": "dice"}
    else:
        state["count"] += 1
        state["last"] = now
        out = {"items": [{
            "id": os.environ.get("RUN_ID", str(int(now))),
            "timeline": "home",
            "max_reactions": random.choices([1, 2, 3, 4, 5], weights=[2, 3, 3, 2, 1])[0],
            "may_reply": random.random() < 0.5,
            "may_post": random.random() < 0.35,
        }]}
    with open(os.environ["OUTPUT_FILE"], "w", encoding="utf-8") as f:
        json.dump(out, f)
    with open(state_file, "w", encoding="utf-8") as f:
        json.dump(state, f)


if __name__ == "__main__":
    main()

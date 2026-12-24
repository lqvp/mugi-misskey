"""Command line entry points for the mugi runtime."""
from __future__ import annotations

import argparse

from . import events, receiver, retention, scheduler, worker


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="mugi-runtime")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("receiver", help="run the HTTP webhook receiver")
    sub.add_parser("worker", help="run the single-flight job worker")
    sub.add_parser("notify", help="enqueue the 6-hour notification check")
    sub.add_parser("notify-catchup", help="run a rate-limited notification catch-up scan")
    sub.add_parser("wander", help="run the wander preflight and enqueue a job")
    sub.add_parser("self-improve", help="enqueue the daily self-improvement job")
    sub.add_parser("memory-organize", help="enqueue the daily memory housekeeping job")
    sub.add_parser("enqueue-event", help="enqueue one Misskey event from stdin")
    sub.add_parser("prune", help="prune old jobs, rate limits, and reports")
    args = parser.parse_args(argv)

    if args.command == "receiver":
        receiver.main()
    elif args.command == "worker":
        worker.run_worker()
    elif args.command == "notify":
        scheduler.main_notify()
    elif args.command == "notify-catchup":
        scheduler.main_notify_catchup()
    elif args.command == "wander":
        scheduler.main_wander()
    elif args.command == "self-improve":
        scheduler.main_self_improve()
    elif args.command == "memory-organize":
        scheduler.main_memory_organize()
    elif args.command == "enqueue-event":
        return events.enqueue_from_stdin()
    elif args.command == "prune":
        retention.main_prune()
    else:  # pragma: no cover - argparse guarantees a known command
        parser.error(f"unknown command: {args.command}")
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""Command line entry points for the mugi runtime."""
from __future__ import annotations

import argparse

from . import receiver, scheduler, worker


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="mugi-runtime")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("receiver", help="run the HTTP webhook receiver")
    sub.add_parser("worker", help="run the single-flight job worker")
    sub.add_parser("notify", help="enqueue the 6-hour notification check")
    sub.add_parser("wander", help="run the wander preflight and enqueue a job")
    args = parser.parse_args(argv)

    if args.command == "receiver":
        receiver.main()
    elif args.command == "worker":
        worker.run_worker()
    elif args.command == "notify":
        scheduler.main_notify()
    elif args.command == "wander":
        scheduler.main_wander()
    else:  # pragma: no cover - argparse guarantees a known command
        parser.error(f"unknown command: {args.command}")
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

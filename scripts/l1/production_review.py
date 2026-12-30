"""One guarded assessment on the project's public Production alias.

The disposable Preview worker is private. Its Vercel automation grant belongs
only to the controller. The browser receives an expiring application ticket.
No Production deployment, environment or ordinary reviewer grant is managed here.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import re
import stat
import sys
import time

from cloud_guard import ACTIVE_SECONDS, CLOSE_SECONDS, identity
from guard import OpenLabs
from lab import build_keychain_helper, keychain
from review_admin import (HOST, PROJECT, check_dir, control, load, private, require,
                          retire, revoke, safe_failure, summarize)

ORIGIN = f"https://{PROJECT}.vercel.app"
BUDGET = ACTIVE_SECONDS + CLOSE_SECONDS
EXPECTED = {
    "ok": True, "board": True, "versionMatched": True, "anonymous": 200,
    "anonymousAPI": 401, "challenge": 401, "wrong": 401,
}


def options(directory):
    check_dir(directory)
    require(not any((directory / name).exists() for name in (
        "trial", "trial.closed", "worker.closed", "ready.json", "guard.lock",
        "start.pending", "result.json", "evidence",
    )), "not an unused production assessment")
    for name in ("worker", "worker-key", "automation", "experiment", "nonce", "reviewer", "issuer"):
        s = (directory / name).lstat()
        require(stat.S_ISREG(s.st_mode) and stat.S_IMODE(s.st_mode) == 0o600
                and s.st_uid == os.getuid(), "assessment file permissions")
    worker = load(directory / "worker")
    require(HOST.fullmatch(worker["host"]) and
            worker["marker"] == "worker-" + load(directory / "nonce"), "worker mismatch")
    require(re.fullmatch(r"assessment\.[A-Za-z0-9_-]{43}", load(directory / "reviewer"))
            and re.fullmatch(r"[a-f0-9]{64}", load(directory / "issuer")), "assessment only")
    info = load(directory / "experiment")
    require(re.fullmatch(r"[a-f0-9]{7,40}", info["version"])
            and re.fullmatch(r"l1-review-[a-f0-9]{12}", info["workspaceName"])
            and re.fullmatch(r"[a-f0-9]{64}", info["identity"])
            and type(info["usedSeconds"]) is int and 0 <= info["usedSeconds"] <= 10800 - BUDGET
            and type(info["expires"]) is int and info["expires"] > time.time()*1000 + 920000,
            "assessment metadata")
    return {"origin": ORIGIN, "mode": "production", "version": info["version"],
            "workspaceName": info["workspaceName"]}


def receipt(directory, params):
    # A Preview preflight cannot authorize a later run on the public alias.
    return {**params, "worker": load(directory / "worker")["marker"], "checks": EXPECTED,
            "verifiedOneMiB": True}


def checked_options(directory):
    params = options(directory)
    require(load(directory / "production-probe") == receipt(directory, params),
            "public preflight mismatch")
    return params


def preflight(directory):
    params = options(directory)
    require(not (directory / "preflight").exists()
            and not (directory / "production-probe").exists(), "already checked")
    out = control(directory, {**params, "action": "probe"}, timeout=100)
    summarize(out)
    require(all(type(out.get(k)) is type(v) and out[k] == v for k, v in EXPECTED.items()),
            "public entry probe")
    require(out.pop("padding", None) == "A" * 1048576, "worker stream probe")
    token = keychain(build_keychain_helper())
    require(token, "keychain")
    data = OpenLabs(token)._request()
    info = load(directory / "experiment")
    usage = data["usage"]
    limit = usage.get("limitSeconds", 10800)
    require(identity(data) == info["identity"] and data["sandbox"]["state"] == "stopped"
            and type(usage["usedSeconds"]) is int and usage["usedSeconds"] == info["usedSeconds"]
            and type(limit) is int and min(limit, 10800) - usage["usedSeconds"] >= BUDGET,
            "machine or quota changed")
    private(directory / "production-probe", receipt(directory, params))
    private(directory / "preflight", time.time())
    print("Production preflight passed, machine stopped, usage", usage["usedSeconds"], flush=True)


def close(directory):
    check_dir(directory)
    require(not (directory / "trial").exists(), "unexpected trial")

    def retry(operation):
        for wait in (0, 2, 5):
            try:
                time.sleep(wait)
                operation()
                return True
            except Exception:
                pass
        return False

    # Nothing here grants access to the regular product. retire() verifies
    # the project, Preview target and exact worker marker before deletion.
    with ThreadPoolExecutor(2) as pool:
        access = pool.submit(retry, lambda: revoke(directory))
        worker = pool.submit(retry, lambda: retire(directory, "worker"))
        local_ok = True
        for name in ("worker-key", "reviewer", "issuer"):
            try:
                (directory / name).unlink(missing_ok=True)
            except OSError:
                local_ok = False
        return access.result() and worker.result() and local_ok and (directory / "worker.closed").is_file()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dir", type=Path, required=True)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--preflight", action="store_true")
    action.add_argument("--authorized-single-recovery", action="store_true")
    action.add_argument("--close", action="store_true")
    args = parser.parse_args()
    try:
        if args.preflight:
            preflight(args.dir)
        elif args.close:
            require(close(args.dir), "worker cleanup failed")
        else:
            from review import experiment
            experiment(args.dir, production=True)
    except (Exception, KeyboardInterrupt) as exc:
        safe_failure(exc)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

"""Guard cleanup for this run only. Independent of the browser's lifetime."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sys
import time

from review_admin import check_dir, retire, revoke


def close(directory):
    check_dir(directory)

    def retry(operation):
        for wait in (0, 2, 5):
            try:
                time.sleep(wait)
                operation()
                return True
            except Exception:
                pass
        return False

    # Either action closes the third-party path. Always attempt both, even
    # if Vercel's administrative API is slow or returns an interrupted response.
    with ThreadPoolExecutor(2) as pool:
        tasks = [pool.submit(retry, fn) for fn in (
            lambda: revoke(directory), lambda: retire(directory, "trial"))]
        ok = all(task.result() for task in tasks)
    for name in ("reviewer", "issuer"):
        (directory/name).unlink(missing_ok=True)
    return ok


if __name__ == "__main__":
    sys.exit(0 if close(Path(sys.argv[1])) else 1)

"""Only the isolated L1 Preview. No shell, raw CLI output or printed credentials."""
import gzip
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import ssl
import subprocess
import sys
import tempfile
from urllib.parse import urlparse

PROJECT = "ai-builder-l1-redo-20261229"
ROOT = Path(__file__).resolve().parents[2]
HOST = re.compile(PROJECT + r"-[a-z0-9]+-unbelievable1\.vercel\.app")
BASE = f"/v9/projects/{PROJECT}"
ACCESS = f"/v1/projects/{PROJECT}/protection-bypass"


def require(ok, stage):
    if not ok:
        raise ValueError(stage)


def private(path, value):
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_EXCL | os.O_CREAT, 0o600), "w") as out:
        json.dump(value, out)


def load(path):
    return json.loads(path.read_text())


def check_dir(path):
    require(path.resolve() == path and path.name.startswith("l1-review-")
            and path.stat().st_uid == os.getuid() and path.stat().st_mode & 0o777 == 0o700,
            "private directory")


def cli(args, body=None, cwd=None, timeout=35):
    env = dict(os.environ, VERCEL_TELEMETRY_DISABLED="1", DO_NOT_TRACK="1")
    binary = env.get("L1_VERCEL_CLI", "vercel")
    result = subprocess.run([binary, *args], cwd=cwd or tempfile.gettempdir(), env=env,
                            input=json.dumps(body) if body else "", text=True,
                            capture_output=True, timeout=timeout)
    require(result.returncode == 0, "CLI " + args[0] + " " +
            ",".join(k for k in ("401", "403", "404", "409", "429", "invalid", "timeout",
                                  "login", "failed", "exceeded", "limit", "build")
                     if k in result.stderr.lower()))
    return result.stdout


def api(path, method="GET", data=None, timeout=25):
    args = ["api", path, "--raw", "--method", method]
    if data:
        args += ["--input", "-"]
    if method == "DELETE":
        args += ["--dangerously-skip-permissions"]
    raw = cli(args, body=data, timeout=timeout)
    return json.loads(raw) if raw.strip() else {}


def project():
    data = api(BASE)
    require(data.get("name") == PROJECT and not data.get("link") and
            data.get("ssoProtection", {}).get("deploymentType") in
            ("all_except_custom_domains", "all"), "project protection")
    return data


def grant(directory):
    check_dir(directory)
    require(not project().get("protectionBypass"), "other access already present")
    key = secrets.token_hex(16)
    private(directory/"automation", key)
    result = api(ACCESS, "PATCH", {"generate": {"secret": key, "note": "L1 isolated assessment"}})
    require(key in result.get("protectionBypass", {}), "access creation")


def revoke(directory):
    check_dir(directory)
    path = directory/"automation"
    if path.exists():
        key = load(path)
        if key in (project().get("protectionBypass") or {}):
            api(ACCESS, "PATCH", {"revoke": {"secret": key, "regenerate": False}})
        require(key not in (project().get("protectionBypass") or {}), "access not revoked")
        path.unlink()


def retire(directory, role):
    # Only the throwaway deployments created by this run are removable.
    check_dir(directory)
    require(role in ("worker", "trial"), "not disposable")
    path = directory/role
    if not path.exists() or (directory/(role+".closed")).exists():
        return
    record = load(path)
    current = project()
    host = record["host"]
    require(HOST.fullmatch(host) and record["marker"] == role+"-"+load(directory/"nonce"),
            "temporary deployment")
    found = api("/v13/deployments/"+host)
    require(found["projectId"] == current["id"] and found["url"] == host
            and found.get("target") is None and found.get("meta", {}).get("l1checkpoint") == record["marker"]
            and found["id"].startswith("dpl_"), "deployment identity")
    api("/v13/deployments/"+found["id"], "DELETE")
    require(not any(d["url"] == host for d in project()["latestDeployments"]),
            "retirement unconfirmed")
    private(directory/(role+".closed"), True)


def deploy(directory, role, source):
    check_dir(directory)
    require(role in ("worker","trial") and not (directory/role).exists(), "deployment role")
    marker = role+"-"+load(directory/"nonce")
    options = ["deploy","--environment","preview","--project",PROJECT]
    files = json.loads(cli([*options,"--dry","--json"],cwd=source,timeout=90))["files"]
    inventory = {p.relative_to(source).as_posix():p for p in source.rglob("*")
                 if p.is_file() and not p.is_symlink()}
    require(set(inventory) == {i["path"] for i in files}, "inventory")
    for item in files:
        data=inventory[item["path"]].read_bytes()
        require(len(data)==item["size"] and hashlib.sha1(data).hexdigest()==item["sha"], "integrity")
    details=project()
    require(not details.get("protectionBypass"), "access during deployment")
    require([v["key"] for v in details.get("env",[])] == (["L1_REVIEW"] if role=="trial" else []),
            "environment")
    print("Verified",role,"manifest",len(files),flush=True)
    output=cli([*options,"--archive=tgz","--yes","--meta","l1checkpoint="+marker],
               cwd=source,timeout=300)
    matches=HOST.findall(output)
    require(matches, "missing preview address")
    host=matches[-1]
    private(directory/role, {"host":host,"marker":marker})
    d=api("/v13/deployments/"+host)
    require(d["projectId"]==details["id"] and d["url"]==host and d.get("target") is None
            and d.get("meta",{}).get("l1checkpoint")==marker and d["readyState"]=="READY",
            "deployment mismatch")
    print("Protected Preview READY",role,flush=True)


def worker(directory):
    check_dir(directory)
    password=secrets.token_hex(32)
    private(directory/"worker-key",password)
    with tempfile.TemporaryDirectory(prefix="l1-remote-chrome-") as folder:
        target=Path(folder)
        (target/"api").mkdir()
        (target/"tests/l1").mkdir(parents=True)
        (target/"public").mkdir()
        (target/"public/index.html").write_text("<!doctype html><title>Restricted</title>")
        body=(ROOT/"scripts/l1/browser_worker.mjs").read_text()
        require(body.count("REPLACE_WORKER_SHA256")==1, "worker source")
        (target/"api/worker.mjs").write_text(body.replace("REPLACE_WORKER_SHA256",hashlib.sha256(password.encode()).hexdigest()))
        for name in ("cloud-editor","editor-flow","editor-geometry","evidence","render-report"):
            shutil.copyfile(ROOT/f"tests/l1/{name}.mjs", target/f"tests/l1/{name}.mjs")
        private(target/"package.json", {"type":"module","private":True,"engines":{"node":"24.x"},
            "dependencies":{"playwright-core":"1.58.2","@sparticuz/chromium":"147.0.2"}})
        private(target/"vercel.json", {"framework":None,"outputDirectory":"public","buildCommand":"",
            "installCommand":"npm install --ignore-scripts --no-audit --no-fund",
            "functions":{"api/worker.mjs":{"maxDuration":300,
            "includeFiles":"node_modules/@sparticuz/chromium/bin/**"}}})
        deploy(directory,"worker",target)


def control(directory, payload, timeout=285):
    """Administrative run command only. The remote browser uses direct HTTPS."""
    import io
    import time

    check_dir(directory)
    host=load(directory/"worker")["host"]
    require(HOST.fullmatch(host), "worker")
    streaming = payload.get("mode") == "production" and payload.get("action") in ("probe", "timing", "capture")
    deadline = time.monotonic() + timeout
    options={"timeout":timeout,"context":ssl.create_default_context()}
    proxy=urlparse(os.environ.get("HTTPS_PROXY",""))
    if proxy.hostname in ("127.0.0.1","localhost") and proxy.scheme=="http":
        connection=http.client.HTTPSConnection(proxy.hostname,proxy.port,**options)
        connection.set_tunnel(host,443)
    else:
        connection=http.client.HTTPSConnection(host,**options)
    try:
        connection.request("POST","/api/worker",json.dumps(payload).encode(),{
            "Authorization":"Bearer "+load(directory/"worker-key"),
            "x-vercel-protection-bypass":load(directory/"automation"),
            "Content-Type":"application/json","Accept-Encoding":"identity" if streaming else "gzip",
            "Cache-Control":"no-store"})
        result=connection.getresponse()
        require(result.status==200, "worker HTTP "+str(result.status))
        if streaming:
            # Consume JSON whitespace heartbeats without buffering at a
            # compression proxy or retrying a possibly accepted browser run.
            # Allow 3.5 MB of encoded attachments plus Base64 expansion.
            limit = 5_000_000
            data = bytearray()
            while True:
                remaining = deadline - time.monotonic()
                require(remaining > 0, "worker deadline")
                if connection.sock is not None:
                    connection.sock.settimeout(remaining)
                chunk = result.read1(65536)
                if not chunk:
                    break
                require(len(data) + len(chunk) <= limit, "worker size")
                data.extend(chunk)
            require(result.length in (None, 0), "incomplete worker response")
            encoding = result.getheader("Content-Encoding", "identity").lower()
            require(encoding in ("identity", "gzip"), "worker encoding")
            if encoding == "gzip":
                with gzip.GzipFile(fileobj=io.BytesIO(data)) as stream:
                    data = stream.read(limit + 1)
                require(len(data) <= limit, "worker size")
            return json.loads(data)
        content=result.read(4600000)
        if result.getheader("Content-Encoding")=="gzip":
            content=gzip.decompress(content)
        return json.loads(content)
    finally:
        connection.close()


def summarize(result):
    print({k:v for k,v in result.items() if k in (
        "ok","stage","anonymous","anonymousAPI","browser","entered","versionMatched",
        "board","disabled","challenge","wrong","durationMs","exportVerified")
        and (type(v) in (bool,int) or (k=="stage" and re.fullmatch("[A-Za-z -]{1,32}",v)))},flush=True)


def safe_failure(exc):
    print("Failed:", str(exc) if type(exc) is ValueError and re.fullmatch(
        "[a-zA-Z0-9., -]{1,80}",str(exc)) else type(exc).__name__,file=sys.stderr)

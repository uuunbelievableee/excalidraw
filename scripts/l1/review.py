"""Operator for an explicitly approved, single protected Preview trial.

The Mac provisions a short review window and runs an independent stop guard.
Only Vercel and OpenLabs serve the board, editor and all session requests.
"""
import argparse
import base64
from datetime import datetime, timezone
import hashlib
import hmac
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time

from cloud_guard import identity
from close_review import close
from guard import OpenLabs
from lab import build_keychain_helper, keychain, start_private
from review_admin import (BASE, HOST, PROJECT, ROOT, api, check_dir, control, deploy,
                          grant, load, private, project, require, safe_failure, summarize)
import json


def setup(directory, candidate):
    """Deploy only when both the guarded credentials and the test host are ready."""
    check_dir(directory)
    require((directory/"worker").exists() and not (directory/"guard.lock").exists(), "worker first")
    p=project()
    require(not p.get("env") and not p.get("protectionBypass"), "nonempty environment")
    token=keychain(build_keychain_helper())
    require(token, "missing keychain item")
    data=OpenLabs(token)._request()
    used=data["usage"]["usedSeconds"]
    require(data["sandbox"]["state"]=="stopped" and type(used) is int and 0<=used<10800,"status")
    review={"identity":identity(data),"workspaceName":"l1-review-"+secrets.token_hex(6),
            "usedSeconds":used}
    version=load(candidate/"public/version.json")["version"].split("-")[-1]
    require(re.fullmatch("[0-9a-f]{7,40}",version), "version")
    # Keep secrets in process memory or the operator's private directory only.
    result=subprocess.run(["node","--input-type=module","-e",
      "import {newGrant} from './server/access.mjs';process.stdout.write(JSON.stringify(await newGrant('reviewer')))"],
      cwd=ROOT,capture_output=True,check=True,timeout=10)
    reviewer=json.loads(result.stdout)
    nonce=secrets.token_hex(32)
    expires=int(time.time()*1000)+3600000
    secret={"token":token,"grants":reviewer["verifier"],"review":review,
            "signingKey":secrets.token_urlsafe(32),"issuer":nonce,"expires":expires}
    private(directory/"reviewer",reviewer["code"])
    private(directory/"issuer",nonce)
    private(directory/"experiment",{**review,"version":version,"expires":expires})
    with tempfile.TemporaryDirectory(prefix="l1-temporary-app-") as folder:
        target=Path(folder)
        shutil.copytree(candidate/"public",target/"public")
        for name in ("package.json","vercel.json"):
            shutil.copyfile(candidate/name,target/name)
        (target/"api").mkdir()
        (target/"server").mkdir()
        for name in ("access","gateway","openlabs"):
            shutil.copyfile(ROOT/f"server/{name}.mjs",target/f"server/{name}.mjs")
        wrapper=(ROOT/"scripts/l1/trial_api.mjs").read_text()
        require(wrapper.count("../../server/")==3,"adapter")
        (target/"api/sandbox.mjs").write_text(wrapper.replace("../../server/","../server/"))
        # Restrict the temporary sensitive value to Preview. Vercel snapshots
        # variables at deploy time, so also retire this exact deployment at close.
        try:
            api(f"/v10/projects/{PROJECT}/env","POST",{
                "key":"L1_REVIEW","type":"sensitive","target":["preview"],
                "value":json.dumps(secret,separators=(",",":"))})
            deploy(directory,"trial",target)
        finally:
            clear_review_env(directory)


def clear_review_env(directory):
    check_dir(directory)
    require((directory/"experiment").is_file(),"missing scope")
    matches=[v for v in project().get("env",[]) if v["key"]=="L1_REVIEW"]
    if matches:
        require(len(matches)==1 and matches[0]["target"]==["preview"]
                and matches[0]["type"]=="sensitive","wrong environment")
        api(BASE+"/env/"+matches[0]["id"],"DELETE")
    require(not any(v["key"]=="L1_REVIEW" for v in project().get("env",[])),"environment retained")
    print("Preview variable absent",flush=True)


def options(directory):
    info=load(directory/"experiment")
    host=load(directory/"trial")["host"]
    require(HOST.fullmatch(host), "trial host")
    return {"origin":"https://"+host,"version":info["version"],"workspaceName":info["workspaceName"],
            "mode":"automation","share":load(directory/"automation")}


def preflight(directory):
    check_dir(directory)
    require(not (directory/"start.pending").exists(),"already used")
    if not (directory/"automation").exists():
        grant(directory)
    params=options(directory)
    out=control(directory,{**params,"action":"probe"},100)
    summarize(out)
    require(out.get("ok") and out.get("board") and out.get("versionMatched")
            and out.get("challenge")==401 and out.get("wrong")==401,"entry probe")
    private(directory/"preflight",time.time())


def ticket(directory, origin, deadline, resume_by):
    code=load(directory/"reviewer")
    fields=[code,str(deadline),str(resume_by)]
    tag=hmac.new(bytes.fromhex(load(directory/"issuer")),
                 "|".join([origin,*fields]).encode(),hashlib.sha256).hexdigest()
    return ".".join([*fields,tag])


def save_report(out, dest):
    files=out.pop("files",{})
    if not files:
        return
    require("index.html" in files and len(files)<=11, "report")
    dest.mkdir(mode=0o700)
    for name,value in files.items():
        blob=base64.b64decode(value,validate=True)
        if name=="index.html":
            require(blob.startswith(b"<!doctype html>") and
                    not re.search(rb"https?://|daytonaproxy|__Host-|<script|<iframe|/Users/|[A-Za-z0-9_-]{48}",blob,re.I),
                    "report privacy")
        else:
            require(re.fullmatch(r"(0[1-9]|10)\.png",name) and blob.startswith(b"\x89PNG\r\n\x1a\n"),"image")
        with os.fdopen(os.open(dest/name,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600),"wb") as f:
            f.write(blob)
    print("Report",dest/"index.html",flush=True)


def record_pass(result, dest, action):
    # Commit the allowlisted measurements before processing a potentially
    # incomplete or malformed attachment. Never retry the browser action.
    metrics={k:result[k] for k in ("ok","stage","sample","partial","network","durationMs","exportVerified")
             if k in result}
    require(not re.search(r"https?://|daytonaproxy|__Host-|[A-Za-z0-9_-]{48}",json.dumps(metrics),re.I),
            "metrics privacy")
    private(dest/(action+".json"),metrics)
    try:
        require(action=="timing" and result.get("ok") or result.get("files"),"missing report")
        save_report(result,dest/action)
        return metrics,True
    except Exception:
        print("Report unavailable for",action,"- assessment incomplete",flush=True)
        return metrics,False


def finish_guard(guard, directory, *, no_start_cleanup=None):
    if guard.poll() is None:
        guard.terminate()
    guard.wait(timeout=125)
    if not (directory/"start.pending").exists():
        # Only clean up unused test resources after the guard has exited.
        require((no_start_cleanup or close)(directory),"preflight cleanup failed")
    outcome=load(directory/"result.json")
    print("Independent guard",outcome,flush=True)
    require(outcome["pending"] and outcome["stopped"] and outcome["sameMachine"]
            and outcome["closed"] and outcome["usedAfter"] is not None, "check guard")


def experiment(directory, *, production=False):
    check_dir(directory)
    require(not any((directory/n).exists() for n in ("guard.lock","start.pending","result.json")), "spent")
    info=load(directory/"experiment")
    require(0<=time.time()-load(directory/"preflight")<1800 and
            info["expires"]>time.time()*1000+920000,"fresh preflight required")
    if production:
        import production_review
        params=production_review.checked_options(directory)
    else:
        params=options(directory)
    token=keychain(build_keychain_helper())
    require(token,"keychain")
    root=ROOT/".l1-evidence"
    require(root.is_dir() and not root.is_symlink(),"evidence root")
    dest=Path(tempfile.mkdtemp(prefix=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H%M%SZ-"),dir=root))
    private(directory/"evidence",str(dest))
    print("Evidence",dest,flush=True)
    def interrupt(*_):
        raise KeyboardInterrupt
    for sig in (signal.SIGTERM,signal.SIGHUP):
        signal.signal(sig,interrupt)
    guard=start_private([sys.executable,"-B","scripts/l1/cloud_guard.py","--dir",str(directory),
                         "--confirm-exclusive-use",*(["--production-worker"] if production else [])],
                        json.dumps({"token":token,"identity":info["identity"],"parent":os.getpid()}),
                        start_new_session=True)
    try:
        if sys.platform=="darwin":
            subprocess.Popen(["/usr/bin/caffeinate","-i","-w",str(guard.pid)],
                             stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        ready=directory/"ready.json"
        cutoff=time.monotonic()+23
        while not ready.exists():
            require(guard.poll() is None and time.monotonic()<cutoff,"guard failed")
            time.sleep(.2)
        window=load(ready)
        require(window["pid"]==guard.pid and window["identity"]==info["identity"]
                and window["usedSeconds"]==info["usedSeconds"],"guard preflight mismatch")
        deadline=window["deadlineMs"]-3000
        print("Guard ready UTC cutoff",datetime.fromtimestamp(deadline/1000,timezone.utc).isoformat(),
              "usage",window["usedSeconds"],flush=True)
        timing=None
        reports_ok=True
        # The first capability is minted once, only after the ready record.
        # Neither navigation nor an authenticated reconnection gets this right.
        private(directory/"start.pending",True)
        for action in ("timing","capture"):
            require(guard.poll() is None and load(ready)==window and
                    deadline-time.time()*1000>180000, "guard expired")
            by=int((directory/"start.pending").stat().st_mtime*1000)+38000 if action=="timing" else 0
            auth=ticket(directory,params["origin"],deadline,by)
            print("Cloud browser",action,flush=True)
            result=control(directory,{**params,"action":action,"accessCode":auth,
                                     "deadlineMs":deadline,"timing":timing},timeout=290)
            summarize(result)
            metrics,saved=record_pass(result,dest,action)
            reports_ok=reports_ok and saved
            if action=="timing":
                timing=metrics
                if result.get("ok"):
                    print("Input, prompt, Python (ms)",*[metrics["sample"].get(k)
                          for k in ("inputMs","startupMs","outputMs")],flush=True)
                else:
                    data=OpenLabs(token)._request()
                    require(identity(data)==info["identity"] and data["sandbox"]["state"]=="started",
                            "timing failed without active machine")
            else:
                require(reports_ok,"incomplete evidence")
                require(result.get("ok"),"screenshot flow")
                if production:
                    require(result.get("exportVerified") is True,"export incomplete")
                require(timing and timing.get("ok"),"timing incomplete")
    finally:
        for sig in (signal.SIGINT,signal.SIGTERM,signal.SIGHUP):
            signal.signal(sig,signal.SIG_IGN)
        finish_guard(guard,directory,no_start_cleanup=production_review.close if production else None)


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--authorized-single-recovery",action="store_true",required=True)
    parser.add_argument("--dir",type=Path,required=True)
    args=parser.parse_args()
    try:
        experiment(args.dir)
    except (Exception,KeyboardInterrupt) as error:
        safe_failure(error)
        sys.exit(1)

#!/usr/bin/env python3
"""Bounded read-only readiness inspection; never starts/stops/installs a service."""
import argparse
import hashlib
import json
import platform
import sys
import time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent / 'openlabs-rebuild'))
import cloud_init as verified

HTTP_REASONS = verified.START_FAILURE_CODES

def observe(home):
    state=home/'.local/state/ai-builder-init'
    config=home/'.config/code-server/config.yaml'
    marker=state/'ready.json'; pidfile=state/'service.json'
    snapshot={'processVerified':False,'portListening':False,'port':8080,'startupMarker':'unknown'}
    if any(p.is_symlink() for p in [home/'.local',home/'.local/state',state,home/'.config',config.parent,config,marker,pidfile]):
        return {**snapshot,'failureCode':'configuration_unverified'}
    try:
        if marker.exists():
            phase=json.loads(marker.read_text()).get('phase')
            if phase in {'starting','ready','failed'}:snapshot['startupMarker']=phase
        snapshot['portListening']=verified.occupied()
        if not pidfile.exists():
            return {**snapshot,'failureCode':'startup_not_complete' if snapshot['startupMarker']=='starting' else 'process_not_running'}
        pid=json.loads(pidfile.read_text()).get('pid')
        arch={'x86_64':'amd64','aarch64':'arm64'}.get(platform.machine())
        if not arch:return {**snapshot,'failureCode':'process_identity_unverified'}
        base=home/'.local/lib'/('code-server-'+verified.VERSION+'-linux-'+arch)
        try:verified.process_matches(pid,base,config)
        except verified.InitError:
            return {**snapshot,'failureCode':'process_identity_unverified'}
        snapshot['processVerified']=True
        if not snapshot['portListening']:return {**snapshot,'failureCode':'port_not_listening'}
        opener=verified.urllib.request.build_opener(verified.urllib.request.ProxyHandler({}),verified.NoRedirect())
        try:
            status,_,body=verified.local_request(opener,'/login')
            snapshot['loginHttpStatus']=status
            if status!=200 or b'name="password"' not in body or b'code-server' not in body.lower():
                return {**snapshot,'failureCode':'http_check_failed','httpReason':'login_health_failed'}
        except Exception:
            return {**snapshot,'failureCode':'http_check_failed','httpReason':'login_transport_failed'}
        return snapshot
    except (OSError,ValueError,TypeError,AttributeError):
        return {**snapshot,'failureCode':'configuration_unverified'}

def confirm_process_absent(home=None,proc_root='/proc'):
    """Positive absence evidence only; unreadable /proc or a live port refuses start."""
    home=Path(home) if home is not None else Path.home()
    result={'absenceConfirmed':False,'inspectionComplete':False,'portListening':verified.occupied(),'matchingProcesses':0}
    if result['portListening']:return result
    bases=[str(home/'.local/lib'/('code-server-'+verified.VERSION+'-linux-'+arch)) for arch in ('amd64','arm64')]
    root=Path(proc_root)
    try:entries=list(root.iterdir())
    except OSError:return result
    complete=True
    for entry in entries:
        if not entry.name.isdigit():continue
        try:
            args=entry.joinpath('cmdline').read_bytes().split(b'\0')
            executable=str(entry.joinpath('exe').resolve(strict=True))
        except FileNotFoundError:continue
        except OSError:complete=False;continue
        if any(base.encode() in arg for base in bases for arg in args) or any(executable.startswith(base+'/') for base in bases):
            result['matchingProcesses']+=1
    result['inspectionComplete']=complete
    result['absenceConfirmed']=complete and result['matchingProcesses']==0
    return result


def authenticated_check(home,snapshot):
    config=home/'.config/code-server/config.yaml';manifest=home/'.local/state/ai-builder-init/authentication.json'
    try:
        if manifest.is_symlink() or config.is_symlink() or config.stat().st_mode & 0o777 != 0o600:
            raise ValueError()
        raw=config.read_bytes()
        if hashlib.sha256(raw).hexdigest()!=json.loads(manifest.read_text()).get('configSHA256'):raise ValueError()
        lines=raw.decode().splitlines()
        if 'auth: password' not in lines:raise ValueError()
        password=json.loads(next(x[len('password: '):] for x in lines if x.startswith('password: ')))
        if not isinstance(password,str) or len(password)<32:raise ValueError()
    except (OSError,ValueError,TypeError,AttributeError,StopIteration):
        return {**snapshot,'ready':False,'failureCode':'configuration_unverified'}
    original=verified.local_request
    last_status={}
    def tracked(*args,**kwargs):
        result=original(*args,**kwargs);last_status['lastHttpStatus']=result[0];return result
    try:
        verified.local_request=tracked
        health=verified.health(password)
        if not (health.get('loginHttpStatus')==200 and health.get('authenticatedEditorHttpStatus')==200 and health.get('passwordAuthenticationVerified') is True and health.get('authenticatedEditorVerified') is True):
            return {**snapshot,'ready':False,'failureCode':'http_check_failed','httpReason':'authenticated_editor_health_failed'}
        if not verified.occupied():return {**snapshot,'ready':False,'failureCode':'port_not_listening'}
        return {**snapshot,'ready':True,'phase':'ready','passwordAuthenticationVerified':True,'authenticatedEditorHttpStatus':200}
    except verified.InitError as error:
        reason=error.code if error.code in HTTP_REASONS else 'unclassified_http_failure'
        return {**snapshot,**last_status,'ready':False,'failureCode':'http_check_failed','httpReason':reason}
    except Exception:
        return {**snapshot,**last_status,'ready':False,'failureCode':'http_check_failed','httpReason':'authenticated_transport_failed'}
    finally:
        verified.local_request=original
        password=''

def check(home=None,wait_seconds=20):
    home=Path(home) if home is not None else Path.home()
    deadline=time.monotonic()+min(20,max(0,wait_seconds));attempts=0
    while True:
        attempts+=1;snapshot=observe(home)
        if 'failureCode' not in snapshot:
            result=authenticated_check(home,snapshot)
            return {**result,'phase':'ready' if result.get('ready') else 'failed','attempts':attempts}
        code=snapshot['failureCode']
        retry=code in {'startup_not_complete','port_not_listening','http_check_failed'}
        if not retry or time.monotonic()>=deadline:
            return {**snapshot,'ready':False,'phase':'failed','attempts':attempts,'waitExhausted':retry}
        time.sleep(min(1,max(0,deadline-time.monotonic())))

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--wait-seconds',type=int,default=20)
    args=parser.parse_args()
    print(json.dumps(check(wait_seconds=args.wait_seconds),separators=(',',':')))

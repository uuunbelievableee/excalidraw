#!/usr/bin/env python3
# One-off execution recipe; lifecycle and shutdown use the existing controller.
import contextlib, getpass, http.cookiejar, importlib.util, json, os, subprocess, sys, time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit
from urllib.request import build_opener, HTTPCookieProcessor, HTTPRedirectHandler, Request
from unittest.mock import patch
ROOT=Path('/Users/unbelievable/projects/AI-Builder/excalidraw')
sys.path.insert(0,str(ROOT/'scripts'))
import openlabs_experiment_controller as control
OUT=Path('/private/tmp/l1-course-probe-execution/result.json')
report={'fixedIdentity':control.EXPECTED,'budgetSeconds':1200,'reserveSeconds':300,'codeServerAuthChanged':False,'previewConfigChanged':False}
def save():
    OUT.write_text(json.dumps(report,indent=2)); OUT.chmod(0o600)
def phase(name):
    report['phase']=name; save(); print('PHASE: '+name,flush=True)
class SafeRedirect(HTTPRedirectHandler):
    def __init__(self,origin): self.origin=origin; self.statuses=[]
    def redirect_request(self,req,fp,code,msg,headers,newurl):
        p=urlsplit(newurl)
        if p.scheme!='https' or (p.hostname,p.port)!=self.origin or len(self.statuses)>=4:
            raise RuntimeError('redirect_policy_rejected')
        self.statuses.append(code)
        return super().redirect_request(req,fp,code,msg,headers,newurl)
NODE=r'''
const fs=require('fs'),path=require('path');
const root='/Users/unbelievable/projects/AI-Builder/excalidraw';
const WebSocket=require(require.resolve('ws',{paths:[root]}));
const {HttpsProxyAgent}=require(require.resolve('https-proxy-agent',{paths:[root]}));
const p=JSON.parse(fs.readFileSync(0,'utf8')); const out={httpStatus:null,opened:false,fixedEcho:false};
let ended=false;let ws;
const finish=()=>{if(ended)return;ended=true;clearTimeout(timer);if(ws)ws.terminate();process.stdout.write(JSON.stringify(out));};
const timer=setTimeout(()=>{out.reason='bounded_timeout';finish()},12000);
try {
 ws=new WebSocket(p.url,{origin:p.origin,headers:p.cookie?{Cookie:p.cookie}:{},agent:process.env.HTTPS_PROXY?new HttpsProxyAgent(process.env.HTTPS_PROXY):undefined,handshakeTimeout:8000});
 ws.on('upgrade',r=>{out.httpStatus=r.statusCode;out.probeMarker=r.headers['x-preview-probe']==='sandbox'});
 ws.on('open',()=>{out.opened=true;ws.send('probe')});
 ws.on('message',data=>{out.fixedEcho=data.toString()==='OPENLABS_PREVIEW_WS_OK';finish()});
 ws.on('unexpected-response',(_,r)=>{out.httpStatus=r.statusCode;out.probeMarker=r.headers['x-preview-probe']==='sandbox';out.reason='handshake_not_upgraded';r.destroy();finish()});
 ws.on('error',e=>{out.reason=typeof e.code==='string'&&/^[A-Z0-9_]{1,48}$/.test(e.code)?e.code:'websocket_transport_error';finish()});
} catch(_){out.reason='websocket_setup_error';finish()}
'''
client=None;watchdog=None;state=None;token='';capability=''
try:
    if control._runtime_dir_path().exists(): raise RuntimeError('existing_watchdog_runtime')
    phase('hidden_credential_input')
    token=getpass.getpass('Lab Token (hidden input, entered once): ')
    client=control.OpenLabs(token)
    initial=control._snapshot(client); report['initialGet']=initial; save()
    print(json.dumps(initial),flush=True)
    if initial['state'] not in ('stopped','started'): raise RuntimeError('sandbox_not_resumable')
    if not isinstance(initial['remainingSeconds'],int) or initial['remainingSeconds']<1200: raise RuntimeError('quota_below_budget')
    state=control._new_runtime_dir()
    watchdog=control.start_watchdog(token,state,1200,300)
    control._wait_watchdog_ready(watchdog,state)
    report['watchdogReady']=True;report['watchdogPid']=watchdog.pid;report['runtimeDirectory']=str(state)
    report['startedAt']=datetime.now(timezone.utc).isoformat();phase('watchdog_ready_before_resume')
    report['runningGet']=control.start_existing(client,state_dir=state);phase('no_data_probe_setup')
    from proxy_experiment import run
    run(client,state,report,phase)
except BaseException as error:
    report['failedAt']=report.get('phase')
    if state is not None and (state/'controller-result.json').exists():
        report['resumeDiagnostic']=json.loads((state/'controller-result.json').read_text())
    report['failureType']=type(error).__name__
    if type(getattr(error,'exit_code',None)) is int and -255<=error.exit_code<=255:report['failureExitCode']=error.exit_code
    if isinstance(error,RuntimeError) and str(error) in {'proxy_remote_command_failed','identity_mismatch','official_preview_url_invalid','preview_path_requires_adapter','browser_result_missing','first_proxy_validation_failed','proxy_101_not_confirmed','original_editor_not_ready'}:report['failureReason']=str(error)
    if isinstance(error,RuntimeError) and str(error) in {'existing_watchdog_runtime','sandbox_not_resumable','quota_below_budget','existing_probe_setup_failed','capability_not_available','redirect_policy_rejected','websocket_process_failed'}:report['failureReason']=str(error)
    if hasattr(error,'code') and isinstance(error.code,int):report['failureHttpStatus']=error.code
    report['accessControlConclusion']='insufficient_evidence_no_authentication_switch';phase('bounded_failure_stop_requested')
finally:
    capability='';token=''
    if client is not None and report.get('remoteProxySource') and not report.get('proxyCleanup'):
        try:
            from proxy_experiment import cleanup_proxy
            report['proxyCleanup']=cleanup_proxy(client,report['remoteProxySource'])
        except Exception:report['proxyCleanup']=False
    if watchdog is not None:
        if state.exists() and watchdog.poll() is None:control._request_watchdog_stop(state)
        while watchdog.poll() is None:time.sleep(1)
        report['watchdogExitCode']=watchdog.returncode
        report['watchdogArchives']=[str(p) for p in sorted(Path('/private/tmp/ai-builder-openlabs-diagnostics').glob('experiment-result-*.json'))[-1:]]
    if client is not None:
        try:report['finalGet']=control._snapshot(client)
        except Exception:report['finalGetError']='read_failed'
        client.token=''
    phase('finished');print('SANITIZED_RESULT: '+str(OUT),flush=True)
    print('FINAL_GET: '+json.dumps(report.get('finalGet',{})),flush=True)

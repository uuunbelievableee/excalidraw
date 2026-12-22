"""Experiment steps only; the existing controller owns credentials, start and STOP."""
import base64,hashlib,json,os,secrets,shlex,subprocess,time
from pathlib import Path
from urllib.parse import urlsplit
ROOT=Path('/Users/unbelievable/projects/AI-Builder/excalidraw')
PORT=8092
BOARD='https://excalidraw-git-deliver-l1-course-native-zero-cost-unbelievable1.vercel.app'

def source():
    return (ROOT/'scripts/deployment-feasibility/internal-proxy-experiment.mjs').read_text()

def execute(client, code, timeout=20):
    r=client._call('POST','/sandbox/exec',{'command':'python3 -c '+shlex.quote(code),'timeout':timeout},timeout=min(timeout+10,40))
    if r.get('exitCode')!=0:
        error=RuntimeError('proxy_remote_command_failed');error.exit_code=r.get('exitCode');raise error
    return r.get('result','')

def run(client,state,report,phase):
    import openlabs_experiment_controller as c
    remote=None
    try:
        phase('bounded_original_8080_readiness')
        files={name:base64.b64encode(path.read_bytes()).decode() for name,path in {
            'readonly_editor_health.py':ROOT/'scripts/readonly_editor_health.py',
            'cloud_init.py':ROOT/'scripts/openlabs-rebuild/cloud_init.py',
            'entry-hashes.json':ROOT/'scripts/openlabs-rebuild/entry-hashes.json'}.items()}
        import zlib
        payload=json.dumps(files,separators=(',',':')).encode();payload_hash=hashlib.sha256(payload).hexdigest()
        encoded=base64.b64encode(zlib.compress(payload,9)).decode();cache='/tmp/l1-health-'+secrets.token_hex(12)+'.b64'
        for offset in range(0,len(encoded),1024):
            piece=encoded[offset:offset+1024]
            execute(client,'from pathlib import Path;p=Path('+repr(cache)+');'+('assert not p.exists();p.write_text("");p.chmod(0o600);' if offset==0 else '')+'assert not p.is_symlink();p.open("a").write('+repr(piece)+')')
        command="""import base64,hashlib,json,subprocess,sys,tempfile,zlib
from pathlib import Path
p=Path(%r)
raw=zlib.decompress(base64.b64decode(p.read_bytes()));assert hashlib.sha256(raw).hexdigest()==%r
p.unlink();files=json.loads(raw)
with tempfile.TemporaryDirectory(prefix='l1-readonly-health-') as d:
 root=Path(d)
 for name in ('readonly_editor_health.py','cloud_init.py','entry-hashes.json'):
  target=root/name;target.write_bytes(base64.b64decode(files[name]));target.chmod(0o600)
 try:
  r=subprocess.run([sys.executable,'-B',str(root/'readonly_editor_health.py'),'--wait-seconds','15'],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=36)
  try:receipt=json.loads(r.stdout.decode().strip().splitlines()[-1])
  except (ValueError,IndexError,UnicodeError):receipt={'ready':False,'phase':'failed','failureCode':'health_helper_response_invalid'}
  receipt['healthCommandExitCode']=r.returncode
  if not receipt.get('ready') and receipt.get('failureCode') in ('process_not_running','process_identity_unverified','startup_not_complete'):
   sys.path.insert(0,str(root));import readonly_editor_health as inspector
   receipt['absenceEvidence']=inspector.confirm_process_absent()
 except subprocess.TimeoutExpired:receipt={'ready':False,'phase':'failed','failureCode':'health_helper_timeout'}
 print(json.dumps(receipt,separators=(',',':')))
"""%(cache,payload_hash)
        report['originalEditorHealth']=json.loads(execute(client,command,timeout=40))
        if not report['originalEditorHealth'].get('ready'):
            absence=report['originalEditorHealth'].get('absenceEvidence') or {}
            if not (absence.get('absenceConfirmed') is True and absence.get('inspectionComplete') is True and absence.get('portListening') is False):raise RuntimeError('original_editor_not_ready')
            report['originalEditorBeforeStart']=report['originalEditorHealth']
            report['editorStartAttempts']=1
            phase('start_confirmed_absent_editor_once')
            try:
                receipt=c.ensure_remote_code_server_ready(client)
            except c.RemoteCodeServerFailure as error:
                report['editorStartFailure']={'reason':error.reason,'receipt':error.receipt}
                raise
            report['originalEditorHealth']={**receipt,'ready':True,'phase':'ready','existingProcessStartedOnce':True}
            phase('original_editor_ready_after_single_start')
        phase('independent_port_preview_issuance')
        preview=client._call('POST','/sandbox/preview',{'port':PORT})
        u=urlsplit(preview['url'])
        if u.scheme!='https' or not u.hostname or u.username or u.password:raise RuntimeError('official_preview_url_invalid')
        if u.path not in ('','/'):raise RuntimeError('preview_path_requires_adapter')
        origin='https://'+u.netloc
        report['previewExpiresAt']=preview.get('expiresAt');report['proxyPort']=PORT
        phase('upload_existing_proxy_adapter')
        import zlib
        content=source().encode();digest=hashlib.sha256(content).hexdigest();report['proxySourceSHA256']=digest
        remote='/tmp/l1-proxy-'+secrets.token_hex(8)+'.mjs';encoded=base64.b64encode(zlib.compress(content,9)).decode()
        for i in range(0,len(encoded),1024):
            block=encoded[i:i+1024]
            execute(client,'from pathlib import Path;import base64;'+f'p=Path({remote!r});'+('p.write_bytes(b"");p.chmod(0o700);' if i==0 else '')+f'p.open("ab").write(base64.b64decode({block!r}))')
        execute(client,'from pathlib import Path;import zlib;p=Path('+repr(remote)+');p.write_bytes(zlib.decompress(p.read_bytes()))')
        launch='''import hashlib,json,os,secrets,shutil,socket,subprocess
from pathlib import Path
p=Path(%r)
assert hashlib.sha256(p.read_bytes()).hexdigest()==%r
s=socket.socket();assert s.connect_ex(('127.0.0.1',8092))!=0;s.close()
node=shutil.which('node') or str(Path.home()/'.local/lib/code-server-4.146.0-linux-amd64/lib/node')
assert Path(node).is_file()
cfg=p.with_suffix('.json'); password=secrets.token_hex(32)
cfg.write_text(json.dumps({'origin':%r,'password':password}));cfg.chmod(0o600)
log=p.with_suffix('.log');fd=os.open(log,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
proc=subprocess.Popen([node,str(p),str(cfg)],env={'PATH':os.environ.get('PATH','/usr/bin:/bin'),'HOME':str(Path.home())},stdout=fd,stderr=fd,start_new_session=True);os.close(fd)
p.with_suffix('.pid').write_text(str(proc.pid))
print(json.dumps({'pid':proc.pid,'password':password}))
'''%(remote,digest,origin)
        receipt=json.loads(execute(client,launch));report['proxyPid']=receipt['pid']
        phase('real_https_proxy_browser_validation')
        password=c.copy_existing_code_server_password(client,copy_to_clipboard=False)
        inp={'url':preview['url'],'origin':origin,'gatewayPassword':receipt['password'],'editorPassword':password}
        browserFile=Path('/private/tmp/l1-course-probe-execution/proxy-browser-result.json')
        browserFile.unlink(missing_ok=True)
        process=subprocess.Popen(['node',str(Path(__file__).with_name('proxy_browser.cjs'))],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,cwd=ROOT)
        process.stdin.write(json.dumps(inp));process.stdin.close()
        import select
        deadline=time.monotonic()+180
        buffered=''
        while process.poll() is None:
            if time.monotonic()>=deadline:
                process.terminate();process.wait(timeout=5);raise RuntimeError('browser_runner_timeout')
            readable,_,_=select.select([process.stdout],[],[],.25)
            if not readable:continue
            buffered+=os.read(process.stdout.fileno(),4096).decode('utf8')
            lines=buffered.split('\n');buffered=lines.pop()
            for line in lines:
                try:event=json.loads(line)
                except ValueError:continue
                login_phase=event.get('phase')
                if login_phase in ('cross_site_gateway_login','existing_code_server_password_login'):phase(login_phase)
        process.wait()
        password='';inp.clear();receipt.clear()
        if not browserFile.exists():raise RuntimeError('browser_result_missing')
        report['proxyBrowser']=json.loads(browserFile.read_text())
        phase('collect_real_proxy_handshake_result')
        logs=execute(client,'from pathlib import Path;import json;\np=Path('+repr(remote)+').with_suffix(".log")\nfor line in p.read_text()[-65536:].splitlines():\n try:\n  x=json.loads(line)\n  if x.get("event") in ("ws_upgrade","rejected","login_origin"):print(json.dumps(x))\n except ValueError:pass')
        report['proxyUpgradeEvidence']=[json.loads(x) for x in logs.splitlines() if x.startswith('{')]
        if process.returncode or not report['proxyBrowser'].get('passed'):raise RuntimeError('first_proxy_validation_failed')
        if not any(x.get('httpStatus')==101 for x in report['proxyUpgradeEvidence']):raise RuntimeError('proxy_101_not_confirmed')
        report['realProxyChainPassed']=True
        report['previewProductAcceptance']='not_run_no_preview_changes_authorized_this_round'
        phase('proxy_chain_complete')
    finally:
        if remote:
            report['remoteProxySource']=remote
            if not report.get('realProxyChainPassed'):
                try:report['proxyCleanup']=cleanup_proxy(client,remote)
                except Exception:report['proxyCleanup']=False


def cleanup_proxy(client,remote):
    import openlabs_experiment_controller as c
    if not remote.startswith('/tmp/l1-proxy-') or c._snapshot(client)['state']!='started':return False
    cleanup='''from pathlib import Path
import os,signal
p=Path(%r); pidfile=p.with_suffix('.pid')
if pidfile.exists():
 pid=int(pidfile.read_text()); cmd=Path('/proc')/str(pid)/'cmdline'
 if cmd.exists() and str(p).encode() in cmd.read_bytes().split(b'\\0'):os.killpg(pid,signal.SIGTERM)
for f in [p,p.with_suffix('.json'),p.with_suffix('.log'),pidfile]:f.unlink(missing_ok=True)
print('experiment_proxy_removed')
'''%remote
    return execute(client,cleanup).strip()=='experiment_proxy_removed'

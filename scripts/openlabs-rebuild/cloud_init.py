#!/usr/bin/env python3
"""Linux cloud initializer. Default is a read-only plan; no OpenLabs API calls."""
import argparse
import base64
import fcntl
import hashlib
import http.cookiejar
import json
import os
import platform
import re
import secrets
import shutil
import signal
import socket
import ssl
import subprocess
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

VERSION = '4.146.0'
ASSETS = {
 'amd64': {'sha256':'cf7e82ca5fe1df664d43a43d900c3c9710f8f3403a5e8d0e18f6a12d10d7401b','size':266502310},
 'arm64': {'sha256':'3df88f7f1feecce3583ab0109c5f6bf14f90ae3a44939b4257ccd9850ef37a6e','size':266539939},
}
ENTRY_HASHES=json.loads(Path(__file__).with_name('entry-hashes.json').read_text())
EVENTS = {'begin','package_verified','installation_reused','installation_ready',
          'authentication_ready','service_started','service_reused','health_verified','failed'}

START_FAILURE_CODES = {
    'unowned_port_in_use', 'process_identity_unverified', 'service_process_exited',
    'service_health_deadline', 'login_health_failed', 'anonymous_editor_not_rejected',
    'wrong_password_not_rejected', 'password_login_failed', 'authenticated_redirect_missing',
    'authenticated_redirect_rejected', 'authenticated_editor_health_failed',
    'service_process_changed', 'service_port_not_listening', 'service_http_not_ready',
}
DIAGNOSTIC_PATTERNS = (
    (re.compile(r'\bEADDRINUSE\b|address already in use', re.I), 'address_in_use'),
    (re.compile(r'\bEACCES\b|permission denied', re.I), 'permission_denied'),
    (re.compile(r'\bENOENT\b|no such file or directory', re.I), 'missing_file'),
    (re.compile(r'\bEADDRNOTAVAIL\b|cannot assign requested address', re.I), 'address_unavailable'),
    (re.compile(r'invalid (?:yaml|json|config)|configuration error', re.I), 'invalid_configuration'),
    (re.compile(r'out of memory|heap out of memory', re.I), 'memory_exhausted'),
)

class InitError(Exception):
    def __init__(self, code, *, exit_code=None, diagnostic_code=None):
        self.code = code if code in START_FAILURE_CODES else 'initialization_failed'
        self.exit_code = exit_code if isinstance(exit_code, int) and -255 <= exit_code <= 255 else None
        self.diagnostic_code = diagnostic_code if diagnostic_code in {
            'address_in_use','permission_denied','missing_file','address_unavailable',
            'invalid_configuration','memory_exhausted','no_classified_output'
        } else None
        super().__init__(self.code)


def classify_output(stream):
    try:
        stream.flush();stream.seek(0,os.SEEK_END);size=stream.tell()
        stream.seek(max(0,size-65536));text=stream.read(65536).decode('utf-8','replace')
    except (OSError,ValueError):
        return 'no_classified_output'
    for pattern,code in DIAGNOSTIC_PATTERNS:
        if pattern.search(text):return code
    return 'no_classified_output'


def safe_failure(error):
    if isinstance(error,InitError):
        return error.code,error.exit_code,error.diagnostic_code
    return 'initialization_failed',None,None

def require(value, code):
    if not value: raise InitError(code)

def digest(path):
    h=hashlib.sha256()
    with path.open('rb') as f:
        for b in iter(lambda:f.read(1048576),b''): h.update(b)
    return h.hexdigest()

def atomic(path, value):
    require(not path.is_symlink(),'symlink_refused')
    fd,name=tempfile.mkstemp(dir=path.parent,prefix='.init-')
    try:
        with os.fdopen(fd,'w') as f:
            json.dump(value,f);f.write('\n');f.flush();os.fsync(f.fileno())
        os.replace(name,path)
    finally:
        if os.path.exists(name): os.unlink(name)

def tree_hashes(root):
    result={}
    for p in sorted(root.rglob('*')):
        name=str(p.relative_to(root))
        if p.is_symlink():
            require(p.resolve().is_relative_to(root.resolve()),'unsafe_installed_link')
            result[name]={'link':os.readlink(p)}
        elif p.is_file():result[name]={'sha256':digest(p),'mode':p.stat().st_mode & 0o777}
    return result

class OfficialRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,req,fp,code,msg,headers,newurl):
        u=urllib.parse.urlsplit(newurl)
        require(u.scheme=='https' and u.hostname in {'github.com','release-assets.githubusercontent.com','objects.githubusercontent.com'} and not u.username and not u.password,'download_redirect_rejected')
        return super().redirect_request(req,fp,code,msg,headers,newurl)

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):return None

def fetch_archive(url,path,asset,deadline):
    opener=urllib.request.build_opener(OfficialRedirect(),urllib.request.HTTPSHandler(context=ssl.create_default_context()))
    h=hashlib.sha256();total=0
    with opener.open(url,timeout=15) as response,path.open('xb') as out:
        while True:
            require(time.monotonic()<deadline,'installation_deadline')
            chunk=response.read(1048576)
            if not chunk:break
            total+=len(chunk);require(total<=asset['size'],'archive_size_mismatch')
            h.update(chunk);out.write(chunk)
    require(total==asset['size'] and h.hexdigest()==asset['sha256'],'archive_integrity_failed')

def extract_verified(archive,directory,name,asset):
    require(archive.stat().st_size==asset['size'] and digest(archive)==asset['sha256'],'archive_integrity_failed')
    with tarfile.open(archive,'r:gz') as package:
        for m in package.getmembers():
            require((m.name==name or m.name.startswith(name+'/')) and '..' not in Path(m.name).parts and not m.isdev() and not m.isfifo(),'archive_path_rejected')
        package.extractall(directory,filter='data')
    return directory/name

def install(home,state,arch,log):
    name='code-server-'+VERSION+'-linux-'+arch
    lib=home/'.local/lib';lib.mkdir(parents=True,exist_ok=True)
    target=lib/name;receipt=state/'installation.json'
    require(not receipt.is_symlink(),'symlink_refused')
    if target.exists() or target.is_symlink():
        require(not target.is_symlink() and not receipt.is_symlink() and receipt.is_file(),'unmanaged_installation_refused')
        saved=json.loads(receipt.read_text())
        require(saved.get('version')==VERSION and saved.get('arch')==arch and saved.get('asset')==ASSETS[arch],'installation_receipt_mismatch')
        require(saved.get('tree')==tree_hashes(target),'installed_files_changed')
        log('installation_reused');return target
    require(not receipt.exists(),'partial_installation_requires_review')
    with tempfile.TemporaryDirectory(dir=lib,prefix='.code-server-stage-') as temp:
        staging=Path(temp);archive=staging/'release.tgz';asset=ASSETS[arch]
        url='https://github.com/coder/code-server/releases/download/v'+VERSION+'/'+name+'.tar.gz'
        fetch_archive(url,archive,asset,time.monotonic()+180)
        base=extract_verified(archive,staging,name,asset)
        entries=ENTRY_HASHES[arch]
        for entry,expected in entries.items():
            p=base/entry
            require(p.is_file() and not p.is_symlink() and digest(p)==expected,'entry_integrity_failed')
        tree=tree_hashes(base);log('package_verified')
        os.replace(base,target)
        atomic(receipt,{'version':VERSION,'arch':arch,'asset':asset,'tree':tree})
    log('installation_ready');return target

def seal_password(node,public_key,password):
    key=public_key.read_text()
    require(len(key)<16384 and key.startswith('-----BEGIN PUBLIC KEY-----') and 'PRIVATE KEY' not in key,'public_key_required')
    js='''const fs=require("node:fs"),c=require("node:crypto");const k=c.createPublicKey(fs.readFileSync(process.argv[1]));if(k.asymmetricKeyType!=="rsa"||k.asymmetricKeyDetails.modulusLength<2048)process.exit(2);const b=fs.readFileSync(0);process.stdout.write(c.publicEncrypt({key:k,oaepHash:"sha256",padding:c.constants.RSA_PKCS1_OAEP_PADDING},b).toString("base64"));'''
    r=subprocess.run([str(node),'-e',js,str(public_key)],input=password.encode(),stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=10)
    require(r.returncode==0 and len(r.stdout)>=300,'credential_encryption_failed')
    return base64.b64encode(base64.b64decode(r.stdout,validate=True)).decode()

def configure(home,state,base,public_key):
    config=home/'.config/code-server/config.yaml';manifest=state/'authentication.json'
    require(not config.is_symlink() and not manifest.is_symlink(),'symlink_refused')
    if config.exists():
        require(manifest.exists(),'unmanaged_config_refused')
        saved=json.loads(manifest.read_text())
        require(saved.get('configSHA256')==digest(config),'authentication_config_changed')
        lines=config.read_text().splitlines()
        require('auth: password' in lines and 'bind-addr: 0.0.0.0:8080' in lines,'password_auth_required')
        password=json.loads(next(x[len('password: '):] for x in lines if x.startswith('password: ')))
        require(isinstance(password,str) and len(password)>=32,'weak_password_refused')
        config.chmod(0o600)
    else:
        require(not manifest.exists(),'partial_authentication_requires_review')
        password=secrets.token_urlsafe(32)
        # Encrypt successfully before creating a config. Only the user's private key decrypts it.
        ciphertext=seal_password(base/'lib/node',public_key,password)
        config.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
        text='bind-addr: 0.0.0.0:8080\nauth: password\npassword: '+json.dumps(password)+'\ncert: false\ndisable-telemetry: true\ndisable-update-check: true\n'
        fd=os.open(config,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
        with os.fdopen(fd,'w') as f:f.write(text)
        atomic(manifest,{'configSHA256':digest(config)})
        atomic(state/'credential-envelope.json',{'algorithm':'RSA-OAEP-SHA256','ciphertext':ciphertext})
    # Re-encrypt on demand without rotating the established password.
    if public_key is not None:
        atomic(state/'credential-envelope.json',{'algorithm':'RSA-OAEP-SHA256','ciphertext':seal_password(base/'lib/node',public_key,password)})
    return config,password

def occupied():
    with socket.socket() as s:
        s.settimeout(1);return s.connect_ex(('127.0.0.1',8080))==0

def local_request(opener,path,data=None,headers=None):
    req=urllib.request.Request('http://127.0.0.1:8080'+path,data=data,headers=headers or {})
    try:r=opener.open(req,timeout=2)
    except urllib.error.HTTPError as e:r=e
    with r:return r.code,r.headers,r.read(1048576)

def health(password):
    jar=http.cookiejar.CookieJar()
    opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),urllib.request.HTTPCookieProcessor(jar),NoRedirect())
    code,_,body=local_request(opener,'/login')
    require(code==200 and b'name="password"' in body and b'code-server' in body.lower(),'login_health_failed')
    code,headers,_=local_request(opener,'/')
    require(code in (302,303) and '/login' in headers.get('Location',''),'anonymous_editor_not_rejected')
    local_request(opener,'/login',urllib.parse.urlencode({'password':secrets.token_urlsafe(32)}).encode(),{'Content-Type':'application/x-www-form-urlencoded'})
    code,_,_=local_request(opener,'/')
    require(code in (302,303),'wrong_password_not_rejected')
    code,_,_=local_request(opener,'/login',urllib.parse.urlencode({'password':password}).encode(),{'Content-Type':'application/x-www-form-urlencoded'})
    require(code in (302,303) and len(jar)>0,'password_login_failed')
    code,headers,body=local_request(opener,'/')
    # Authenticated code-server may redirect '/' to its selected workspace.
    # Follow only bounded same-origin redirects; never accept a return to login.
    for _ in range(3):
        if code not in (302,303):break
        location=headers.get('Location','')
        require(bool(location),'authenticated_redirect_missing')
        target=urllib.parse.urlsplit(urllib.parse.urljoin('http://127.0.0.1:8080/',location))
        require(target.scheme=='http' and target.netloc=='127.0.0.1:8080' and not target.username and not target.password and target.path.rstrip('/')!='/login','authenticated_redirect_rejected')
        code,headers,body=local_request(opener,target.path+('?' +target.query if target.query else ''))
    require(code==200 and b'name="password"' not in body,'authenticated_editor_health_failed')
    return {'loginHttpStatus':200,'authenticatedEditorHttpStatus':code,
            'loginFormVerified':True,'passwordAuthenticationVerified':True,
            'authenticatedEditorVerified':True}

def process_matches(pid,base,config):
    require(type(pid)==int and pid>1,'process_identity_unverified')
    proc=Path('/proc')/str(pid)
    command=proc/'cmdline'
    require(command.is_file(),'process_identity_unverified')
    args=command.read_bytes().split(b'\0')
    require(str(config).encode() in args and any(str(base).encode() in x for x in args),'process_identity_unverified')
    try:
        executable=(proc/'exe').resolve()
    except OSError:
        raise InitError('process_identity_unverified')
    require(executable.is_relative_to(base.resolve()),'process_identity_unverified')
    return True

def ready_result(pid,health_result,attempt_id,**extra):
    require(occupied(),'service_port_not_listening')
    require(health_result.get('authenticatedEditorHttpStatus')==200 and health_result.get('authenticatedEditorVerified') is True,'service_http_not_ready')
    return {'ready':True,'phase':'ready','attemptId':attempt_id,'pid':pid,
            'processVerified':True,'portListening':True,'health':health_result,**extra}

def start(base,config,home,state,password,log,attempt_id):
    pidfile=state/'service.json'
    if occupied():
        require(pidfile.is_file(),'unowned_port_in_use')
        pid=json.loads(pidfile.read_text()).get('pid')
        process_matches(pid,base,config)
        health_result=health(password)
        result=ready_result(pid,health_result,attempt_id,serviceReused=True)
        log('service_reused',pid=pid)
        return result
    env={k:os.environ[k] for k in ('PATH','USER','LOGNAME','LANG','SHELL','TMPDIR') if k in os.environ}
    env['HOME']=str(home)
    with tempfile.TemporaryFile(mode='w+b') as captured:
        child=subprocess.Popen([str(base/'bin/code-server'),'--config',str(config),'--auth','password',str(home)],env=env,stdin=subprocess.DEVNULL,stdout=captured,stderr=subprocess.STDOUT,start_new_session=True)
        last_health_error=None
        try:
            deadline=time.monotonic()+30
            while time.monotonic()<deadline:
                return_code=child.poll()
                if return_code is not None:
                    raise InitError('service_process_exited',exit_code=return_code,diagnostic_code=classify_output(captured))
                if occupied():
                    try:
                        health_result=health(password)
                        process_matches(child.pid,base,config)
                        require(child.poll() is None,'service_process_changed')
                        result=ready_result(child.pid,health_result,attempt_id,serviceReused=False)
                        atomic(pidfile,{'pid':child.pid,'attemptId':attempt_id})
                        log('service_started',pid=child.pid)
                        return result
                    except InitError as error:
                        last_health_error=error
                time.sleep(1)
            return_code=child.poll()
            diagnostic=classify_output(captured)
            if return_code is not None:
                raise InitError('service_process_exited',exit_code=return_code,diagnostic_code=diagnostic)
            code=last_health_error.code if last_health_error else 'service_health_deadline'
            raise InitError(code,exit_code=return_code,diagnostic_code=diagnostic)
        except BaseException as error:
            return_code=child.poll()
            if return_code is None:
                try:os.killpg(child.pid,signal.SIGTERM)
                except ProcessLookupError:pass
                try:child.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid,signal.SIGKILL);child.wait(timeout=3)
            if isinstance(error,InitError) and error.exit_code is None and isinstance(return_code,int):
                error.exit_code=return_code
            if isinstance(error,InitError) and error.diagnostic_code is None:
                error.diagnostic_code=classify_output(captured)
            raise

def _attempt_id(value=None):
    value=value or secrets.token_hex(12)
    require(isinstance(value,str) and re.fullmatch(r'[a-f0-9]{24}',value) is not None,'attempt_id_invalid')
    return value

def _log_writer(state,attempt_id):
    def log(event,**fields):
        require(event in EVENTS,'invalid_log_event')
        record={'atUnix':int(time.time()),'attemptId':attempt_id,'event':event}
        if isinstance(fields.get('pid'),int) and fields['pid']>1:record['pid']=fields['pid']
        failure=fields.get('failureCode')
        if failure in START_FAILURE_CODES:record['failureCode']=failure
        diagnostic=fields.get('diagnosticCode')
        if diagnostic in {'address_in_use','permission_denied','missing_file','address_unavailable','invalid_configuration','memory_exhausted','no_classified_output'}:record['diagnosticCode']=diagnostic
        exit_code=fields.get('exitCode')
        if isinstance(exit_code,int) and -255<=exit_code<=255:record['exitCode']=exit_code
        with (state/'events.jsonl').open('a') as f:f.write(json.dumps(record,separators=(',',':'))+'\n')
    return log

def _failure_receipt(attempt_id,error):
    code,exit_code,diagnostic=safe_failure(error)
    receipt={'ready':False,'phase':'failed','attemptId':attempt_id,'failureCode':code}
    if exit_code is not None:receipt['processExitCode']=exit_code
    if diagnostic is not None:receipt['diagnosticCode']=diagnostic
    return receipt,code,exit_code,diagnostic

def _record_failure(state,attempt_id,error,log):
    receipt,code,exit_code,diagnostic=_failure_receipt(attempt_id,error)
    try:log('failed',failureCode=code,exitCode=exit_code,diagnosticCode=diagnostic)
    except Exception:pass
    try:atomic(state/'ready.json',receipt)
    except Exception:pass
    return receipt

def _health_receipt(version,arch,attempt_id,service,*,installation_reused=False,password_unchanged=False):
    return {'ready':True,'phase':'ready','attemptId':attempt_id,'version':version,'arch':arch,
            'archiveSHA256':ASSETS[arch]['sha256'],'process':{'pid':service['pid'],'verified':True,'exitCode':None},
            'port':{'listening':True,'number':8080},'health':service['health'],
            'passwordAuthenticationVerified':True,'healthVerified':True,
            'installationReused':installation_reused,'passwordConfigUnchanged':password_unchanged,
            'cloudLifecycleOperations':0}

def apply(public_key,attempt_id=None):
    attempt_id=_attempt_id(attempt_id)
    require(platform.system()=='Linux','linux_cloud_only')
    arch={'x86_64':'amd64','aarch64':'arm64'}.get(platform.machine())
    libc,version=platform.libc_ver()
    require(arch in ASSETS and libc=='glibc' and tuple(map(int,version.split('.')[:2]))>=(2,28),'unsupported_platform')
    require(public_key is not None,'public_key_required')
    home=Path.home();state=home/'.local/state/ai-builder-init'
    # Refuse symlinked ancestors before writes or downloads.
    for p in [home/'.local',home/'.local/lib',home/'.local/state',state,home/'.config',home/'.config/code-server']:
        require(not p.is_symlink(),'symlink_refused')
    state.mkdir(parents=True,exist_ok=True,mode=0o700)
    log=_log_writer(state,attempt_id)
    for name in ('init.lock','events.jsonl','ready.json'):
        require(not (state/name).is_symlink(),'symlink_refused')
    with (state/'init.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        atomic(state/'ready.json',{'ready':False,'phase':'starting','attemptId':attempt_id})
        try:
            log('begin')
            base=install(home,state,arch,log)
            config,password=configure(home,state,base,public_key)
            log('authentication_ready')
            env={'HOME':str(home),'PATH':os.environ.get('PATH','/usr/bin:/bin')}
            r=subprocess.run([str(base/'bin/code-server'),'--version','--config',str(config)],env=env,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=15)
            require(r.returncode==0 and r.stdout.decode().split()[0]==VERSION,'installed_version_mismatch')
            service=start(base,config,home,state,password,log,attempt_id);password=''
            receipt=_health_receipt(VERSION,arch,attempt_id,service)
            log('health_verified',pid=service['pid'])
            atomic(state/'ready.json',receipt)
            return receipt
        except BaseException as error:
            _record_failure(state,attempt_id,error,log)
            raise

def start_existing(attempt_id=None):
    """Start only the already verified installation/config; never install or rotate auth."""
    attempt_id=_attempt_id(attempt_id)
    require(platform.system()=='Linux','linux_cloud_only')
    arch={'x86_64':'amd64','aarch64':'arm64'}.get(platform.machine())
    require(arch in ASSETS,'unsupported_architecture')
    home=Path.home();state=home/'.local/state/ai-builder-init';base=home/'.local/lib'/('code-server-'+VERSION+'-linux-'+arch)
    for path in [home/'.local',home/'.local/lib',home/'.local/state',state,home/'.config',home/'.config/code-server']:
        require(not path.is_symlink(),'symlink_refused')
    require(state.is_dir(),'existing_initialization_state_missing')
    with (state/'init.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        log=_log_writer(state,attempt_id)
        atomic(state/'ready.json',{'ready':False,'phase':'starting','attemptId':attempt_id})
        try:
            log('begin')
            installation=state/'installation.json';config=home/'.config/code-server/config.yaml';manifest=state/'authentication.json'
            require(not installation.is_symlink() and installation.is_file(),'installation_receipt_missing')
            saved=json.loads(installation.read_text())
            require(saved.get('version')==VERSION and saved.get('arch')==arch and saved.get('asset')==ASSETS[arch],'installation_receipt_mismatch')
            require(base.is_dir() and saved.get('tree')==tree_hashes(base),'installed_files_changed')
            require(not config.is_symlink() and not manifest.is_symlink() and config.is_file() and manifest.is_file(),'authentication_receipt_missing')
            require(config.stat().st_mode & 0o077 == 0,'authentication_config_permissions_invalid')
            require(json.loads(manifest.read_text()).get('configSHA256')==digest(config),'authentication_config_changed')
            lines=config.read_text().splitlines()
            require('auth: password' in lines and 'bind-addr: 0.0.0.0:8080' in lines,'password_auth_required')
            password=json.loads(next(line[len('password: '):] for line in lines if line.startswith('password: ')))
            require(isinstance(password,str) and len(password)>=32,'weak_password_refused')
            service=start(base,config,home,state,password,log,attempt_id)
            receipt=_health_receipt(VERSION,arch,attempt_id,service,installation_reused=True,password_unchanged=True)
            log('health_verified',pid=service['pid'])
            atomic(state/'ready.json',receipt)
            return receipt
        except BaseException as error:
            _record_failure(state,attempt_id,error,log)
            raise

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply',action='store_true')
    parser.add_argument('--start-existing',action='store_true')
    parser.add_argument('--public-key',type=Path)
    parser.add_argument('--attempt-id')
    args=parser.parse_args()
    if args.apply and args.start_existing:parser.error('--apply and --start-existing are mutually exclusive')
    if args.start_existing and args.public_key:parser.error('--start-existing does not accept a public key')
    if not args.apply:
        if not args.start_existing:
            print(json.dumps({'mode':'plan_only','version':VERSION,'assets':ASSETS,'cloudLifecycleOperations':0}));return 0
    os.umask(0o077)
    try:
        receipt=start_existing(args.attempt_id) if args.start_existing else apply(args.public_key,args.attempt_id)
        print(json.dumps(receipt,separators=(',',':')));return 0
    except Exception as error:
        code,exit_code,diagnostic=safe_failure(error)
        result={'ready':False,'phase':'failed','failureCode':code}
        if exit_code is not None:result['processExitCode']=exit_code
        if diagnostic is not None:result['diagnosticCode']=diagnostic
        print(json.dumps(result,separators=(',',':')));return 1

if __name__=='__main__':raise SystemExit(main())

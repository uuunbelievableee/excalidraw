"""Fixed SDK-exec operations for the existing private internal proxy, never sandbox lifecycle."""
import argparse,fcntl,hashlib,json,os,secrets,signal,socket,subprocess,sys,time
from pathlib import Path
from urllib.parse import urlsplit
import cloud_init as editor

ROOT=Path.home()/'.local/state/ai-builder-internal-proxy'
SOURCE=Path(__file__).with_name('internal-proxy-service.mjs')

def private_read(path):
    if path.is_symlink() or path.stat().st_mode&0o777!=0o600:raise ValueError('private_state_invalid')
    return json.loads(path.read_text())

def atomic(path,value):
    temp=path.with_name(path.name+'.'+secrets.token_hex(8))
    fd=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(fd,'w') as f:json.dump(value,f,separators=(',',':'))
    os.replace(temp,path)

def now_ms():return int(time.time()*1000)
def valid_preview(preview):
    u=urlsplit(preview['url'])
    if u.scheme!='https' or not u.hostname or u.username or u.password or u.port not in (None,443) or u.path not in ('','/') or preview['port']!=8092:raise ValueError('preview_invalid')
    expiry=preview['expiresAtMs']
    if type(expiry)!=int or expiry<=now_ms():raise ValueError('preview_expired')
    return 'https://'+u.netloc

def owned(meta):
    pid=meta.get('pid')
    if type(pid)!=int or pid<=1:return False
    try:args=(Path('/proc')/str(pid)/'cmdline').read_bytes().split(b'\0')
    except OSError:return False
    return str(SOURCE).encode() in args

def listening():
    with socket.socket() as s:s.settimeout(.4);return s.connect_ex(('127.0.0.1',8092))==0

def run(request):
    run_id=request['runId'];cutoff=request['stopAtMs'];parent=request['parentOrigin']
    if not isinstance(run_id,str) or len(run_id)!=32 or any(c not in '0123456789abcdef' for c in run_id):raise ValueError('run_invalid')
    if type(cutoff)!=int or not 0<cutoff-now_ms()<=1800000:raise ValueError('run_expired')
    u=urlsplit(parent)
    if u.scheme!='https' or parent!='https://'+u.netloc or u.username or u.password or u.port not in (None,443):raise ValueError('parent_invalid')
    if any(p.is_symlink() for p in [ROOT,ROOT.parent,ROOT.parent.parent]):raise ValueError('private_state_invalid')
    ROOT.mkdir(mode=0o700,parents=True,exist_ok=True);ROOT.chmod(0o700)
    action=request['action']
    if action=='editor':
        receipt=editor.start_existing(request['claimId'][:24])
        if not receipt.get('ready') or not receipt.get('installationReused') or not receipt.get('passwordConfigUnchanged'):raise ValueError('editor_not_ready')
        return {'state':'editor_ready'}
    if action=='editor_check':
        from readonly_editor_health import check
        receipt=check(wait_seconds=15)
        if not receipt.get('ready'):return {'state':'unavailable','reason':receipt.get('failureCode','editor_not_ready')}
        return {'state':'editor_ready'}
    lock=ROOT/'lease.lock'
    if lock.is_symlink():raise ValueError('private_state_invalid')
    with lock.open('a') as f:
        os.chmod(lock,0o600);fcntl.flock(f,fcntl.LOCK_EX)
        meta=private_read(ROOT/'service.json') if (ROOT/'service.json').exists() else {}
        config=private_read(ROOT/'config.json') if (ROOT/'config.json').exists() else {}
        live=owned(meta) and listening()
        if action=='inspect':
            same=config.get('runId')==run_id and config.get('stopAtMs')==cutoff and config.get('parentOrigins')==[parent]
            preview=config.get('preview')
            if live and same and preview and preview.get('expiresAtMs',0)>now_ms()+90000:
                return {'state':'ready','preview':preview}
            if not request.get('allowStart') and not (live and same):return {'state':'unavailable','reason':'proxy_not_ready'}
            pending=private_read(ROOT/'pending.json') if (ROOT/'pending.json').exists() else {}
            if pending and now_ms()<pending.get('until',0):return {'state':'unavailable','reason':'lease_busy'}
            # Refresh never replays a possibly ambiguous signing request.
            if pending and not request.get('allowStart'):return {'state':'unavailable','reason':'lease_unconfirmed'}
            atomic(ROOT/'pending.json',{'claimId':request['claimId'],'runId':run_id,'until':now_ms()+60000,'allowStart':bool(request.get('allowStart'))})
            return {'state':'claim'}
        if action!='apply':raise ValueError('action_invalid')
        pending=private_read(ROOT/'pending.json')
        if pending.get('claimId')!=request['claimId'] or pending.get('runId')!=run_id or pending.get('until',0)<=now_ms():raise ValueError('lease_claim_invalid')
        preview=request['preview'];origin=valid_preview(preview)
        credentials=ROOT/'credentials.json'
        if credentials.exists():password=private_read(credentials)['password']
        else:
            password=secrets.token_hex(32);atomic(credentials,{'password':password})
        if not isinstance(password,str) or len(password)<32:raise ValueError('proxy_password_invalid')
        next_config={'origin':origin,'password':password,'parentOrigins':[parent],'runId':run_id,'stopAtMs':cutoff,'expiresAtMs':min(preview['expiresAtMs'],cutoff),'preview':preview}
        if live and config.get('runId')!=run_id:
            if not pending.get('allowStart'):raise ValueError('proxy_run_mismatch')
            os.killpg(meta['pid'],signal.SIGTERM)
            for _ in range(20):
                if not listening():break
                time.sleep(.1)
            live=False
        if not live and listening():raise ValueError('unowned_proxy_port')
        if not live and not pending.get('allowStart'):raise ValueError('refresh_cannot_start_proxy')
        atomic(ROOT/'config.json',next_config)
        if not live:
            node=Path.home()/'.local/lib'/('code-server-'+editor.VERSION+'-linux-'+{'x86_64':'amd64','aarch64':'arm64'}[editor.platform.machine()])/'lib/node'
            fd=os.open(ROOT/'service.log',os.O_WRONLY|os.O_APPEND|os.O_CREAT,0o600)
            try:p=subprocess.Popen([str(node),str(SOURCE),str(ROOT/'config.json')],env={'HOME':str(Path.home()),'PATH':os.environ.get('PATH','/usr/bin:/bin')},stdout=fd,stderr=fd,start_new_session=True)
            finally:os.close(fd)
            atomic(ROOT/'service.json',{'pid':p.pid,'runId':run_id})
        for _ in range(30):
            meta=private_read(ROOT/'service.json')
            if owned(meta) and listening():break
            time.sleep(.1)
        else:raise ValueError('proxy_start_unconfirmed')
        # Local, fixed authority probe. Never accept a page from an unowned process.
        req=editor.urllib.request.Request('http://127.0.0.1:8092/',headers={'Host':'localhost:8092'})
        opener=editor.urllib.request.build_opener(editor.urllib.request.ProxyHandler({}),editor.NoRedirect())
        try:response=opener.open(req,timeout=2)
        except editor.urllib.error.HTTPError as error:response=error
        with response:
            if response.code!=401:raise ValueError('proxy_health_failed')
        (ROOT/'pending.json').unlink()
        return {'state':'ready','preview':preview}

if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--request-file',required=True);args=parser.parse_args()
    path=Path(args.request_file)
    try:
        request=private_read(path);path.unlink();result=run(request)
    except Exception:
        result={'state':'unavailable','reason':'internal_proxy_operation_failed'}
    print(json.dumps(result,separators=(',',':')))

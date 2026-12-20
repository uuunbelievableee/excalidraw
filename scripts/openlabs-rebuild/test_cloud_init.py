"""No cloud calls, no real package download, and no service startup."""
import contextlib
import hashlib
import io
import json
import os
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch, Mock
import cloud_init as c

class InitTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.home=Path(self.temp.name);self.state=self.home/'state';self.state.mkdir()
        self.logs=[];self.log=self.logs.append
    def archive(self,name=None):
        name=name or 'code-server-'+c.VERSION+'-linux-amd64'
        archive=self.home/('fixture-'+str(len(list(self.home.iterdir())))+'.tgz')
        entries={}
        with tarfile.open(archive,'w:gz') as tf:
            for key,data in [('bin/code-server',b'fake launcher'),('lib/node',b'fake node'),('out/node/cli.js',b'fake cli')]:
                item=tarfile.TarInfo(name+'/'+key);item.size=len(data);item.mode=0o755
                tf.addfile(item,io.BytesIO(data));entries[key]=hashlib.sha256(data).hexdigest()
        asset={'size':archive.stat().st_size,'sha256':c.digest(archive)}
        return archive,asset,entries
    def test_default_plan_never_applies(self):
        with patch('sys.argv',['cloud_init.py']),patch.object(c,'apply',side_effect=AssertionError('apply called')),contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(c.main(),0)
        self.assertEqual(json.loads(out.getvalue())['mode'],'plan_only')
    def test_non_linux_refuses_before_writes(self):
        with patch.object(c.platform,'system',return_value='Darwin'):
            with self.assertRaises(c.InitError):c.apply(self.home/'public.pem')
        self.assertFalse((self.home/'.local').exists())
    def test_checksum_rejects_corrupt_package(self):
        a,asset,_=self.archive();a.write_bytes(a.read_bytes()+b'corrupt')
        with self.assertRaises(c.InitError):c.extract_verified(a,self.state,'code-server-'+c.VERSION+'-linux-amd64',asset)
    def test_archive_traversal_refused(self):
        a=self.home/'bad.tgz'
        with tarfile.open(a,'w:gz') as tf:
            m=tarfile.TarInfo('../outside');m.size=1;tf.addfile(m,io.BytesIO(b'x'))
        with self.assertRaises(c.InitError):c.extract_verified(a,self.state,'code-server-'+c.VERSION+'-linux-amd64',{'size':a.stat().st_size,'sha256':c.digest(a)})
        self.assertFalse((self.home/'outside').exists())
    def test_install_repeat_reuses_verified_files_without_network(self):
        archive,asset,entries=self.archive()
        def fetch(url,dest,*args):shutil.copyfile(archive,dest)
        with patch.dict(c.ASSETS,{'amd64':asset}),patch.dict(c.ENTRY_HASHES,{'amd64':entries}),patch.object(c,'fetch_archive',side_effect=fetch) as download:
            first=c.install(self.home,self.state,'amd64',self.log)
            before=c.tree_hashes(first)
            second=c.install(self.home,self.state,'amd64',self.log)
            self.assertEqual(first,second);self.assertEqual(download.call_count,1)
            self.assertEqual(before,c.tree_hashes(second))
            (first/'out/node/cli.js').write_text('modified')
            with self.assertRaises(c.InitError):c.install(self.home,self.state,'amd64',self.log)
            self.assertEqual(download.call_count,1)
    def test_unmanaged_installation_not_overwritten(self):
        p=self.home/'.local/lib'/('code-server-'+c.VERSION+'-linux-amd64');p.mkdir(parents=True)
        (p/'user.txt').write_text('keep')
        with patch.object(c,'fetch_archive',side_effect=AssertionError('network')):
            with self.assertRaises(c.InitError):c.install(self.home,self.state,'amd64',self.log)
        self.assertEqual((p/'user.txt').read_text(),'keep')
    def test_password_config_idempotent_private_and_not_logged(self):
        key=self.home/'public.pem';key.write_text('public fixture')
        with patch.object(c,'seal_password',return_value='ENCRYPTED_ONLY'):
            config,password=c.configure(self.home,self.state,self.home,key)
            original=config.read_bytes()
            self.assertEqual(config.stat().st_mode & 0o777,0o600)
            self.assertIn('auth: password',config.read_text());self.assertGreaterEqual(len(password),32)
            again,p2=c.configure(self.home,self.state,self.home,key)
            self.assertEqual(password,p2);self.assertEqual(original,again.read_bytes())
            self.assertNotIn(password,(self.state/'credential-envelope.json').read_text())
            config.write_text('auth: none\n')
            with self.assertRaises(c.InitError):c.configure(self.home,self.state,self.home,key)
    def test_unknown_auth_config_not_overwritten(self):
        p=self.home/'.config/code-server/config.yaml';p.parent.mkdir(parents=True);p.write_text('auth: password\npassword: existing\n')
        with self.assertRaises(c.InitError):c.configure(self.home,self.state,self.home,None)
        self.assertIn('existing',p.read_text())
    def test_unowned_port_not_killed(self):
        with patch.object(c,'occupied',return_value=True),patch.object(c.subprocess,'Popen',side_effect=AssertionError('spawn')),patch.object(c.os,'killpg',side_effect=AssertionError('kill')):
            with self.assertRaises(c.InitError):c.start(self.home,self.home/'config',self.home,self.state,'fake',lambda *a,**k:None,'a'*24)
    def test_health_rejects_anonymous_editor(self):
        with patch.object(c,'local_request',side_effect=[(200,{},b'<title>code-server</title><input name="password">'),(200,{},b'editor')]):
            with self.assertRaises(c.InitError):c.health('fake')
    def test_health_checks_wrong_and_correct_password(self):
        calls=[(200,{},b'code-server name="password"'),(302,{'Location':'./login'},b''),(200,{},b'wrong'),(302,{},b''),(302,{},b''),(200,{},b'workbench')]
        jar=Mock();jar.__len__=Mock(return_value=1)
        with patch.object(c.http.cookiejar,'CookieJar',return_value=jar),patch.object(c.urllib.request,'build_opener'),patch.object(c,'local_request',side_effect=calls) as request:
            c.health('fake');self.assertEqual(request.call_count,6)
    def test_authenticated_same_origin_workspace_redirect_is_followed(self):
        calls=[(200,{},b'code-server name="password"'),(302,{'Location':'./login'},b''),(200,{},b'wrong'),(302,{},b''),(302,{},b''),(302,{'Location':'./?folder=/home/daytona'},b''),(200,{},b'workbench')]
        jar=Mock();jar.__len__=Mock(return_value=1)
        with patch.object(c.http.cookiejar,'CookieJar',return_value=jar),patch.object(c.urllib.request,'build_opener'),patch.object(c,'local_request',side_effect=calls) as request:
            c.health('fake');self.assertEqual(request.call_count,7)
            self.assertEqual(request.call_args.args[1],'/?folder=/home/daytona')
    def test_authenticated_external_redirect_is_rejected(self):
        calls=[(200,{},b'code-server name="password"'),(302,{'Location':'./login'},b''),(200,{},b'wrong'),(302,{},b''),(302,{},b''),(302,{'Location':'https://evil.invalid/'},b'')]
        jar=Mock();jar.__len__=Mock(return_value=1)
        with patch.object(c.http.cookiejar,'CookieJar',return_value=jar),patch.object(c.urllib.request,'build_opener'),patch.object(c,'local_request',side_effect=calls) as request:
            with self.assertRaises(c.InitError):c.health('fake')
            self.assertEqual(request.call_count,6)

    def test_service_environment_does_not_inherit_token(self):
        child=Mock();child.pid=999999;child.poll.return_value=None
        health={'loginHttpStatus':200,'authenticatedEditorHttpStatus':200,'loginFormVerified':True,'passwordAuthenticationVerified':True,'authenticatedEditorVerified':True}
        with patch.dict(os.environ,{'OPENLABS_TOKEN':'plk_FAKE','PASSWORD':'not-inherited'}),patch.object(c,'occupied',side_effect=[False,True,True]),patch.object(c,'health',return_value=health),patch.object(c,'process_matches',return_value=True),patch.object(c.subprocess,'Popen',return_value=child) as spawn:
            result=c.start(self.home,self.home/'config',self.home,self.state,'fake',lambda *a,**k:None,'a'*24)
        env=spawn.call_args.kwargs['env'];self.assertNotIn('OPENLABS_TOKEN',env);self.assertNotIn('PASSWORD',env)
        self.assertTrue(result['processVerified']);self.assertTrue(result['portListening']);self.assertEqual(result['health']['authenticatedEditorHttpStatus'],200)
        self.assertIs(spawn.call_args.kwargs['stderr'],subprocess.STDOUT);self.assertNotEqual(spawn.call_args.kwargs['stdout'],subprocess.DEVNULL)
    def test_download_redirect_rejects_untrusted_host(self):
        with self.assertRaises(c.InitError):c.OfficialRedirect().redirect_request(None,None,302,'',{},'https://evil.invalid/package')
    def test_symlink_escape_refused(self):
        p=self.home/'tree';p.mkdir();(p/'escape').symlink_to('/etc/passwd')
        with self.assertRaises(c.InitError):c.tree_hashes(p)

    def test_real_rsa_envelope_roundtrip_without_plaintext_output(self):
        node=shutil.which('node')
        if not node:self.skipTest('local Node unavailable')
        public=self.home/'public.pem';private=self.home/'private.pem'
        js='const c=require("node:crypto"),f=require("node:fs");const k=c.generateKeyPairSync("rsa",{modulusLength:2048});f.writeFileSync(process.argv[1],k.publicKey.export({type:"spki",format:"pem"}));f.writeFileSync(process.argv[2],k.privateKey.export({type:"pkcs8",format:"pem"}),{mode:384});'
        subprocess.run([node,'-e',js,str(public),str(private)],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        password='OFFLINE_ONLY_RANDOM_TEST_CREDENTIAL_0123456789'
        ciphertext=c.seal_password(Path(node),public,password)
        self.assertNotIn(password,ciphertext)
        js='const c=require("node:crypto"),f=require("node:fs");const x=JSON.parse(f.readFileSync(0,"utf8"));const p=c.privateDecrypt({key:f.readFileSync(process.argv[1]),oaepHash:"sha256",padding:c.constants.RSA_PKCS1_OAEP_PADDING},Buffer.from(x.ciphertext,"base64")).toString();process.exit(p===x.expected?0:1);'
        subprocess.run([node,'-e',js,str(private)],input=json.dumps({'ciphertext':ciphertext,'expected':password}).encode(),check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    def test_failed_health_only_terminates_new_owned_child(self):
        child=Mock();child.pid=999999;child.poll.return_value=None
        with patch.object(c.time,'monotonic',side_effect=[0,31]),patch.object(c.time,'sleep'),patch.object(c,'occupied',side_effect=[False,True]),patch.object(c,'health',side_effect=c.InitError('failed')),patch.object(c.subprocess,'Popen',return_value=child),patch.object(c.os,'killpg') as kill:
            with self.assertRaises(c.InitError) as raised:c.start(self.home,self.home/'config',self.home,self.state,'fake',lambda *a,**k:None,'a'*24)
            kill.assert_called_once_with(child.pid,c.signal.SIGTERM)
            self.assertIsNone(raised.exception.exit_code)

    def test_process_exit_code_and_allowlisted_diagnostic_are_preserved(self):
        child=Mock();child.pid=999998;child.poll.return_value=17
        def spawn(*args,**kwargs):
            kwargs['stdout'].write(b'Error: EACCES permission denied for synthetic fixture')
            return child
        with patch.object(c,'occupied',return_value=False),patch.object(c.subprocess,'Popen',side_effect=spawn):
            with self.assertRaises(c.InitError) as raised:c.start(self.home,self.home/'config',self.home,self.state,'fake',lambda *a,**k:None,'b'*24)
        self.assertEqual(raised.exception.code,'service_process_exited')
        self.assertEqual(raised.exception.exit_code,17);self.assertEqual(raised.exception.diagnostic_code,'permission_denied')

    def test_existing_start_reuses_install_and_password_without_modifying_config(self):
        base=self.home/'.local/lib'/('code-server-'+c.VERSION+'-linux-amd64');base.mkdir(parents=True)
        (base/'bin').mkdir();(base/'bin/code-server').write_text('fixture')
        state=self.home/'.local/state/ai-builder-init';state.mkdir(parents=True)
        (self.home/'.config/code-server').mkdir(parents=True)
        config=self.home/'.config/code-server/config.yaml';config.write_text('bind-addr: 0.0.0.0:8080\nauth: password\npassword: "unchanged-password-fixture-0123456789"\n');config.chmod(0o600)
        manifest=state/'authentication.json';manifest.write_text(json.dumps({'configSHA256':c.digest(config)}))
        installation=state/'installation.json';installation.write_text(json.dumps({'version':c.VERSION,'arch':'amd64','asset':c.ASSETS['amd64'],'tree':c.tree_hashes(base)}))
        before=config.read_bytes();service={'pid':321,'health':{'authenticatedEditorHttpStatus':200,'authenticatedEditorVerified':True}}
        with patch.object(c.platform,'system',return_value='Linux'),patch.object(c.platform,'machine',return_value='x86_64'),patch.object(c.Path,'home',return_value=self.home),patch.object(c,'start',return_value=service) as start:
            receipt=c.start_existing('c'*24)
        self.assertTrue(receipt['ready']);self.assertTrue(receipt['installationReused']);self.assertTrue(receipt['passwordConfigUnchanged'])
        self.assertEqual(receipt['attemptId'],'c'*24);self.assertEqual(config.read_bytes(),before);start.assert_called_once()

    def test_existing_start_reuses_install_and_password_without_modifying_config(self):
        base=self.home/'.local/lib'/('code-server-'+c.VERSION+'-linux-amd64');base.mkdir(parents=True)
        (base/'bin').mkdir();(base/'bin/code-server').write_text('fixture')
        state=self.home/'.local/state/ai-builder-init';state.mkdir(parents=True)
        (self.home/'.config/code-server').mkdir(parents=True)
        config=self.home/'.config/code-server/config.yaml';config.write_text('bind-addr: 0.0.0.0:8080\nauth: password\npassword: "unchanged-password-fixture-0123456789"\n');config.chmod(0o600)
        manifest=state/'authentication.json';manifest.write_text(json.dumps({'configSHA256':c.digest(config)}))
        installation=state/'installation.json';installation.write_text(json.dumps({'version':c.VERSION,'arch':'amd64','asset':c.ASSETS['amd64'],'tree':c.tree_hashes(base)}))
        before=config.read_bytes();service={'pid':321,'health':{'authenticatedEditorHttpStatus':200,'authenticatedEditorVerified':True}}
        with patch.object(c.platform,'system',return_value='Linux'),patch.object(c.platform,'machine',return_value='x86_64'),patch.object(c.Path,'home',return_value=self.home),patch.object(c,'start',return_value=service) as start:
            receipt=c.start_existing('c'*24)
        self.assertTrue(receipt['ready']);self.assertTrue(receipt['installationReused']);self.assertTrue(receipt['passwordConfigUnchanged'])
        self.assertEqual(receipt['attemptId'],'c'*24);self.assertEqual(config.read_bytes(),before);start.assert_called_once()

    def test_apply_failure_resets_readiness_and_redacts_error(self):
        config=self.home/'config.yaml';config.write_text('fixture')
        secret='SYNTHETIC_SECRET_DO_NOT_LOG'
        with patch.object(c.platform,'system',return_value='Linux'),patch.object(c.platform,'machine',return_value='x86_64'),patch.object(c.platform,'libc_ver',return_value=('glibc','2.36')),patch.object(c.Path,'home',return_value=self.home),patch.object(c,'install',return_value=self.home),patch.object(c,'configure',return_value=(config,secret)),patch.object(c.subprocess,'run',return_value=Mock(returncode=0,stdout=b'4.146.0 fixture')),patch.object(c,'start',side_effect=c.InitError(secret)),patch('sys.argv',['cloud_init.py','--apply','--public-key',str(self.home/'public.pem')]),contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(c.main(),1)
        state=self.home/'.local/state/ai-builder-init'
        receipt=json.loads((state/'ready.json').read_text())
        self.assertFalse(receipt['ready']);self.assertEqual(receipt['phase'],'failed');self.assertEqual(receipt['failureCode'],'initialization_failed')
        self.assertRegex(receipt['attemptId'],r'^[a-f0-9]{24}$')
        self.assertNotIn(secret,output.getvalue()+(state/'events.jsonl').read_text())
        events=[json.loads(x) for x in (state/'events.jsonl').read_text().splitlines()]
        self.assertEqual([event['event'] for event in events],['begin','authentication_ready','failed'])
        self.assertTrue(all(event['attemptId']==receipt['attemptId'] for event in events))


if __name__=="__main__":unittest.main()

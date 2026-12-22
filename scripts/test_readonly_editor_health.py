import hashlib,json,sys,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).parent))
import readonly_editor_health as h

class ReadonlyHealthTests(unittest.TestCase):
    def setUp(self):
        architecture=patch.object(h.platform,'machine',return_value='x86_64');architecture.start();self.addCleanup(architecture.stop)
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.home=Path(self.tmp.name);self.state=self.home/'.local/state/ai-builder-init';self.state.mkdir(parents=True)
        self.config=self.home/'.config/code-server/config.yaml';self.config.parent.mkdir(parents=True)
        self.password='OFFLINE_ONLY_PASSWORD_0123456789abcdefghij'
        self.config.write_text('auth: password\npassword: '+json.dumps(self.password)+'\n');self.config.chmod(0o600)
        (self.state/'authentication.json').write_text(json.dumps({'configSHA256':hashlib.sha256(self.config.read_bytes()).hexdigest()}))
        (self.state/'service.json').write_text('{"pid":123}')
        (self.state/'ready.json').write_text('{"phase":"ready","ready":true}')

    def test_ready_marker_does_not_override_bad_process(self):
        with patch.object(h.verified,'occupied',return_value=True),patch.object(h.verified,'process_matches',side_effect=h.verified.InitError('process_identity_unverified')):
            r=h.check(self.home,0)
        self.assertFalse(r['ready']);self.assertEqual(r['failureCode'],'process_identity_unverified')

    def test_missing_process_and_starting_are_distinct(self):
        (self.state/'service.json').unlink()
        with patch.object(h.verified,'occupied',return_value=False):
            self.assertEqual(h.observe(self.home)['failureCode'],'process_not_running')
            (self.state/'ready.json').write_text('{"phase":"starting"}')
            self.assertEqual(h.observe(self.home)['failureCode'],'startup_not_complete')

    def test_port_not_listening_without_http_or_auth(self):
        with patch.object(h.verified,'occupied',return_value=False),patch.object(h.verified,'process_matches',return_value=True),patch.object(h.verified,'local_request') as request,patch.object(h.verified,'health') as auth:
            r=h.check(self.home,0)
        self.assertEqual(r['failureCode'],'port_not_listening');request.assert_not_called();auth.assert_not_called()

    def test_http_status_and_transport_reason_are_safe(self):
        for result,error,reason in [( (503,{},b'SENSITIVE'),None,'login_health_failed'),(None,RuntimeError('TOKEN_COOKIE_FULL_URL'),'login_transport_failed')]:
            with self.subTest(reason=reason),patch.object(h.verified,'occupied',return_value=True),patch.object(h.verified,'process_matches',return_value=True),patch.object(h.verified,'local_request',return_value=result,side_effect=error):
                r=h.check(self.home,0)
                self.assertEqual(r['failureCode'],'http_check_failed');self.assertEqual(r['httpReason'],reason)
                self.assertNotIn('SENSITIVE',json.dumps(r));self.assertNotIn('TOKEN_COOKIE',json.dumps(r))
                if error is None:self.assertEqual(r['loginHttpStatus'],503)

    def test_wait_is_bounded_and_does_not_start_service(self):
        now=[0]
        def sleep(seconds):now[0]+=seconds
        with patch.object(h,'observe',return_value={'failureCode':'startup_not_complete'}),patch.object(h.time,'monotonic',side_effect=lambda:now[0]),patch.object(h.time,'sleep',side_effect=sleep),patch.object(h.verified,'start_existing') as start,patch.object(h.verified,'start') as start2:
            r=h.check(self.home,999)
        self.assertFalse(r['ready']);self.assertEqual(now[0],20);self.assertEqual(r['attempts'],21);start.assert_not_called();start2.assert_not_called()

    def test_startup_then_port_then_ready(self):
        now=[0]
        def sleep(seconds):now[0]+=seconds
        with patch.object(h,'observe',side_effect=[{'failureCode':'startup_not_complete'},{'failureCode':'port_not_listening'},{'processVerified':True,'portListening':True}]),patch.object(h,'authenticated_check',return_value={'ready':True}) as check,patch.object(h.time,'monotonic',side_effect=lambda:now[0]),patch.object(h.time,'sleep',side_effect=sleep):
            r=h.check(self.home,20)
        self.assertTrue(r['ready']);self.assertEqual(r['attempts'],3);check.assert_called_once()

    def test_reuses_verified_password_health_once_without_config_change(self):
        before=self.config.read_bytes();good={'loginHttpStatus':200,'authenticatedEditorHttpStatus':200,'passwordAuthenticationVerified':True,'authenticatedEditorVerified':True}
        with patch.object(h.verified,'health',return_value=good) as health,patch.object(h.verified,'occupied',return_value=True):
            r=h.authenticated_check(self.home,{'processVerified':True,'portListening':True})
        self.assertTrue(r['ready']);health.assert_called_once_with(self.password);self.assertEqual(self.config.read_bytes(),before);self.assertNotIn(self.password,json.dumps(r))

    def test_auth_failure_is_not_retried_and_reason_is_preserved(self):
        with patch.object(h,'observe',return_value={'processVerified':True,'portListening':True}),patch.object(h.verified,'health',side_effect=h.verified.InitError('authenticated_redirect_rejected')) as health:
            r=h.check(self.home,20)
        health.assert_called_once();self.assertEqual(r['httpReason'],'authenticated_redirect_rejected');self.assertFalse(r['ready'])

    def test_changed_config_refuses_password_health(self):
        self.config.write_text('auth: none\npassword: SECRET\n')
        with patch.object(h.verified,'health') as health:r=h.authenticated_check(self.home,{})
        self.assertEqual(r['failureCode'],'configuration_unverified');health.assert_not_called()

class ProcessAbsenceTests(unittest.TestCase):
    def test_absence_and_matching_process_are_distinct(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);proc=root/'proc';proc.mkdir()
            with patch.object(h.verified,'occupied',return_value=False):
                self.assertTrue(h.confirm_process_absent(root,proc)['absenceConfirmed'])
                entry=proc/'42';entry.mkdir();(entry/'cmdline').write_bytes(str(root/'.local/lib/code-server-4.146.0-linux-amd64/bin/code-server').encode())
                (entry/'exe').symlink_to(sys.executable)
                result=h.confirm_process_absent(root,proc)
                self.assertFalse(result['absenceConfirmed']);self.assertEqual(result['matchingProcesses'],1)

    def test_unreadable_proc_or_live_port_never_confirms_absence(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(h.verified,'occupied',return_value=False):
                self.assertFalse(h.confirm_process_absent(directory,Path(directory)/'missing')['absenceConfirmed'])
                with patch.object(Path,'iterdir',side_effect=PermissionError('DO_NOT_LOG')):
                    self.assertFalse(h.confirm_process_absent(directory,directory)['absenceConfirmed'])
            with patch.object(h.verified,'occupied',return_value=True):
                self.assertFalse(h.confirm_process_absent(directory,directory)['absenceConfirmed'])

if __name__=='__main__':unittest.main()

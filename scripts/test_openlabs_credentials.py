import contextlib
import io
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
sys.path.insert(0, str(Path(__file__).parent))
import openlabs_credentials as credentials
import openlabs_experiment_controller as controller

class MemoryBackend:
    def __init__(self):self.values={}
    def get(self,k):return self.values.get(k)
    def put(self,k,v):self.values[k]=v
    def delete(self,k):self.values.pop(k,None)

class CredentialsTests(unittest.TestCase):
    def setUp(self):self.backend=MemoryBackend()
    def test_controller_checks_cached_password_permission_before_obtaining_token(self):
        order=[]
        with patch.object(controller.sys,'platform','darwin'),patch.object(controller.credentials,'load',side_effect=lambda *a:order.append('editor-permission')),patch.object(controller.credentials,'obtain_lab_token',side_effect=lambda **k:(order.append('lab-token') or 'plk_OFFLINE_FIXTURE')),patch.object(controller,'start_watchdog') as start:
            self.assertEqual(controller._obtain_lab_token(prepare_editor=True),'plk_OFFLINE_FIXTURE')
        self.assertEqual(order,['editor-permission','lab-token']);start.assert_not_called()
    def test_stop_token_lookup_does_not_require_editor_password_permission(self):
        with patch.object(controller.sys,'platform','darwin'),patch.object(controller.credentials,'load',side_effect=AssertionError('unrelated editor password must not be read')),patch.object(controller.credentials,'obtain_lab_token',return_value='plk_OFFLINE_FIXTURE'):
            self.assertEqual(controller._obtain_lab_token(),'plk_OFFLINE_FIXTURE')
    def test_cached_lab_token_never_prompts(self):
        credentials.store('lab-token','plk_OFFLINE_FIXTURE',credentials.SANDBOX_SCOPE,backend=self.backend)
        prompt=Mock(side_effect=AssertionError('must not prompt'))
        self.assertEqual(credentials.obtain_lab_token(backend=self.backend,prompt=prompt),'plk_OFFLINE_FIXTURE');prompt.assert_not_called()
    def test_first_hidden_input_is_saved_once_without_output(self):
        prompt=Mock(return_value='plk_OFFLINE_FIXTURE');output=io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(credentials.obtain_lab_token(backend=self.backend,prompt=prompt),'plk_OFFLINE_FIXTURE')
            credentials.obtain_lab_token(backend=self.backend,prompt=prompt)
        prompt.assert_called_once();self.assertEqual(output.getvalue(),'')
    def test_denied_keychain_does_not_fall_back_to_prompt(self):
        self.backend.get=Mock(side_effect=credentials.CredentialError('keychain_permission_or_operation_failed'));prompt=Mock()
        with self.assertRaises(credentials.CredentialError):credentials.obtain_lab_token(backend=self.backend,prompt=prompt)
        prompt.assert_not_called()
    def test_real_and_mock_scopes_and_roles_are_separate(self):
        credentials.store('board-access-key','a'*64,credentials.PREVIEW_ORIGIN,backend=self.backend)
        self.assertIsNone(credentials.load('board-access-key','https://mock.example.test',backend=self.backend))
        self.assertIsNone(credentials.load('gateway-password',credentials.PREVIEW_ORIGIN,backend=self.backend))
    def test_temporary_gateway_scope_never_reuses_old_run_and_can_be_retired(self):
        one=credentials.SANDBOX_SCOPE+':run:'+'a'*32;two=credentials.SANDBOX_SCOPE+':run:'+'b'*32
        credentials.store('gateway-password','a'*64,one,backend=self.backend)
        self.assertIsNone(credentials.load('gateway-password',two,backend=self.backend))
        credentials.forget('gateway-password',one,backend=self.backend)
        self.assertIsNone(credentials.load('gateway-password',one,backend=self.backend))
    def test_invalid_secret_and_scope_never_echo_the_input(self):
        secret='NOT_A_TOKEN_private_fixture'
        for kind,scope in [('lab-token',credentials.SANDBOX_SCOPE),('board-access-key','bad\nscope')]:
            with self.assertRaises(credentials.CredentialError) as error:credentials.store(kind,secret,scope,backend=self.backend)
            self.assertNotIn(secret,str(error.exception))
        self.assertEqual(self.backend.values,{})
    def test_clipboard_uses_stdin_only_and_notifies_after_verification(self):
        secret='a'*64;order=[]
        def run(args,**kwargs):
            self.assertNotIn(secret,' '.join(args));order.append(args[0]);return Mock(stdout=secret.encode())
        with patch.object(credentials.subprocess,'run',side_effect=run):credentials.copy_value(secret,notify=lambda:order.append('notify'))
        self.assertEqual(order,['/usr/bin/pbcopy','/usr/bin/pbpaste','notify'])
    def test_clipboard_failure_does_not_notify_ready(self):
        notify=Mock()
        with patch.object(credentials.subprocess,'run',return_value=Mock(stdout=b'other')):
            with self.assertRaises(credentials.CredentialError):credentials.copy_value('a'*64,notify=notify)
        notify.assert_not_called()
    def test_cached_editor_password_can_be_prepared_without_cloud_or_clipboard_for_automation(self):
        with patch.object(controller.credentials,'load',return_value='a'*64),patch.object(controller,'_snapshot') as snapshot,patch.object(controller.subprocess,'run') as clipboard:
            self.assertEqual(controller.copy_existing_code_server_password(Mock(),copy_to_clipboard=False,use_keychain=True),'a'*64)
        snapshot.assert_not_called();clipboard.assert_not_called()
    def test_verified_editor_password_is_saved_after_existing_read(self):
        client=Mock();client._call.return_value={'exitCode':0,'result':'a'*64}
        with patch.object(controller.credentials,'load',return_value=None),patch.object(controller.credentials,'store') as store,patch.object(controller,'_snapshot',return_value={'state':'started'}),patch.object(controller.credentials,'copy_value') as clipboard:
            controller.copy_existing_code_server_password(client,use_keychain=True)
        store.assert_called_once_with('code-server-password','a'*64,credentials.SANDBOX_SCOPE)
        clipboard.assert_called_once();self.assertNotIn('a'*64,str(client._call.call_args))
    def test_missing_scope_or_keychain_config_mismatch_fail_closed(self):
        with patch.object(controller.sys,'platform','darwin'),patch.object(controller.credentials,'load',return_value='a'*64):
            with self.assertRaises(RuntimeError):controller._local_credential({'VSCODE_SESSION_ACCESS_KEY':'b'*64},'VSCODE_SESSION_ACCESS_KEY','board-access-key',credentials.PREVIEW_ORIGIN)
            with self.assertRaises(RuntimeError):controller._local_credential({},'x','gateway-password','local:')
    def test_nonsecret_local_config_can_resolve_keys_in_memory(self):
        with tempfile.TemporaryDirectory() as directory:
            p=Path(directory)/'config.env';p.write_text('OPENLABS_CREDENTIAL_STORE=keychain\nVSCODE_SESSION_ORIGIN=https://localhost:3000\n')
            with patch.object(controller,'_local_credential',return_value='a'*64) as load:
                values=controller._load_env_file(str(p))
            self.assertEqual(values['VSCODE_SESSION_ACCESS_KEY'],'a'*64)
            self.assertEqual(load.call_count,2);self.assertNotIn('a'*64,p.read_text())

class PinnedAdminKeychainTests(unittest.TestCase):
    def test_cached_editor_copy_does_not_require_token_or_cloud(self):
        import openlabs_pinned_admin as admin
        with patch.object(admin.sys,'argv',['admin','copy-code-server-password']),patch.object(admin.sys,'platform','darwin'),patch.object(admin.credentials,'load',return_value='a'*64),patch.object(admin.credentials,'copy_value') as copy,patch.object(admin,'_obtain_lab_token') as token,patch.object(admin,'OpenLabs') as client:
            self.assertEqual(admin.main(),0)
        copy.assert_called_once();token.assert_not_called();client.assert_not_called()
    def test_stop_still_checks_identity_and_sends_no_stop_for_stopped_sandbox(self):
        import openlabs_pinned_admin as admin
        client=Mock();client._call.return_value={'sandbox':{'createdAt':admin.EXPECTED,'state':'stopped'},'usage':{'usedSeconds':0,'limitSeconds':10800}}
        with patch.object(admin.sys,'argv',['admin','stop']),patch.object(admin,'_obtain_lab_token',return_value='plk_OFFLINE_FIXTURE'),patch.object(admin,'OpenLabs',return_value=client),contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(admin.main(),0)
        client._call.assert_called_once_with('GET','/sandbox')

if __name__=='__main__':unittest.main()

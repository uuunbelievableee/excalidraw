import importlib.util
import json
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts/openlabs-rebuild'))
sys.path.insert(0, str(ROOT / 'scripts'))
spec = importlib.util.spec_from_file_location('proxy_runtime', Path(__file__).with_name('runtime.py'))
runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runtime)

class PrivateLeaseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name) / 'proxy'
        self.root.mkdir(mode=0o700)
        self.patches = [patch.object(runtime, 'ROOT', self.root), patch.object(runtime, 'now_ms', return_value=100_000), patch.object(runtime, 'owned', return_value=True), patch.object(runtime, 'listening', return_value=True)]
        for p in self.patches: p.start()
        self.request = {'runId':'a'*32,'stopAtMs':700_000,'parentOrigin':'https://board.example.com','claimId':'b'*32}
        self.preview = {'url':'https://official.example.com/?fixture=opaque','port':8092,'expiresAtMs':700_000}
        runtime.atomic(self.root/'service.json', {'pid':123})
        runtime.atomic(self.root/'config.json', {'runId':self.request['runId'],'stopAtMs':700_000,'parentOrigins':[self.request['parentOrigin']],'preview':self.preview})
    def tearDown(self):
        for p in reversed(self.patches): p.stop()
        self.temp.cleanup()
    def inspect(self, **overrides):
        return runtime.run({**self.request,'action':'inspect','allowStart':False,**overrides})
    def test_sequential_and_concurrent_refresh_reuse_private_lease(self):
        self.assertEqual(self.inspect()['preview'], self.preview)
        with ThreadPoolExecutor(max_workers=6) as executor:
            results=list(executor.map(lambda _:self.inspect(),range(12)))
        self.assertTrue(all(r['state']=='ready' for r in results))
        self.assertFalse((self.root/'pending.json').exists())
    def test_renewal_is_claimed_once_even_concurrently(self):
        self.preview['expiresAtMs']=160_000
        config=runtime.private_read(self.root/'config.json');config['preview']=self.preview;runtime.atomic(self.root/'config.json',config)
        with ThreadPoolExecutor(max_workers=6) as executor:
            results=list(executor.map(lambda _:self.inspect(),range(8)))
        self.assertEqual(sum(r['state']=='claim' for r in results),1)
        self.assertEqual(sum(r.get('reason')=='lease_busy' for r in results),7)
    def test_ticket_launch_is_bound_to_session_run_and_lease(self):
        identity={'binding':'x'*43,'expiresAtMs':500_000}
        config=runtime.private_read(self.root/'config.json');config.update({'entryMode':'ticket','origin':'https://official.example.com','expiresAtMs':700_000});runtime.atomic(self.root/'config.json',config)
        def action(name,**extra):return runtime.run({**self.request,'action':name,'editorSession':identity,'sandboxCreatedAt':runtime.PINNED_SANDBOX,**extra})
        ready=action('inspect');handle=ready['launchId']
        self.assertEqual(action('inspect')['launchId'],handle)
        with self.assertRaises(ValueError):action('launch',launchId=handle,editorSession={**identity,'binding':'y'*43})
        with self.assertRaises(ValueError):action('launch',launchId=handle,sandboxCreatedAt='wrong')
        with self.assertRaises(ValueError):action('launch',launchId=handle,runId='b'*32)
        issued=action('launch',launchId=handle);self.assertEqual(issued['state'],'ticket')
        import hashlib
        ticket_file=self.root/('ticket-'+hashlib.sha256(issued['ticket'].encode()).hexdigest()+'.json')
        record=runtime.private_read(ticket_file)
        self.assertEqual(record['binding'],identity['binding']);self.assertEqual(record['sandboxCreatedAt'],runtime.PINNED_SANDBOX)
        self.assertEqual(record['expiresAtMs'],130_000);self.assertNotIn(issued['ticket'],ticket_file.read_text())
        self.assertNotEqual(action('launch',launchId=handle)['ticket'],issued['ticket'])
        with patch.object(runtime,'owned',return_value=False):
            with self.assertRaises(ValueError):action('launch',launchId=handle)

    def test_refresh_cannot_start_or_replace_proxy(self):
        with patch.object(runtime,'owned',return_value=False):
            self.assertEqual(self.inspect()['reason'],'proxy_not_ready')
        self.assertFalse((self.root/'pending.json').exists())
    def test_expired_ambiguous_claim_is_not_replayed_by_refresh(self):
        config=runtime.private_read(self.root/'config.json');config['preview']=None;runtime.atomic(self.root/'config.json',config)
        runtime.atomic(self.root/'pending.json',{'until':99_000})
        self.assertEqual(self.inspect()['reason'],'lease_unconfirmed')
    def test_deadline_and_unsafe_file_modes_refuse(self):
        with self.assertRaises(ValueError):self.inspect(stopAtMs=99_999)
        (self.root/'config.json').chmod(0o644)
        with self.assertRaises(ValueError):self.inspect()
    def test_editor_reuses_verified_start_receipt_with_24_character_attempt_id(self):
        with patch.object(runtime.editor,'start_existing',return_value={'ready':True,'installationReused':True,'passwordConfigUnchanged':True}) as start:
            self.assertEqual(runtime.run({**self.request,'action':'editor'})['state'],'editor_ready')
            start.assert_called_once_with('b'*24)
    def test_valid_preview_must_be_https_root_on_fixed_port(self):
        for override in ({'url':'http://official.example.com/'},{'url':'https://official.example.com/path/'},{'port':8080},{'expiresAtMs':99_999}):
            with self.subTest(override=override),self.assertRaises(ValueError):runtime.valid_preview({**self.preview,**override})

class OnlineWatchdogTests(unittest.TestCase):
    def test_ready_is_emitted_only_after_worker_ready_and_never_starts_sandbox(self):
        import openlabs_experiment_controller as c
        from unittest.mock import Mock
        worker=Mock(returncode=0);worker.poll.return_value=0
        with tempfile.TemporaryDirectory() as d, patch.object(c,'OpenLabs') as client, patch.object(c,'_snapshot',return_value={'state':'stopped','remainingSeconds':10800}),patch.object(c,'start_watchdog',return_value=worker),patch.object(c,'_wait_watchdog_ready') as ready,patch('builtins.print') as output:
            self.assertEqual(c._online_preview_watchdog('plk_TEST_ONLY',Path(d),900,300),0)
            ready.assert_called_once()
            config=json.loads(output.call_args_list[0].args[0])
            self.assertEqual(config['OPENLABS_WATCHDOG_READY'],'true')
            self.assertEqual(len(config['OPENLABS_RUN_ID']),32)
            client.return_value.assert_not_called()
    def test_not_ready_does_not_emit_permission(self):
        import openlabs_experiment_controller as c
        from unittest.mock import Mock
        worker=Mock();worker.poll.return_value=0
        with tempfile.TemporaryDirectory() as d,patch.object(c,'OpenLabs'),patch.object(c,'_snapshot',return_value={'state':'stopped','remainingSeconds':10800}),patch.object(c,'start_watchdog',return_value=worker),patch.object(c,'_wait_watchdog_ready',side_effect=RuntimeError('not_ready')),patch.object(c,'_request_watchdog_stop') as stop,patch('builtins.print') as output:
            with self.assertRaises(RuntimeError):c._online_preview_watchdog('plk_TEST_ONLY',Path(d),900,300)
            stop.assert_called_once();output.assert_not_called()

if __name__=='__main__':unittest.main()

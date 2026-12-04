import copy
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import run


class Controls(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(); self.addCleanup(tmp.cleanup)
        self.r = run.Run(tmp.name)

    def test_render_isolation(self):
        c = json.loads(self.r.compose('config','--format','json'))
        for mutate in (lambda c: c['networks']['default'].update(internal=False),
                       lambda c: c['volumes']['minio'].update(name='shared'),
                       lambda c: c['services']['client'].update(ports=[8081]),
                       lambda c: c['services']['auth'].update(pid='host'),
                       lambda c: c['services']['postgres'].update(image='postgres:latest'),
                       lambda c: c['services']['redis']['volumes'][0].update(type='bind')):
            bad = copy.deepcopy(c); mutate(bad)
            with self.assertRaises(run.Failure):
                run.config_guard(bad,self.r.p,self.r.tag)
        run.config_guard(c,self.r.p,self.r.tag)

    def test_rendered_pid1_arrangement(self):
        c = json.loads(self.r.compose('config','--format','json'))
        for service in ('postgres', 'scylla', 'auth'):
            self.assertIs(c['services'][service]['init'], False)
            for value in (True, None):
                with self.subTest(service=service, value=value):
                    bad = copy.deepcopy(c)
                    spec = bad['services'][service]
                    if value is None:
                        del spec['init']
                    else:
                        spec['init'] = value
                    with self.assertRaises(run.Failure):
                        run.config_guard(bad, self.r.p, self.r.tag)
        c['services']['client']['init'] = False
        with self.assertRaises(run.Failure):
            run.config_guard(c, self.r.p, self.r.tag)

    def test_ledger(self):
        ledger = ('=== PostgreSQL Migrations ===\n'+''.join(f'{i} pg applied now\n' for i in range(10)) +
                  '=== ScyllaDB Migrations ===\n0 cql applied now\n')
        run.check_ledger(ledger, 'applied')
        for bad in (ledger.replace('0 cql applied now',''), ledger.replace('3 pg','4 pg'),
                    ledger.replace('0 cql applied','0 cql pending')):
            with self.assertRaises(run.Failure): run.check_ledger(bad, 'applied')

    def test_volume_representation(self):
        self.assertTrue(run.safe_binds(['p_postgres:/var/lib/postgresql/data:rw'],'p','postgres'))
        for source in ('/var/run/docker.sock','/tmp/pg','foreign_postgres'):
            self.assertFalse(run.safe_binds([source+':/var/lib/postgresql/data:rw'],'p','postgres'))

    def test_remote_refused(self):
        with patch.dict(run.os.environ, DOCKER_HOST='ssh://invalid'), self.assertRaises(run.Failure):
            run.native()

    def test_missing_image_stops_before_project(self):
        with patch('sys.argv',['run.py','--smoke']), patch('subprocess.check_output',return_value=b'default'), \
             patch.object(run,'native'), patch.object(run.Run,'empty'), \
             patch.object(run.Run,'d',autospec=True,side_effect=self.fake_d), \
             patch.object(run.Run,'build') as build, patch.object(run.Run,'smoke') as smoke, \
             patch.object(run.Run,'cleanup') as cleanup:
            self.assertEqual(run.main(),2)
            for fn in (build, smoke, cleanup): fn.assert_not_called()

    def fake_d(self, r, *args, **kw):
        if args[-1]=='--help': return '--wait-timeout --force-rm'
        if args[0]=='compose':
            return r.cmd('docker',*args)
        if args[0]=='info': return run.platform.release()
        if args[:2]==('image','ls'): return ''
        if args[:2]==('image','inspect'): return None
        if args[0]=='pull': raise run.Failure(run.cause(b'denied: password=fixture'))
        self.fail('unexpected Docker command')

    def test_cleanup_failure_prevents_pass(self):
        with patch('sys.argv',['run.py','--smoke']), patch('subprocess.check_output',return_value=b'default'), \
             patch.object(run,'native'), patch.object(run.Run,'empty'), \
             patch.object(run.Run,'d',autospec=True,side_effect=self.fake_d), \
             patch.object(run.Run,'inputs'), patch.object(run.Run,'build'), patch.object(run.Run,'smoke'), \
             patch.object(run.Run,'cleanup',side_effect=run.Failure('fixture')):
            self.assertEqual(run.main(),1)

    def test_unexpected_bridge_id(self):
        r = self.r; r.network_id='original'
        net=dict(Internal=True,Driver='bridge',Id='other',Labels={run.PREFIX+'network':'default',run.PREFIX+'project':r.p})
        with patch.object(r,'obj',return_value=net), patch.object(r,'listed',return_value={'other'}), self.assertRaises(run.Failure):
            r.inventory(())

    def test_cleanup_scoped_and_zero_verified(self):
        with patch.object(self.r,'compose') as dc, patch.object(self.r,'listed',return_value={'leftover'}), self.assertRaises(run.Failure):
            self.r.cleanup()
        dc.assert_called_once_with('down','--volumes','--timeout','8')


class ListenerControls(unittest.TestCase):
    # Same script and arguments as docker exec -w /proc, with a fixture cwd.
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(); self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root/'1/fd').mkdir(parents=True)
        (self.root/'1/exe').symlink_to('/smoke/auth')
        (self.root/'net').mkdir()
        self.tcp = self.root/'net/tcp'
        self.tcp6 = self.root/'net/tcp6'
        self.row = '0: 00000000:1F91 00000000:0000 0A 0:0 00:0 0 1000 0 101\n'
        self.tcp.write_text(self.row)
        (self.root/'1/fd/3').symlink_to('socket:[101]')

    def probe(self, exe='auth'):
        return subprocess.run(['sh', run.HERE/'listener.sh', exe, '8081'],
                              cwd=self.root, capture_output=True, timeout=5).returncode

    def test_ipv4_only(self):
        self.assertEqual(self.probe(), 0)
        self.assertEqual(self.probe('other'), 31)

    def test_both_families_must_be_owned(self):
        self.tcp6.write_text(self.row.replace('00000000', '0'*32).replace('101', '202'))
        self.assertEqual(self.probe(), 33)  # IPv4 owned, IPv6 foreign
        (self.root/'1/fd/4').symlink_to('socket:[202]')
        self.assertEqual(self.probe(), 0)
        (self.root/'1/fd/3').unlink()
        self.assertEqual(self.probe(), 33)  # IPv6 owned, IPv4 foreign

    def test_ipv4_table_required_even_with_ipv6_listener(self):
        self.tcp.rename(self.tcp6)
        self.assertEqual(self.probe(), 34)

    def test_present_ipv6_table_unreadable(self):
        self.tcp6.write_text(self.row)
        self.tcp6.chmod(0)
        # Root can read mode 000; use an unopenable entry in that case.
        if os.access(self.tcp6, os.R_OK):
            self.tcp6.unlink()
            self.tcp6.symlink_to('tcp6')
        self.assertEqual(self.probe(), 34)

    def test_port_requires_a_listener(self):
        self.tcp.write_text(self.row.replace('1F91', '1F92') + self.row.replace(' 0A ', ' 01 '))
        self.assertEqual(self.probe(), 32)


class ResidueControl(unittest.TestCase):
    def test_count_only_after_all_listings_succeed(self):
        with tempfile.TemporaryDirectory() as tmp:
            docker = Path(tmp)/'docker'
            for reply, status, count in [('exit 0', 0, '0\n'),
                                         ('echo fixture-id', 0, '4\n'),
                                         ('[ "$3" != image ] || exit 7', 1, '')]:
                with self.subTest(reply=reply):
                    docker.write_text('#!/bin/sh\n'+reply+'\n'); docker.chmod(0o700)
                    proc = subprocess.run(['/bin/sh', run.HERE/'residue.sh', 'abc'],
                                          env={'PATH': tmp}, capture_output=True, text=True)
                    self.assertEqual((proc.returncode, proc.stdout), (status, count))


if __name__=='__main__': unittest.main()

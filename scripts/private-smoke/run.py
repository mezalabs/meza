"""First milestone only. All target traffic originates in Compose guests."""
import argparse
import base64
import hmac
import json
import os
from pathlib import Path
import platform
import re
import secrets
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tarfile
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SOCK = '/run/docker.sock'
PREFIX = 'com.docker.compose.'
INFRA = ('postgres', 'scylla', 'redis', 'nats', 'minio', 'livekit')
DATA = dict(postgres='/var/lib/postgresql/data', scylla='/var/lib/scylla', redis='/data', minio='/data')
PIN = r'[a-z0-9./-]+@sha256:[a-f0-9]{64}'
BASE = (HERE / 'base-image').read_text().strip()


class Failure(Exception):
    pass


def need(ok, message):
    if not ok:
        raise Failure(message)


def cause(raw):
    # Never echo arbitrary registry/build output (URLs, credentials, huge layer logs).
    for pattern, reason in [(b'getsalt mismatch', 'GetSalt mismatch'),
                            (b'listdevices mismatch', 'ListDevices mismatch'),
                            (b'too many requests|toomanyrequests|http 429', 'rate limited'),
                            (b'unauthorized|denied|forbidden', 'access denied'),
                            (b'unexpected eof|connection reset', 'transfer interrupted'),
                            (b'no matching manifest', 'platform unavailable'),
                            (b'manifest unknown|not found|no such image', 'not found'),
                            (b'timeout|deadline', 'timeout'), (b'no space', 'disk full'),
                            (b'lookup |no such host', 'DNS failure'), (b'x509:', 'TLS validation'),
                            (b'connection refused|network is unreachable', 'network unavailable')]:
        if re.search(pattern, raw.lower()):
            return reason
    return 'command rejected (details suppressed)'


def safe_binds(binds, project, service):
    # Some Compose versions encode named volumes in HostConfig.Binds; inspect
    # the resolved Mounts, volume labels and exclusive consumer separately.
    return not binds or (service in DATA and binds in (
        [f'{project}_{service}:{DATA[service]}'], [f'{project}_{service}:{DATA[service]}:rw']))


def check_ledger(status, expected):
    pg, sep, cql = status.partition('=== ScyllaDB Migrations ===')
    need(sep and '=== PostgreSQL Migrations ===' in pg, 'missing migration ledgers')
    for section, total in ((pg, 10), (cql, 1)):
        rows = re.findall(r'^\s*(\d+)\s+\S+\s+(pending|applied)\s+', section, re.M)
        need(len(rows) == len(set(rows)) == total and all(state == expected for _, state in rows),
             f'migration ledger: expected {total} {expected}')


def config_guard(c, project, tag):
    need(c['name'] == project and set(c['services']) == {*INFRA, 'client', 'auth'}, 'service set')
    net, = c['networks'].items()
    need(net[0] == 'default' and net[1].get('internal') is True and
         net[1]['name'] == project + '_default' and set(net[1]) <= {'name','internal','ipam'} and
         not net[1].get('ipam'), 'network config')
    need(c['volumes'] == {s: {'name': project+'_'+s} for s in DATA}, 'volume config')
    for s, spec in c['services'].items():
        allowed = {'command','entrypoint','environment','healthcheck','image','networks','volumes'}
        if s in ('postgres', 'scylla', 'auth'):
            need(spec.get('init') is False, 'PID 1 requires init: false on '+s)
            allowed.add('init')
        need(set(spec) <= allowed
             and spec['networks'] == {'default': None}, 'unsafe service config: '+s)
        mounts = spec.get('volumes', [])
        need(len(mounts) == int(s in DATA) and all(m['type'] == 'volume' and m['source'] == s
             and m['target'] == DATA[s] for m in mounts), 'mount config: '+s)
        need(re.fullmatch(PIN, spec['image']) if s in INFRA else spec['image'] == tag, 'image config: '+s)
    need(re.fullmatch(PIN, BASE), 'builder pin')


def native():
    need(platform.system() == 'Linux' and platform.machine() == 'x86_64' and
         not any(k.startswith(('DOCKER_', 'COMPOSE_', 'BUILDX_')) for k in os.environ),
         'requires native amd64 Linux without Docker/Compose overrides')
    # A local socket path alone could front a remote daemon. Check the actual ping writer
    # (socket-activated dockerd may not be the socket creator).
    with socket.socket(socket.AF_UNIX) as s:
        s.settimeout(4)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        s.connect(SOCK)
        s.sendall(b'GET /_ping HTTP/1.0\r\n\r\n')
        data, anc, *_ = s.recvmsg(4096, socket.CMSG_SPACE(12))
        for level, kind, cred in anc:
            if level == socket.SOL_SOCKET and kind == socket.SCM_CREDENTIALS:
                pid, uid, _ = struct.unpack('3i', cred)
                if uid == 0 and Path(f'/proc/{pid}/comm').read_text().strip() == 'dockerd' and b' 200 OK' in data:
                    return
    raise Failure('not a direct local rootful Docker daemon')


class Run:
    def __init__(self, tmp):
        self.tmp = Path(tmp)
        self.p = 'meza-smoke-' + secrets.token_hex(10)
        self.tag = self.p + ':local'
        self.label = 'label='+PREFIX+'project='+self.p
        self.net = self.p+'_default'
        self.images, self.ids = {}, {}
        self.network_id = None
        self.env = dict(PATH='/usr/local/bin:/usr/bin:/bin', HOME=tmp, DOCKER_CONFIG=tmp,
                        DOCKER_BUILDKIT='0', SMOKE_IMAGE=self.tag, SMOKE_HMAC=secrets.token_hex(32),
                        SMOKE_KEY='-----BEGIN PRIVATE KEY-----\n'+base64.b64encode(
                            bytes.fromhex('302e020100300506032b657004220420') + secrets.token_bytes(32)
                        ).decode()+'\n-----END PRIVATE KEY-----')

    def cmd(self, *args, timeout=180, ok=True):
        result = subprocess.run(args, env=self.env, capture_output=True, timeout=timeout, cwd=HERE)
        if ok and result.returncode:
            operation = args[3] if args[1] == '-H' else args[1]
            raise Failure(f'{args[0]} {operation} exit {result.returncode}: '+cause(result.stderr+result.stdout))
        return result.stdout.decode().strip() if not result.returncode else None

    def d(self, *args, **kw):
        return self.cmd('docker', '-H', 'unix://'+SOCK, *args, **kw)

    def compose(self, *args, **kw):
        return self.d('compose','--env-file','/dev/null','-p',self.p,'-f',str(HERE/'compose.yaml'),*args, **kw)

    def obj(self, kind, name):
        return json.loads(self.d(kind,'inspect',name))[0]

    def inputs(self, cfg):
        for s, ref in [(s,cfg['services'][s]['image']) for s in INFRA]+[('builder',BASE)]:
            try:
                if self.d('image','inspect','--format','{{.Id}}',ref,ok=False) is None:
                    self.d('pull','-q','--platform','linux/amd64',ref)
                im = self.obj('image',ref)
                need(ref in im['RepoDigests'] and (im['Os'],im['Architecture']) == ('linux','amd64'), 'digest/platform mismatch')
                need(set(im['Config'].get('Volumes') or {}) == ({DATA[s]} if s in DATA else set()),
                     'unexpected image volume declarations')
                self.images[s] = im['Id']
                print('verified', s, ref, flush=True)
            except (Failure, subprocess.TimeoutExpired) as e:
                raise Failure(ref+': '+('timeout' if isinstance(e, subprocess.TimeoutExpired) else str(e))) from None

    def build(self):
        # No worktree root, ignored files, registry config or host Go cache in the context.
        ctx = self.tmp/'src'; ctx.mkdir()
        archive = self.tmp/'source.tar'
        self.cmd('git','-C',str(ROOT),'archive','--format=tar','-o',str(archive),'HEAD:server',
                 'cmd/auth','cmd/migrate','internal','gen','migrations','go.mod','go.sum')
        with tarfile.open(archive) as tar:
            tar.extractall(ctx, filter='data')
        (ctx/'cmd/control').mkdir()
        shutil.copy(HERE/'control.go',ctx/'cmd/control/main.go'); shutil.copy(HERE/'Dockerfile',ctx)
        self.d('build','--force-rm','--build-arg','BASE='+BASE,'-t',self.tag,str(ctx),timeout=900)
        self.images['auth'] = self.images['client'] = self.obj('image',self.tag)['Id']
        print('build/test image', self.images['auth'], flush=True)

    def listed(self, kind, *filters):
        args = ['-a','--no-trunc'] if kind == 'container' else ['--no-trunc'] if kind == 'network' else []
        for f in filters:
            args += ['--filter', f]
        return set(self.d(kind,'ls','-q',*args).splitlines())

    def empty(self):
        for k in ('container','network','volume'):
            need(not self.listed(k,self.label) and not self.listed(k,'name='+self.p), 'not empty: '+k)

    def inventory(self, services):
        net = self.obj('network',self.net)
        need(net['Internal'] and net['Driver']=='bridge' and net['Labels'][PREFIX+'network']=='default'
             and net['Labels'][PREFIX+'project']==self.p and self.listed('network',self.label)=={net['Id']}
             and self.network_id in (None,net['Id']), 'bridge identity')
        self.network_id = net['Id']
        need(self.listed('volume',self.label)=={self.p+'_'+s for s in DATA}, 'volume set')
        addresses = {}
        for s in services:
            c = self.obj('container', self.p+'-'+s+'-1'); cid = c['Id']; labels = c['Config']['Labels']
            need(self.ids.get(s,cid)==cid and c['State']['Running'] and labels[PREFIX+'project']==self.p
                 and labels[PREFIX+'service']==s and c['Image']==self.images[s], 'container identity: '+s)
            self.ids[s] = cid
            ns = c['NetworkSettings']['Networks']; host = c['HostConfig']
            need(set(ns)=={self.net} and ns[self.net]['NetworkID']==self.network_id and
                 not host['PortBindings'] and not host['PublishAllPorts'] and not host['Privileged']
                 and host['PidMode'] in ('', 'private') and not host['VolumesFrom']
                 and safe_binds(host['Binds'], self.p, s), 'container isolation: '+s)
            addresses[s] = ns[self.net]['IPAddress']
            need(net['Containers'][cid]['IPv4Address'].split('/')[0]==addresses[s] and addresses[s], 'endpoint: '+s)
            mounts = c['Mounts']; need(len(mounts)==int(s in DATA), 'mount count: '+s)
            if s in DATA:
                v = self.p+'_'+s; m, = mounts; vol = self.obj('volume',v)
                need(vol['Labels'][PREFIX+'volume']==s and vol['Labels'][PREFIX+'project']==self.p
                     and vol['Driver']=='local' and not vol['Options'] and m['Type']=='volume' and
                     m['Name']==v and m['Destination']==DATA[s] and self.listed('container','volume='+v)=={cid}, 'volume: '+s)
        ids = set(self.ids.values())
        need(set(net['Containers'])==ids==self.listed('container',self.label), 'container/endpoint set')
        print(f'owned {len(ids)} containers/endpoints, 4 volumes, bridge {net["Id"][:12]}',flush=True)
        return addresses

    def listener(self, service, exe, port, user):
        try:
            self.d('exec','-w','/proc','-u',user,self.ids[service],'sh','-ec',(HERE/'listener.sh').read_text(),'owner',exe,str(port))
        except Failure as e:
            raise Failure(f'{service}:{port} listener: {e}') from None
        print(f'listener {service} {self.ids[service][:12]} {exe}:{port} owned by guest PID 1', flush=True)

    def smoke(self, inject):
        def up(*services):
            self.compose('up','-d','--pull','never','--no-build','--wait','--wait-timeout','150',*services)
        up(*INFRA,'client')
        ips = self.inventory((*INFRA,'client'))
        self.listener('postgres','postgres',5432,'postgres'); self.listener('scylla','scylla',9042,'0')
        client = self.ids['client']
        migrate = ('exec', '-e', f"MEZA_POSTGRES_URL=postgres://meza:smoke@{ips['postgres']}:5432/meza?sslmode=disable",
                   '-e', 'MEZA_SCYLLA_HOSTS='+ips['scylla'], client, '/smoke/migrate')
        check_ledger(self.d(*migrate,'-status'), 'pending')
        self.d(*migrate)
        check_ledger(self.d(*migrate,'-status'), 'applied')
        print('migration: 10 PostgreSQL + 1 CQL pending -> applied', flush=True)
        if inject:
            raise Failure('injected post-migration failure')
        up('auth'); ip = self.inventory((*INFRA,'client','auth'))['auth']
        self.listener('auth','auth',8081,'1000:1000')
        expected = base64.b64encode(hmac.digest(self.env['SMOKE_HMAC'].encode(), b'private-smoke','sha256')[:16]).decode()
        receipt = self.d('exec',client,'/smoke/control',ip,expected)
        need(receipt == 'GetSalt 200 matched; ListDevices 401 unauthenticated matched', 'missing control receipt')
        print(receipt, flush=True)
        self.inventory((*INFRA,'client','auth'))

    def cleanup(self):
        self.compose('down','--volumes','--timeout','8')  # no --remove-orphans, no prune
        self.empty()
        for cid in self.ids.values():
            need(not self.listed('container','id='+cid), 'original container remains')
        if self.network_id:
            need(not self.listed('network','id='+self.network_id), 'original network remains')
        print('cleanup: 0 project containers/networks/volumes', flush=True)


def main():
    ap = argparse.ArgumentParser(); mode = ap.add_mutually_exclusive_group(required=True)
    for opt in ('check','smoke','inject-failure'):
        mode.add_argument('--'+opt,action='store_true')
    args = ap.parse_args(); phase = 'ENVIRONMENT UNAVAILABLE'; code = 2
    with tempfile.TemporaryDirectory(prefix='meza-private-') as tmp:
        r = Run(tmp); project = built = False
        print('project:',r.p,flush=True)
        try:
            # Read context selection only; never connect via a user's context/config.
            need(subprocess.check_output(['docker','context','show'],stderr=subprocess.DEVNULL,timeout=5).strip()==b'default', 'non-default context')
            need(sys.version_info >= (3,12) and shutil.which('git',path=r.env['PATH']), 'requires Python 3.12+ and git')
            r.d('compose','version')
            phase, code = 'CONFIG FAILURE', 1
            cfg = json.loads(r.compose('config','--format','json'))
            config_guard(cfg,r.p,r.tag)
            if args.check:
                print('valid: 8 services, 1 internal bridge, 4 private volumes'); return 0
            phase, code = 'ENVIRONMENT UNAVAILABLE', 2
            native(); need(r.d('info','--format','{{.KernelVersion}}')==platform.release(), 'daemon kernel mismatch')
            need('--force-rm' in r.d('build','--help') and '--wait-timeout' in r.d('compose','up','--help'), 'local builder/Compose features unavailable')
            r.empty(); need(not r.d('image','ls','-q',r.tag),'image name collision')
            print('server source:',r.cmd('git','-C',str(ROOT),'rev-parse','HEAD'),flush=True)
            r.inputs(cfg)
            phase = 'TEST FAILURE'; code = 1
            built = True; r.build()
            project = True
            r.smoke(args.inject_failure); code = 0
        except (Failure,OSError,KeyboardInterrupt,ValueError,KeyError,subprocess.SubprocessError) as e:
            print(phase+':',str(e) if isinstance(e, Failure) else type(e).__name__,flush=True)
        finally:
            try:
                if project:
                    r.cleanup()
            except Exception as e:
                code = 1; print('CLEANUP FAILURE:',type(e).__name__)
            try:
                if built and r.d('image','ls','-q',r.tag):
                    r.d('image','rm',r.tag); need(not r.d('image','ls','-q',r.tag),'image remains')
                    print('cleanup: 0 run image tags',flush=True)
            except Exception as e:
                code = 1; print('IMAGE CLEANUP FAILURE:',type(e).__name__)
    if code==0:
        print('SMOKE PASS (not #21 acceptance)')
    return code


if __name__ == '__main__':
    signal.signal(signal.SIGTERM,signal.default_int_handler)
    sys.exit(main())

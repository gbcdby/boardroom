"""Pure synthetic package/lock/tree data and mocked npm; never install or load a driver."""
import json
from pathlib import Path
import subprocess
import stat
import tempfile
import unittest
from unittest.mock import patch
import sys
sys.dont_write_bytecode = True
import pg_dependency_guard as g
import linux_isolation as ci


class Tests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()/'source'
        self.root.mkdir()
        self.temp = self.root.parent/'runner-temp'
        self.temp.mkdir()
        self.package = {'dependencies':{'pg':'1.0.0'},'devDependencies':{g.DECLARATION:'1.0.0'}}
        self.rows = {'':self.package.copy()}
        for name in ('pg',g.DECLARATION):
            self.rows['node_modules/'+name] = {'version':'1.0.0',
                'resolved':'https://registry.npmmirror.com/'+name+'/-/'+name.split('/')[-1]+'-1.0.0.tgz',
                'integrity':'sha512-'+'a'*86+'==',
                **({'dev':True} if name == g.DECLARATION else {})}
        self.save()
    def tearDown(self):
        self.tmp.cleanup()
    def save(self):
        (self.root/'package.json').write_text(json.dumps(self.package))
        (self.root/'package-lock.json').write_text(json.dumps({'lockfileVersion':3,'packages':self.rows}))
    def materialize(self):
        for name in ('pg',g.DECLARATION):
            p=self.root/'node_modules'/name
            p.mkdir(parents=True)
            (p/'package.json').write_text(json.dumps({'name':name,'version':'1.0.0'}))
            (p/'index.d.ts' if name==g.DECLARATION else p/'index.js').write_text('synthetic declaration or inert fixture')
    def test_safe_manifest_and_installed(self):
        rows,receipt=g.manifest(self.root)
        self.assertEqual(len(rows),3)
        self.materialize()
        self.assertEqual(g.installed(self.root),receipt|{'installed_packages':2,'status':'ENGINE_FREE_DEPENDENCIES'})
    def test_engine_and_alias_rejected_before_npm(self):
        for change in ('name','alias','tarball','nested','runtime-declaration','project-config'):
            with self.subTest(change=change):
                import copy
                package,rows=copy.deepcopy(self.package),copy.deepcopy(self.rows)
                if change=='name':
                    self.package['dependencies']['sqlite3']='1.0.0';self.rows['']['dependencies']=self.package['dependencies']
                elif change=='alias':
                    self.package['dependencies']['harmless']='npm:better-sqlite3@1.0.0';self.rows['']['dependencies']=self.package['dependencies']
                elif change=='tarball':
                    self.rows['node_modules/pg']['resolved']='https://registry.npmmirror.com/better-sqlite3/-/better-sqlite3-1.0.0.tgz'
                elif change=='nested':
                    self.rows['node_modules/pg/node_modules/sqlite3']=dict(self.rows['node_modules/pg'])
                elif change=='runtime-declaration':
                    self.rows['node_modules/'+g.DECLARATION]['hasInstallScript']=True
                else:
                    (self.root/'.npmrc').write_text('synthetic')
                self.save()
                with patch.object(g.subprocess,'run') as npm:
                    with self.assertRaises(g.DependencyError):g.prepare(self.root,self.temp)
                    npm.assert_not_called()
                (self.root/'.npmrc').unlink(missing_ok=True)
                self.package,self.rows=package,rows;self.save()
    def test_registry_specs_only_before_npm(self):
        for good in ('1','1.0.0','*','~1.0.4','^3.2.25 || ^3.6.0-rc.10',
                     '>= 2.1.2 < 3.0.0','^20.19.0 || >=22.12.0','>=7.24.0 <7.24.7'):
            self.assertIsNotNone(g.REGISTRY_SPEC.fullmatch(good),good)
        for spec in ('owner/repo','git+https://example.invalid/repo.git',
                     ' ../local',' /tmp/secret-canary','https://example.invalid/pkg.tgz',
                     ' https://example.invalid/pkg.tgz','file:../secret-canary',
                     'npm:alias@1.0.0','workspaces:*','..\\secret-canary','./secret-canary',
                     '1.0.0 ',' 1.0.0','^1.0.0\t|| ^2.0.0','1.0.0\n','1.0.0  || ^2',
                     'latest','secret-canary'):
            with self.subTest(spec=spec):
                self.package['dependencies']['pg']=spec
                self.rows['']['dependencies']=self.package['dependencies']
                self.save()
                with patch.object(g.subprocess,'run') as npm:
                    with self.assertRaisesRegex(g.DependencyError,'^non-registry-dependency-spec$') as error:
                        g.prepare(self.root,self.temp)
                    self.assertNotIn('secret-canary',str(error.exception))
                    npm.assert_not_called()

    def test_physical_residue_and_engine_paths_fail(self):
        self.materialize()
        modules=self.root/'node_modules'
        for path in (modules/'better-sqlite3',modules/'pg/node_modules/sqlite3',
                     modules/'pg/better_sqlite3.node',modules/g.DECLARATION/'index.js'):
            path.parent.mkdir(parents=True,exist_ok=True)
            path.write_text('inert synthetic path only')
            with self.assertRaises(g.DependencyError):g.installed(self.root)
            path.unlink()
        unknown=modules/'unknown';unknown.mkdir()
        with self.assertRaises(g.DependencyError):g.installed(self.root)
        unknown.rmdir()
        (modules/'pg/alias').symlink_to(self.root/'not-present')
        with self.assertRaises((g.DependencyError,OSError)):g.installed(self.root)
    def test_inert_upstream_dev_metadata_is_not_an_acquisition_spec(self):
        # Root/lock dev edges are installable input and must fail before npm.
        for scope in ('root','lock'):
            with self.subTest(scope=scope):
                row=self.package if scope=='root' else self.rows['node_modules/pg']
                old=row.get('devDependencies')
                row['devDependencies']={'harmless':'npm:better-sqlite3@1.0.0'}
                self.save()
                with patch.object(g.subprocess,'run') as npm:
                    with self.assertRaises(g.DependencyError):g.prepare(self.root,self.temp)
                    npm.assert_not_called()
                if old is None:del row['devDependencies']
                else:row['devDependencies']=old
                self.save()
        self.materialize()
        p=self.root/'node_modules/pg/package.json'
        data={'name':'pg','version':'1.0.0','devDependencies':{
            'typescript':'next','test-alias':'npm:fdir@1.2.0','wrangler':'^3.x'}}
        p.write_text(json.dumps(data))
        self.assertEqual(g.installed(self.root)['installed_packages'],2)
        for field in ('dependencies','optionalDependencies','peerDependencies'):
            p.write_text(json.dumps(data|{field:{'test-alias':'npm:fdir@1.2.0'}}))
            with self.assertRaises(g.DependencyError):g.installed(self.root)
        p.write_text(json.dumps(data))
        # Inert dev metadata cannot authorize an actual extra or engine path.
        extra=self.root/'node_modules/test-alias'
        extra.mkdir()
        with self.assertRaises(g.DependencyError):g.installed(self.root)
        extra.rmdir()
        engine=self.root/'node_modules/pg/node_modules/better-sqlite3'
        engine.mkdir(parents=True)
        with self.assertRaises(g.DependencyError):g.installed(self.root)

    def test_exact_locked_node_builtin_type_declaration_only(self):
        name='@types/node'
        self.package['devDependencies'][name]='1.0.0'
        self.rows['']['devDependencies']=self.package['devDependencies']
        self.rows['node_modules/'+name]={'version':'1.0.0','dev':True,
            'resolved':'https://registry.npmmirror.com/@types/node/-/node-1.0.0.tgz',
            'integrity':'sha512-'+'a'*86+'=='}
        self.save()
        self.materialize()
        module=self.root/'node_modules'/name;module.mkdir()
        (module/'package.json').write_text(json.dumps({'name':name,'version':'1.0.0'}))
        decl=module/'sqlite.d.ts'
        decl.write_text('declare module "node:sqlite" {};')
        self.assertEqual(g.installed(self.root)['installed_packages'],3)
        decl.chmod(0o755)
        with self.assertRaisesRegex(g.DependencyError,'node-declaration-not-inert'):g.installed(self.root)
        decl.chmod(0o644)
        decl.unlink();decl.mkdir()
        with self.assertRaisesRegex(g.DependencyError,'node-declaration-not-inert'):g.installed(self.root)
        decl.rmdir();decl.symlink_to(module/'package.json')
        with self.assertRaisesRegex(g.DependencyError,'node-declaration-not-inert'):g.installed(self.root)
        decl.unlink();decl.write_text('synthetic declaration only')
        for path in (module/'sqlite.js', module/'sqlite.node', module/'nested/sqlite.d.ts'):
            path.parent.mkdir(exist_ok=True)
            path.write_text('inert synthetic negative path')
            with self.assertRaisesRegex(g.DependencyError,'engine-file-present'):g.installed(self.root)
            path.unlink()

    def test_declaration_manifest_and_native_output_fail(self):
        self.materialize()
        p=self.root/'node_modules'/g.DECLARATION/'package.json'
        p.write_text(json.dumps({'name':g.DECLARATION,'version':'1.0.0','main':'index.js'}))
        with self.assertRaises(g.DependencyError):g.installed(self.root)
        p.write_text(json.dumps({'name':g.DECLARATION,'version':'1.0.0'}))
        native=self.root/'build'/'maintenance-platform';native.mkdir(parents=True)
        (native/'maintenance-sqlite-darwin.dylib').write_text('inert synthetic filename')
        with self.assertRaises(g.DependencyError):g.installed(self.root)
    def test_prepare_fixed_flags_private_cache_and_fresh_tree(self):
        bin=self.root.parent/'bin';bin.mkdir()
        for name in ('node','npm'):(bin/name).write_text('synthetic executable path')
        def install(argv,**kw):
            user=Path(kw['env']['NPM_CONFIG_USERCONFIG'])
            system=Path(kw['env']['NPM_CONFIG_GLOBALCONFIG'])
            self.assertNotEqual(user,system)
            self.assertTrue(user.is_relative_to(self.temp) and system.is_relative_to(self.temp))
            self.assertNotEqual(user.stat().st_ino,system.stat().st_ino)
            for config in (user,system):
                self.assertEqual(config.read_bytes(),b'')
                self.assertEqual(stat.S_IMODE(config.stat().st_mode),0o600)
                self.assertFalse(config.is_symlink())
            if argv == [str(bin/'node'),'--version']:
                return subprocess.CompletedProcess(argv,0,'v24.22.3\n','')
            if argv == [str(bin/'npm'),'--version']:
                return subprocess.CompletedProcess(argv,0,'11.19.1\n','')
            self.assertEqual(argv[0],str(bin/'npm'))
            self.assertEqual(argv[1:5],['ci','--ignore-scripts','--no-audit','--no-fund'])
            self.assertEqual(kw['cwd'],self.root)
            self.assertEqual(kw['env']['NODE_OPTIONS'],'--no-experimental-sqlite')
            self.assertNotIn('GITHUB_TOKEN',kw['env'])
            self.assertTrue(Path(argv[-1]).is_relative_to(self.temp))
            self.materialize()
            return subprocess.CompletedProcess(argv,0)
        with patch.object(g.shutil,'which',return_value=str(bin/'node')),patch.object(g.subprocess,'run',side_effect=install) as npm:
            receipt=g.prepare(self.root,self.temp)
            self.assertEqual(receipt['status'],'ENGINE_FREE_DEPENDENCIES')
            self.assertEqual(receipt['npm_version'],'11.19.1')
            self.assertEqual(list(self.temp.iterdir()),[])
            with self.assertRaises(g.DependencyError):g.prepare(self.root,self.temp)
            self.assertEqual(npm.call_count,3)
    def test_subprocess_failure_categories_are_closed_and_stage_specific(self):
        bin=self.root.parent/'bin';bin.mkdir()
        for name in ('node','npm'):(bin/name).write_text('synthetic executable path')
        success_node = subprocess.CompletedProcess([],0,'v24.22.3\n','')
        success_npm = subprocess.CompletedProcess([],0,'11.19.1\n','')
        denied = subprocess.CompletedProcess([],7,'secret-canary','secret-canary')
        for label, results in [
            ('node-version-exit-7',[denied]),
            ('npm-config-exit-7',[success_node,denied]),
            ('npm-ci-exit-7',[success_node,success_npm,denied]),
            ('npm-ci-timeout',[success_node,success_npm,subprocess.TimeoutExpired('secret-canary',1)]),
            ('npm-config-spawn-failed',[success_node,OSError('secret-canary')]),
        ]:
            with self.subTest(label=label),patch.object(g.shutil,'which',return_value=str(bin/'node')),patch.object(g.subprocess,'run',side_effect=results) as run:
                with self.assertRaisesRegex(g.DependencyError,'^'+label+'$') as error:
                    g.prepare(self.root,self.temp)
                self.assertNotIn('secret-canary',str(error.exception))
                self.assertEqual(run.call_count,len(results))
                self.assertFalse((self.root/'node_modules').exists())
                self.assertEqual(list(self.temp.iterdir()),[])

    def test_retired_and_pending_entries_denied_before_hosted_context(self):
        for entry in ci.LEGACY_ENTRIES:
            with patch.object(ci,'hosted_context') as hosted:
                with self.assertRaises(ci.IsolationError):ci.frontend(entry)
                hosted.assert_not_called()
            with patch.object(ci,'read_json',return_value={'request':{'entry':entry},'uid':1000,'gid':1000}),patch.object(ci,'identity_record') as identity:
                with self.assertRaises(ci.IsolationError):ci.child(self.root)
                identity.assert_not_called()
            with patch.object(ci.os,'getuid',return_value=0),patch.object(ci.sys,'platform','linux'),patch.object(ci,'read_json',return_value={'entry':entry}),patch.object(ci,'validate_stage_parent') as stage:
                with self.assertRaises(ci.IsolationError):ci.supervise(self.root)
                stage.assert_not_called()
        for entry in (*ci.C1_ENTRIES, *ci.CANDIDATE_ENTRIES):ci.require_active_entry(entry)


if __name__=='__main__':unittest.main()

"""Pure synthetic package/lock/tree data and mocked npm; never install or load a driver."""
import json
from pathlib import Path
import subprocess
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
            if argv == [str(bin/'node'),'--version']:
                return subprocess.CompletedProcess(argv,0,'v24.22.3\n','')
            self.assertEqual(argv[0],str(bin/'npm'))
            self.assertEqual(argv[1:5],['ci','--ignore-scripts','--no-audit','--no-fund'])
            self.assertEqual(kw['cwd'],self.root)
            self.assertEqual(kw['env']['NPM_CONFIG_USERCONFIG'],'/dev/null')
            self.assertEqual(kw['env']['NODE_OPTIONS'],'--no-experimental-sqlite')
            self.assertNotIn('GITHUB_TOKEN',kw['env'])
            self.assertTrue(Path(argv[-1]).is_relative_to(self.temp))
            self.materialize()
            return subprocess.CompletedProcess(argv,0)
        with patch.object(g.shutil,'which',return_value=str(bin/'node')),patch.object(g.subprocess,'run',side_effect=install) as npm:
            self.assertEqual(g.prepare(self.root,self.temp)['status'],'ENGINE_FREE_DEPENDENCIES')
            self.assertEqual(list(self.temp.iterdir()),[])
            with self.assertRaises(g.DependencyError):g.prepare(self.root,self.temp)
            self.assertEqual(npm.call_count,2)
    def test_retired_and_pending_entries_denied_before_hosted_context(self):
        for entry in (*ci.LEGACY_ENTRIES,*ci.CANDIDATE_ENTRIES):
            with patch.object(ci,'hosted_context') as hosted:
                with self.assertRaises(ci.IsolationError):ci.frontend(entry)
                hosted.assert_not_called()
            with patch.object(ci,'read_json',return_value={'request':{'entry':entry},'uid':1000,'gid':1000}),patch.object(ci,'identity_record') as identity:
                with self.assertRaises(ci.IsolationError):ci.child(self.root)
                identity.assert_not_called()
            with patch.object(ci.os,'getuid',return_value=0),patch.object(ci.sys,'platform','linux'),patch.object(ci,'read_json',return_value={'entry':entry}),patch.object(ci,'validate_stage_parent') as stage:
                with self.assertRaises(ci.IsolationError):ci.supervise(self.root)
                stage.assert_not_called()
        for entry in ci.C1_ENTRIES:ci.require_active_entry(entry)


if __name__=='__main__':unittest.main()

#!/usr/bin/env python3
"""Fixed engine-free dependency preparation/audit. No application or driver import."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit

DECLARATION = '@types/better-sqlite3'
REGISTRIES = {'registry.npmjs.org', 'registry.npmmirror.com'}
FIELDS = ('dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies')
NAME = re.compile(r'(?:@[a-z0-9_.-]+/)?[a-z0-9_.-]+')
ENGINE = re.compile(r'sqlite|sqlcipher|libsql|^sql\.js$', re.I)
MAX_JSON = 8 * 1024**2

# Registry-only subset of npm semver used by the exact reviewed lock.
# Whitespace is admitted ONLY as a single ASCII separator inside known forms
# (e.g. ">= 2.1.2 < 3.0.0" and "^3 || ^4"). No tag, git shorthand,
# path, URL, alias, leading/trailing/escape/control whitespace or opaque text.
NUMBER = r'(?:0|[1-9][0-9]{0,8})'
VERSION = NUMBER + r'(?:\.' + NUMBER + r'){0,2}(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z-]+)*)?'
COMPARATOR = r'(?:(?:[~^]|(?:<=|>=|<|>|=) ?))?' + VERSION
REGISTRY_SPEC = re.compile(r'(?:\*|' + COMPARATOR + r'(?: ' + COMPARATOR + r'){0,7})(?: \|\| (?:\*|' +
                           COMPARATOR + r'(?: ' + COMPARATOR + r'){0,7})){0,7}', re.ASCII)


class DependencyError(RuntimeError):
    pass


def need(condition, label):
    if not condition:
        raise DependencyError(label)


def unique(pairs):
    result = {}
    for key, value in pairs:
        need(key not in result, 'duplicate-json-key')
        result[key] = value
    return result


def regular_json(path):
    st = path.lstat()
    need(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and
         0 < st.st_size <= MAX_JSON, 'manifest-not-regular')
    with path.open('rb') as stream:
        raw = stream.read(MAX_JSON + 1)
    need(len(raw) == st.st_size, 'manifest-size-changed')
    try:
        data = json.loads(raw, object_pairs_hook=unique)
    except (ValueError, UnicodeError, RecursionError) as error:
        raise DependencyError('manifest-json') from error
    need(type(data) is dict, 'manifest-shape')
    return raw, data


def package_name(path):
    segments = path.split('node_modules/')
    need(segments[0] == '' and all(NAME.fullmatch(piece.removesuffix('/')) for piece in segments[1:]),
         'lock-package-path')
    need(all(piece.endswith('/') for piece in segments[1:-1]) and not segments[-1].endswith('/'),
         'lock-package-path')
    name = segments[-1]
    need(name not in ('.', '..') and all(part not in ('.', '..') for part in name.split('/')),
         'lock-package-name')
    return name


def package_forbidden(name):
    return name != DECLARATION and bool(ENGINE.search(name))


def validate_dependencies(row, fields=FIELDS):
    for field in fields:
        values = row.get(field, {})
        need(type(values) is dict, 'dependency-map-shape')
        for name, spec in values.items():
            need(NAME.fullmatch(name) and not package_forbidden(name) and type(spec) is str,
                 'engine-or-invalid-dependency')
            need(len(spec) <= 160 and REGISTRY_SPEC.fullmatch(spec) is not None and
                 not package_forbidden(spec), 'non-registry-dependency-spec')


def manifest(root):
    root = Path(root)
    need(root.is_absolute() and root.resolve(strict=True) == root and root.is_dir(), 'source-root')
    need(not os.path.lexists(root / '.npmrc'), 'project-npm-config-forbidden')
    package_raw, package = regular_json(root / 'package.json')
    lock_raw, lock = regular_json(root / 'package-lock.json')
    need(lock.get('lockfileVersion') == 3 and type(lock.get('packages')) is dict,
         'lock-version-shape')
    rows = lock['packages']
    need(type(rows.get('')) is dict and len(rows) <= 4096, 'lock-root-budget')
    for document in (package, rows['']):
        need(not any(key in document for key in ('workspaces','overrides','bundledDependencies','bundleDependencies')),
             'unsupported-lock-route')
        validate_dependencies(document)
    need(all(package.get(field,{}) == rows[''].get(field,{}) for field in FIELDS), 'manifest-lock-mismatch')
    for path, row in rows.items():
        if not path:
            continue
        name = package_name(path)
        need(type(row) is dict and not package_forbidden(name) and not row.get('link') and
             row.get('name',name) == name, 'engine-or-alias-package')
        validate_dependencies(row)
        version, resolved, integrity = row.get('version'),row.get('resolved'),row.get('integrity')
        need(type(version) is str and re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?', version) and
             type(resolved) is str and type(integrity) is str and
             re.fullmatch(r'sha512-[A-Za-z0-9+/]{86}==',integrity), 'lock-integrity')
        url = urlsplit(resolved)
        need(url.scheme == 'https' and url.netloc in REGISTRIES and not url.query and not url.fragment and
             url.path == '/' + name + '/-/' + name.rsplit('/',1)[-1] + '-' + version + '.tgz',
             'unexpected-resolved-package')
        if name == DECLARATION:
            need(path == 'node_modules/' + DECLARATION and row.get('dev') is True and
                 not row.get('hasInstallScript'), 'runtime-declaration-forbidden')
    declaration = rows.get('node_modules/' + DECLARATION)
    need(type(declaration) is dict and DECLARATION in package.get('devDependencies', {}) and
         all(DECLARATION not in package.get(field,{}) for field in FIELDS if field != 'devDependencies'),
         'declaration-role')
    return rows, {'manifest_sha256': hashlib.sha256(package_raw).hexdigest(),
                  'lock_sha256': hashlib.sha256(lock_raw).hexdigest()}


def ordinary_directory(path):
    return path.is_dir() and not path.is_symlink() and path.resolve(strict=True) == path


def walk_error(error):
    raise error


def installed(root):
    rows, receipt = manifest(root)
    root = Path(root)
    modules = root / 'node_modules'
    need(ordinary_directory(modules), 'dependency-tree-missing-or-linked')
    packages = set()
    count = 0
    for directory, dirs, files in os.walk(modules, followlinks=False,onerror=walk_error):
        here = Path(directory)
        for name in dirs + files:
            count += 1
            need(count <= 250000, 'dependency-tree-budget')
            path = here / name
            key = path.relative_to(root).as_posix()
            declaring = key.startswith('node_modules/' + DECLARATION + '/')
            declared_dir = key in ('node_modules/@types', 'node_modules/' + DECLARATION)
            info = path.lstat()
            # The exact locked Node declaration package includes this one
            # compile-time builtin API declaration, not an executable engine.
            # Do not exempt any other name, location, link or runtime file.
            node_declaration = key == 'node_modules/@types/node/sqlite.d.ts'
            if node_declaration:
                need('node_modules/@types/node' in rows and stat.S_ISREG(info.st_mode) and
                     info.st_nlink == 1 and not info.st_mode & 0o111 and
                     0 < info.st_size <= MAX_JSON, 'node-declaration-not-inert')
            need(declaring or declared_dir or node_declaration or not package_forbidden(name), 'engine-file-present')
            if stat.S_ISLNK(info.st_mode):
                need(here.name == '.bin' and not declaring and path.resolve(strict=True).is_relative_to(modules)
                     and path.resolve(strict=True).is_file(), 'dependency-link-forbidden')
                continue
            need(stat.S_ISDIR(info.st_mode) or (stat.S_ISREG(info.st_mode) and info.st_nlink == 1),
                 'dependency-special-file')
            if declaring and stat.S_ISREG(info.st_mode):
                need(name.endswith('.d.ts') or name in ('package.json','LICENSE','README.md'),
                     'declaration-has-runtime-file')
            if stat.S_ISDIR(info.st_mode) and key in rows:
                packages.add(key)
                _, package = regular_json(path / 'package.json')
                name = package_name(key)
                need(package.get('name') == name and package.get('version') == rows[key]['version'],
                     'installed-package-identity')
                # Published transitive devDependencies describe that package's
                # own development/test environment, not npm ci's installed
                # graph. Root and every actual lock row were already checked
                # before npm; keep all runtime/optional/peer edges strict here.
                # The actual tree still admits only exact locked package roots.
                validate_dependencies(package, fields=('dependencies','optionalDependencies','peerDependencies'))
                if name == DECLARATION:
                    need(not any(package.get(field) for field in ('main','module','bin','scripts','exports')),
                         'declaration-has-runtime-entry')
            # Direct children of node_modules or scope directories must be
            # exact locked package roots, apart from npm's own metadata/bin.
            parent_module = here.name == 'node_modules'
            scoped = here.parent.name == 'node_modules' and here.name.startswith('@')
            if parent_module or scoped:
                need(key in rows or (parent_module and name in ('.bin','.package-lock.json')) or
                     (parent_module and name.startswith('@') and stat.S_ISDIR(info.st_mode)),
                     'unexpected-package-path')
    for path, row in rows.items():
        if path and not row.get('optional'):
            need(path in packages, 'required-package-missing')
    for name in ('build','dist'):
        path = root / name
        if os.path.lexists(path):
            need(ordinary_directory(path), 'native-output-linked')
            for directory, dirs, files in os.walk(path, followlinks=False,onerror=walk_error):
                for item in dirs + files:
                    candidate = Path(directory) / item
                    info = candidate.lstat()
                    need(not package_forbidden(item) and (stat.S_ISDIR(info.st_mode) or
                         (stat.S_ISREG(info.st_mode) and info.st_nlink == 1)), 'engine-native-output')
    return receipt | {'installed_packages':len(packages), 'status':'ENGINE_FREE_DEPENDENCIES'}


def run_install_stage(label, argv, root, env, timeout, version=False):
    # No raw npm output, command arguments, registry or config paths leave
    # this helper. Version capture is limited to fixed local CLI probes.
    try:
        result = subprocess.run(argv,cwd=root,env=env,check=False,timeout=timeout,
                                stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE if version else subprocess.DEVNULL,
                                stderr=subprocess.PIPE if version else subprocess.DEVNULL,
                                text=True)
    except subprocess.TimeoutExpired as error:
        raise DependencyError(label+'-timeout') from error
    except OSError as error:
        raise DependencyError(label+'-spawn-failed') from error
    need(type(result.returncode) is int, label+'-exit-unknown')
    if result.returncode != 0:
        raise DependencyError(label+'-exit-'+str(result.returncode))
    return result


def empty_config(path):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(fd)
        need(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode)==0o600 and
             info.st_uid==os.getuid() and info.st_nlink==1 and info.st_size==0,
             'npm-config-identity')
    finally:
        os.close(fd)
    return info.st_dev, info.st_ino


def prepare(root, temporary):
    rows, before = manifest(root)
    del rows
    root, temporary = Path(root), Path(temporary)
    need(ordinary_directory(temporary) and not os.path.lexists(root/'node_modules') and
         not os.path.lexists(root/'build') and not os.path.lexists(root/'dist'), 'fresh-install-required')
    node = Path(shutil.which('node') or '/missing').resolve(strict=True)
    npm = node.parent / 'npm'
    need(node.is_file() and npm.is_file() and not node.stat().st_mode & 0o6000 and
         npm.resolve(strict=True).is_relative_to(node.parent.parent), 'prepared-node-npm-required')
    with tempfile.TemporaryDirectory(prefix='boardroom-pg-npm.',dir=temporary) as private:
        base = Path(private)
        for name in ('home','cache'):
            (base/name).mkdir(mode=0o700)
        user_config, global_config = base/'user.npmrc', base/'global.npmrc'
        need(empty_config(user_config) != empty_config(global_config), 'npm-config-not-distinct')
        # npm rejects a single path loaded under both user and global config
        # roles, even /dev/null. Use separate exclusively owned empty files.
        env = {'PATH':str(node.parent)+':/usr/bin:/bin','HOME':str(base/'home'),
               'NPM_CONFIG_USERCONFIG':str(user_config),'NPM_CONFIG_GLOBALCONFIG':str(global_config),
               'LC_ALL':'C','CI':'true','NODE_OPTIONS':'--no-experimental-sqlite'}
        version = run_install_stage('node-version',[str(node),'--version'],root,env,10,version=True)
        need(version.stdout == 'v24.22.3\n' and not version.stderr, 'prepared-node-version')
        npm_version = run_install_stage('npm-config',[str(npm),'--version'],root,env,10,version=True)
        need(not npm_version.stderr and re.fullmatch(r'[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\n',npm_version.stdout),
             'prepared-npm-version')
        command = [str(npm),'ci','--ignore-scripts','--no-audit','--no-fund',
                   '--registry=https://registry.npmjs.org/',
                   '--replace-registry-host=registry.npmmirror.com',
                   '--cache',str(base/'cache')]
        run_install_stage('npm-ci',command,root,env,360)
        after = installed(root)
        need(all(after[k]==v for k,v in before.items()), 'install-manifest-changed')
    return after | {'node_version':'v24.22.3','npm_version':npm_version.stdout.strip(),'lifecycle_scripts':'disabled',
                    'cache':'fresh-private-destroyed'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('manifest','installed','prepare'))
    parser.add_argument('root',type=Path)
    parser.add_argument('--runner-temp',type=Path)
    args = parser.parse_args()
    try:
        if args.mode == 'prepare':
            need(args.runner_temp is not None, 'private-cache-required')
            receipt = prepare(args.root,args.runner_temp)
        elif args.mode == 'installed':
            receipt = installed(args.root)
        else:
            _, receipt = manifest(args.root)
        print(json.dumps(receipt,sort_keys=True))
    except (DependencyError,OSError,ValueError,subprocess.SubprocessError) as error:
        print('PG dependencies denied: '+(str(error) if isinstance(error,DependencyError) else type(error).__name__),
              file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())

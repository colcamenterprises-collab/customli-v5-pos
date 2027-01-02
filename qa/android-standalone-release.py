#!/usr/bin/env python3
"""Run Android packaging and shell tests without access to the private KDS repository.

The KDS fixture checks the POS packaging contract and universal shell.
The private customli-v5 Android build gate repeats these tests with the real KDS.
"""
import os, pathlib, shutil, subprocess, tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
TESTS = (
    ('node', '--test', 'android-v5/asset-contract.test.mjs'),
    ('node', 'android-v5/universal-shell.e2e.mjs'),
)

def main():
    with tempfile.TemporaryDirectory(prefix='v5-android-gate-') as td:
        tmp = pathlib.Path(td)
        kds = tmp / 'kds'
        kds.mkdir()
        (kds / 'index.html').write_text(
            '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head>'
            '<body><main id="root"></main><script src="app.js"></script></body></html>',
            encoding='utf-8')
        (kds / 'styles.css').write_text('', encoding='utf-8')
        (kds / 'app.js').write_text(
            "const environmentKey=location.pathname.startsWith('/v5-kds-test/')?'test':'production';\n"
            "const basePath=environmentKey==='test'?'/v5-kds-test':'/v5-kds';\n"
            "const brandPath=basePath+'/public/brand/';\n"
            "const scope='fixture',tokenKey='fixture-token',locale='en',root=document.getElementById('root');\n"
            "const storagePrefix='customli-kds-'+environmentKey+'-'+scope;\n"
            "function translate(l,s){return s;}\n"
            "function login(){root.textContent='login';}\n"
            "function componentRow(){}\n"
            "localStorage.getItem(tokenKey);\n"
            "if('serviceWorker'in navigator)navigator.serviceWorker.register(basePath+'/public/sw.js').catch(()=>{});\n"
            "root.innerHTML='<h1>Order assembly</h1>';\n",
            encoding='utf-8')
        paths = [ROOT / 'android-dist', ROOT / 'android-v5/app/src/main/assets']
        saved = []
        for i, p in enumerate(paths):
            backup = tmp / f'backup-{i}'
            existed = p.exists()
            if existed:
                shutil.copytree(p, backup, symlinks=True)
            saved.append((p, backup, existed))
        env = dict(os.environ, CUSTOMLI_KDS_PUBLIC=str(kds),
                   CUSTOMLI_ANDROID_ENV='production',
                   CUSTOMLI_PLATFORM_ORIGIN='https://customli.io')
        try:
            subprocess.run(['node', 'scripts/build-android.mjs'], cwd=ROOT, env=env, check=True)
            for command in TESTS:
                subprocess.run(command, cwd=ROOT, env=env, check=True)
        finally:
            for p, backup, existed in saved:
                if p.exists():
                    shutil.rmtree(p)
                if existed:
                    shutil.copytree(backup, p, symlinks=True)

if __name__ == '__main__':
    main()

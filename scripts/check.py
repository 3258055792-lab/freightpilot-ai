"""Run both offline suites from any working directory after creating demo data."""
import os
from pathlib import Path
import shutil
import subprocess
import sys

root = Path(__file__).resolve().parents[1]
subprocess.run([sys.executable, str(root / "scripts/check_workbench_manifest.py")], check=True)
env = dict(os.environ, FREIGHT_PYTHON=sys.executable, PYTHONUTF8='1')
subprocess.run([sys.executable, '-m', 'unittest', 'discover', '-s', 'prototype/tests', '-t', 'prototype', '-v'], cwd=root, env=env, check=True)
node = shutil.which('node')
if not node:
    raise SystemExit('Install Node.js 22+ to run Harness tests.')
node_tests = [
    'prototype/harness/freight-plugin.test.mjs',
    'prototype/agent/run.test.mjs',
    'prototype/agent/workbench-tracking.test.mjs',
    'prototype/agent/workbench-rates.test.mjs',
    'prototype/agent/rate-inquiry.test.mjs',
    'prototype/agent/external-consent.test.mjs',
    'prototype/agent/workbench-auth.test.mjs',
    'prototype/agent/shipment-watch.test.mjs',
    'prototype/agent/shipment-orders.test.mjs',
    'prototype/agent/shipment-demo-clock.test.mjs',
    'prototype/agent/demo-env.test.mjs',
    'prototype/agent/haulsense-client.test.mjs',
    'prototype/agent/haulsense-demo.test.mjs',
]
subprocess.run([node, '--test', *node_tests], cwd=root, env=env, check=True)

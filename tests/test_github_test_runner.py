import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

RUNNER = Path(__file__).resolve().parents[1] / "integrations/github_test_runner.py"
spec = importlib.util.spec_from_file_location("github_test_runner", RUNNER)
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


def snapshot(content):
    return {"version": 1, "commit": "1" * 40, "command": "node --test",
            "files": [{"path": "safety.test.mjs", "content": content}]}


class Validation(unittest.TestCase):
    def test_source_only_schema(self):
        value = snapshot("test")
        self.assertEqual(runner.validate(value), [])
        for command in ["sh -c id", "node --test; curl canary.invalid", "node --test --import=/host"]:
            with self.assertRaises(ValueError):
                runner.validate({**value, "command": command})

    def test_paths_and_limits(self):
        for path in ["../secret", "/etc/passwd", ".git/config", "a//b", "a/../b"]:
            with self.assertRaises(ValueError):
                runner.validate({**snapshot("x"), "files": [{"path": path, "content": "x"}]})
        with self.assertRaises(ValueError):
            runner.validate(snapshot("x" * 65537))

    def test_canonical_source_confinement(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / "workspace"
            root.mkdir()
            outside = Path(folder) / "outside"
            outside.mkdir()
            (root / "link").symlink_to(outside, target_is_directory=True)
            self.assertEqual(runner.confined_file(root, "test/a.mjs"), root / "test/a.mjs")
            for path in ["link/escape.mjs", "../outside", "/tmp/host", "-import.mjs", "a/../b"]:
                with self.assertRaises(ValueError):
                    runner.confined_file(root, path)

    def test_cli_rejects_outside_snapshot(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            working = root / "working"
            working.mkdir()
            outside = root / "snapshot.json"
            outside.write_text(json.dumps(snapshot("throw new Error('must not run')")))
            for argument in [str(outside), "../snapshot.json"]:
                result = subprocess.run(["python3", str(RUNNER), "--run", argument],
                                        cwd=working, capture_output=True, text=True, timeout=3)
                self.assertEqual(json.loads(result.stdout)["exit_code"], 125)
                self.assertIn("within the current folder", result.stdout)


class RealIsolatedExecution(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            result = subprocess.run(["unshare", "-Urnmipf", "true"], capture_output=True, timeout=3)
        except (OSError, subprocess.TimeoutExpired) as error:
            raise unittest.SkipTest("Namespace execution unavailable: " + str(error))
        if result.returncode:
            raise unittest.SkipTest("Namespace execution unavailable; no tests executed: " + result.stderr.decode()[:200])

    def run_snapshot(self, value):
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "snapshot.json"
            file.write_text(json.dumps(value))
            result = subprocess.run(["python3", str(RUNNER), "--run", str(file)],
                                    env={**os.environ, "RUNNER_HOST_CANARY": "must-not-enter-child"},
                                    cwd=folder, capture_output=True, text=True, timeout=20)
            return json.loads(result.stdout)

    def test_real_node_tests_and_isolation(self):
        result = self.run_snapshot(snapshot("""
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import {spawnSync} from 'node:child_process';
test('real fixture arithmetic',()=>assert.equal(2+2,4));
test('no host environment',()=>assert.equal(process.env.RUNNER_HOST_CANARY,undefined));
test('no host filesystem or proc',()=>{
  for(const path of ['/etc/passwd','/proc/self/environ','/workspace/../../etc/passwd'])
    assert.throws(()=>fs.readFileSync(path));
  assert.throws(()=>fs.writeFileSync('/usr/bin/node','overwrite'));
  assert.throws(()=>fs.chmodSync('/workspace',0o777));
});
test('network is denied',async()=>await new Promise(resolve=>{
  const socket=net.connect({host:'1.1.1.1',port:443});
  socket.once('error',error=>{assert.ok(['EPERM','ENETUNREACH','EACCES'].includes(error.code));resolve()});
}));
test('child process creation denied',()=>assert.ok(spawnSync('/usr/bin/node',['-e','process.exit(0)']).error));
console.log('REAL_OFFLINE_EXECUTION_IN_NAMESPACED_JAIL');
"""))
        self.assertEqual(result["exit_code"], 0, result)
        self.assertIn("REAL_OFFLINE_EXECUTION_IN_NAMESPACED_JAIL", result["output"])
        self.assertIn("# pass 5", result["output"])
        self.assertFalse(result["timed_out"])

    def test_failing_tests_are_not_success(self):
        result = self.run_snapshot(snapshot("import assert from 'node:assert/strict'; assert.equal(1,2);"))
        self.assertNotEqual(result["exit_code"], 0)
        self.assertIn("ERR_ASSERTION", result["output"])

    def test_cpu_run_is_bounded(self):
        result = self.run_snapshot(snapshot("while(true){}"))
        self.assertNotEqual(result["exit_code"], 0)
        self.assertNotIn("Traceback", result["output"])
        self.assertNotIn("Execution refused", result["output"])


if __name__ == "__main__":
    unittest.main()

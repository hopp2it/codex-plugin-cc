import test from "node:test";
import assert from "node:assert/strict";

import { terminateProcessTree } from "../plugins/codex/scripts/lib/process.mjs";

test("terminateProcessTree uses taskkill on Windows", () => {
  let captured = null;
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      captured = { command, args };
      return {
        command,
        args,
        status: 0,
        signal: null,
        stdout: "",
        stderr: "",
        error: null
      };
    },
    killImpl() {
      throw new Error("kill fallback should not run");
    }
  });

  assert.deepEqual(captured, {
    command: "taskkill",
    args: ["/PID", "1234", "/T", "/F"]
  });
  assert.equal(outcome.delivered, true);
  assert.equal(outcome.method, "taskkill");
});

test("terminateProcessTree treats missing Windows processes as already stopped", () => {
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      return {
        command,
        args,
        status: 128,
        signal: null,
        stdout: "ERROR: The process \"1234\" not found.",
        stderr: "",
        error: null
      };
    }
  });

  assert.equal(outcome.attempted, true);
  assert.equal(outcome.method, "taskkill");
  assert.equal(outcome.result.status, 128);
  assert.match(outcome.result.stdout, /not found/i);
});

test("terminateProcessTree never sends taskkill through a shell", () => {
  let seen = null;
  terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args, options) {
      seen = options;
      return { command, args, status: 0, signal: null, stdout: "", stderr: "", error: null };
    }
  });
  assert.equal(seen.shell, false);
});

test("terminateProcessTree finishes the parent when taskkill only stopped part of the tree", () => {
  const partial = (command, args) => ({
    command, args, status: 128, signal: null, stdout: "", error: null,
    stderr: "ERROR: The process with PID 9 (child process of PID 1234) could not be terminated."
  });
  const killed = [];
  const outcome = terminateProcessTree(1234, { platform: "win32", runCommandImpl: partial, killImpl: (pid) => killed.push(pid) });
  assert.deepEqual(killed, [1234]);
  assert.equal(outcome.delivered, true);

  const gone = () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); };
  assert.equal(terminateProcessTree(1234, { platform: "win32", runCommandImpl: partial, killImpl: gone }).delivered, true);

  const refused = () => { throw Object.assign(new Error("refused"), { code: "EPERM" }); };
  assert.throws(() => terminateProcessTree(1234, { platform: "win32", runCommandImpl: partial, killImpl: refused }), /could not be terminated/);
});

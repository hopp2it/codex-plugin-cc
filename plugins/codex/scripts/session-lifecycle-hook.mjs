#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";
import path from "node:path";

import { terminateProcessTree } from "./lib/process.mjs";
import { BROKER_ENDPOINT_ENV } from "./lib/app-server.mjs";
import {
  isBrokerProcess,
  LOG_FILE_ENV,
  PID_FILE_ENV,
  sendBrokerShutdown,
  teardownBrokerSession
} from "./lib/broker-lifecycle.mjs";
import { listStateDirs, loadStateDir, resolveStateDir, saveStateDir } from "./lib/state.mjs";
import { TRANSCRIPT_PATH_ENV } from "./lib/claude-session-transfer.mjs";

export const SESSION_ID_ENV = "CODEX_COMPANION_SESSION_ID";
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";

function readHookInput() {
  const raw = fs.readFileSync(0, "utf8").trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

function shellEscape(value) {
  return `'${String(value).replace(/'/g, `'\"'\"'`)}'`;
}

function appendEnvVar(name, value) {
  if (!process.env.CLAUDE_ENV_FILE || value == null || value === "") {
    return;
  }
  fs.appendFileSync(process.env.CLAUDE_ENV_FILE, `export ${name}=${shellEscape(value)}\n`, "utf8");
}

function cleanupSessionJobs(stateDir, state, sessionId) {
  if (!sessionId) return;
  const removedJobs = state.jobs.filter((job) => job.sessionId === sessionId);
  for (const job of removedJobs) {
    if (job.status !== "queued" && job.status !== "running") continue;
    try {
      terminateProcessTree(job.pid ?? Number.NaN);
    } catch {
      // Ignore teardown failures during session shutdown.
    }
  }
  if (removedJobs.length) {
    saveStateDir(stateDir, { ...state, jobs: state.jobs.filter((job) => job.sessionId !== sessionId) });
  }
}

function handleSessionStart(input) {
  appendEnvVar(SESSION_ID_ENV, input.session_id);
  appendEnvVar(TRANSCRIPT_PATH_ENV, input.transcript_path);
  appendEnvVar(PLUGIN_DATA_ENV, process.env[PLUGIN_DATA_ENV]);
}

async function handleSessionEnd(input) {
  const cwd = input.cwd || process.cwd();
  const sessionId = input.session_id || process.env[SESSION_ID_ENV];
  const ownDir = resolveStateDir(cwd);
  const dirs = new Set([ownDir, ...listStateDirs()]);
  await Promise.all([...dirs].map(async (stateDir) => {
    try {
      const stateFile = path.join(stateDir, "state.json");
      let state = { jobs: [] };
      if (fs.existsSync(stateFile)) {
        const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        if (!parsed || !Array.isArray(parsed.jobs)) return;
        state = loadStateDir(stateDir);
      } else if (stateDir !== ownDir) {
        return;
      }
      const hasJobs = sessionId && state.jobs.some((job) => job.sessionId === sessionId);
      if (stateDir !== ownDir && !hasJobs) return;
      const otherActive = state.jobs.some((job) => job.sessionId !== sessionId &&
        (job.status === "queued" || job.status === "running"));
      let brokerSession = null;
      const brokerFile = path.join(stateDir, "broker.json");
      if (fs.existsSync(brokerFile)) brokerSession = JSON.parse(fs.readFileSync(brokerFile, "utf8"));
      if (!brokerSession && stateDir === ownDir && process.env[BROKER_ENDPOINT_ENV]) {
        brokerSession = { endpoint: process.env[BROKER_ENDPOINT_ENV], pidFile: process.env[PID_FILE_ENV] ?? null,
          logFile: process.env[LOG_FILE_ENV] ?? null };
      }
      if (!otherActive && brokerSession?.endpoint) await sendBrokerShutdown(brokerSession.endpoint);
      // Read again: another session may have recorded a job while the broker was closing.
      cleanupSessionJobs(stateDir, loadStateDir(stateDir), sessionId);
      if (!otherActive) {
        const pid = isBrokerProcess(brokerSession) ? brokerSession.pid : null;
        teardownBrokerSession({ ...brokerSession, pid, killProcess: terminateProcessTree });
        if (fs.existsSync(brokerFile)) fs.unlinkSync(brokerFile);
      }
    } catch {
      // A damaged or inaccessible workspace must not block other cleanup.
    }
  }));
}

async function main() {
  const input = readHookInput();
  const eventName = process.argv[2] ?? input.hook_event_name ?? "";

  if (eventName === "SessionStart") {
    handleSessionStart(input);
    return;
  }

  if (eventName === "SessionEnd") {
    await handleSessionEnd(input);
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});

#!/usr/bin/env node
// Stand-in for /usr/bin/ssh in the host setup scenarios (setup.mjs). It
// takes the argv that scripts/host-setup.mjs builds and answers its five
// remote commands the way a Linux machine would: the probe, the root run of
// node-setup.sh, the copy (it runs the real unpack program, so the stage
// folder is made as on a host), the root run of setup.sh, and the stage
// removal. It never runs node-setup.sh either: its download and install are
// a host test (runner/README.md, "Node"). For the root run it does
// what setup.sh does before install.sh: it checks the stage against the
// manifest hash that the command pins. It never runs harnesses.sh (its
// downloads are a host test, runner/README.md, "Harnesses") nor install.sh: that needs
// root and systemd, and has its own dry run. The real setup.sh is a host
// test (runner/README.md, "Deploy").
//
// Every call is appended to $FAKE_SSH_LOG as one JSON line {argv, stdin},
// so the scenarios can check what reached "the machine".
// Behaviour comes from the environment, which the scenario sets:
//   FAKE_SSH_FACTS     JSON object of the probe's key=value facts
//   FAKE_SSH_PASSWORD  the sudo password the machine takes
//   FAKE_SSH_CHECK     "1": print a Tailscale SSH check link first
//   FAKE_SSH_NODE_UNSAFE "1": setup.sh finds a Node that a non-root user
//                      can change (its exit 79)
//   FAKE_SSH_TAMPER    "1": a process of the SSH user changes a stage file
//                      after the copy, before root reads it (exit 80)
//   FAKE_SSH_GROW      "1": a process of the SSH user grows a stage file
//                      past root's byte budget after the copy (exit 80)
//   FAKE_SSH_TAILSCALE_UNSAFE "1": setup.sh finds a tailscale CLI that a
//                      non-root user can change (its exit 81)
//   FAKE_SSH_AGENT_USER the harness user setup.sh reports, as an aligned
//                      host with its own names does; unset: no report
//   FAKE_SSH_NODE_EXIT  node-setup.sh's exit code (0 or unset: it installs
//                      the runner's Node and names it)
//   FAKE_SSH_HARNESS_EXIT "1": harnesses.sh fails a download check, so
//                      setup.sh stops before the install (its exit 82)
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, relative } from "node:path";

const STAGE_RE = /\/tmp\/buzz-runner-setup\.[A-Za-z0-9]{6,}/;
/** The root command as host-setup.mjs installCommand builds it: the script
 * as base64, then setup.sh's arguments. */
const ROOT_RUN_RE =
  /\/bin\/bash -c "\$\(printf %s ([A-Za-z0-9+/=]+) \| \/usr\/bin\/base64 -d\)" setup\.sh (\S+) (\d+) (\S+) ([0-9a-f]{64})/;
/** The root command of node-setup.sh: the script as base64 and no
 * arguments, at the end of the remote shell's quoted command. */
const NODE_RUN_RE =
  /\/bin\/bash -c "\$\(printf %s ([A-Za-z0-9+/=]+) \| \/usr\/bin\/base64 -d\)" node-setup\.sh'$/;
const NODE_VERSION_RE = /^readonly NODE_VERSION=([0-9.]+)$/m;
const MANIFEST = "MANIFEST";
const TAMPERED_FILE = "runner/deploy/install.sh";
/** setup.sh STAGE_BYTES_MAX: the most bytes of listed files root copies. */
const STAGE_BYTES_MAX = 16_777_216;
const GROWN_FILE = "runner/dist/buzz-runner.mjs";
const EXIT_TAMPERED = 80;
const CHECK_LINK = "https://login.tailscale.com/a/smoke-check";
const EXIT_SSH = 255;
const EXIT_SUDO = 1;
const EXIT_UNSAFE_NODE = 79;
const EXIT_UNSAFE_TAILSCALE = 81;
const EXIT_HARNESS = 82;
/** What harnesses.sh reports on a first install: each harness at its pin. */
const HARNESS_LINES = [
  "@@harness claude installed /usr/local/lib/buzz-harness/claude/2.1.316",
  "@@harness codex installed /usr/local/lib/buzz-harness/codex/0.164.0/bin/codex",
  "@@harness goose installed /usr/local/lib/buzz-harness/goose/1.57.0/goose-acp",
  "@@harness pi installed /usr/local/lib/buzz-harness/pi/1.4.0/node_modules",
];
/** The Pi package files in the stage (host-setup.mjs PI_DEPS). */
const PI_DEPS = "runner/pi";

const argv = process.argv.slice(2);
const stdin = readFileSync(0);
appendFileSync(
  process.env.FAKE_SSH_LOG,
  `${JSON.stringify({ argv, stdin: stdin.toString("utf8") })}\n`,
);

/** The value of one `-o Key=value` option. */
const option = (key) =>
  argv.find((arg, at) => argv[at - 1] === "-o" && arg.startsWith(`${key}=`))?.slice(key.length + 1);
const command = argv[argv.indexOf("--") + 2] ?? "";

// ssh with StrictHostKeyChecking=yes connects only to a key in the file.
const knownHosts = readFileSync(option("UserKnownHostsFile"), "utf8");
const alias = option("HostKeyAlias");
if (
  option("StrictHostKeyChecking") !== "yes" ||
  !knownHosts
    .split("\n")
    .some((line) => line.startsWith(`${alias} `) && line.includes(process.env.FAKE_SSH_HOST_KEY))
) {
  process.stderr.write("Host key verification failed.\n");
  process.exit(EXIT_SSH);
}

if (command.startsWith("/bin/sh -c 'echo os=")) {
  if (process.env.FAKE_SSH_CHECK === "1")
    process.stderr.write(
      `# Tailscale SSH requires an additional check.\n# To authenticate, visit: ${CHECK_LINK}\n`,
    );
  const facts = JSON.parse(process.env.FAKE_SSH_FACTS);
  process.stdout.write(
    Object.entries(facts)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(""),
  );
  process.exit(0);
}
if (command.includes("eval(Buffer.from(")) {
  const program = Buffer.from(
    /Buffer\.from\("([A-Za-z0-9+/=]+)"/.exec(command)[1],
    "base64",
  ).toString("utf8");
  const run = spawnSync(process.execPath, ["-e", program], { input: stdin });
  process.stdout.write(run.stdout);
  process.stderr.write(run.stderr);
  process.exit(run.status ?? EXIT_SSH);
}
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
/** Every file under a folder, as paths relative to it. */
const filesIn = (folder) =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)));
/** setup.sh's copy_checked, on the stage itself: the manifest has the pinned
 * hash, the files it lists stay within root's byte budget together, and each
 * has its own hash. Root reads no other stage file. */
function stageMatches(stage, pinned) {
  const manifest = readFileSync(join(stage, MANIFEST), "utf8");
  if (sha256(manifest) !== pinned) return false;
  const listed = manifest
    .split("\n")
    .filter(Boolean)
    .map((line) => [line.slice(0, 64), line.slice(66)]);
  const data = listed.map(([, path]) => readFileSync(join(stage, path)));
  if (data.reduce((sum, bytes) => sum + bytes.length, 0) > STAGE_BYTES_MAX) return false;
  return listed.every(([hash], index) => sha256(data[index]) === hash);
}

/** sudo -S on the machine: the first stdin line must be the password. */
function sudoChecked() {
  if (!command.includes("sudo -k -S")) return;
  if (stdin.toString("utf8").split("\n")[0] !== process.env.FAKE_SSH_PASSWORD) {
    process.stderr.write("Sorry, try again.\nsudo: 1 incorrect password attempt\n");
    process.exit(EXIT_SUDO);
  }
}

const nodeRun = NODE_RUN_RE.exec(command);
if (nodeRun) {
  const decodedNodeScript = Buffer.from(nodeRun[1], "base64").toString("utf8");
  const versionMatch = NODE_VERSION_RE.exec(decodedNodeScript);
  if (!versionMatch) {
    process.stderr.write("fake-ssh: NODE_VERSION missing from node-setup.sh\n");
    process.exit(1);
  }
  appendFileSync(
    process.env.FAKE_SSH_LOG,
    `${JSON.stringify({ nodeRun: { script: decodedNodeScript } })}\n`,
  );
  sudoChecked();
  const code = Number(process.env.FAKE_SSH_NODE_EXIT || 0);
  if (code) {
    process.stderr.write(
      "node-setup.sh: no /usr/bin/curl or /usr/bin/wget to download Node with\n",
    );
    process.exit(code);
  }
  process.stdout.write(`@@node /opt/buzz-runner/node ${versionMatch[1]}\n`);
  process.exit(0);
}

const rootRun = ROOT_RUN_RE.exec(command);
if (rootRun) {
  const [, script, stage, port, node, pinned] = rootRun;
  appendFileSync(
    process.env.FAKE_SSH_LOG,
    `${JSON.stringify({ rootRun: { script: Buffer.from(script, "base64").toString("utf8"), stage, port, node, pinned, files: filesIn(stage).sort() } })}\n`,
  );
  sudoChecked();
  if (process.env.FAKE_SSH_NODE_UNSAFE === "1") {
    process.stderr.write(
      `setup.sh: a user who is not root can change ${node} or a folder above it; the root runner does not run it\n`,
    );
    process.exit(EXIT_UNSAFE_NODE);
  }
  if (process.env.FAKE_SSH_TAILSCALE_UNSAFE === "1") {
    process.stderr.write(
      "setup.sh: a user who is not root can change the tailscale CLI or a folder above it; root does not run it\n",
    );
    process.exit(EXIT_UNSAFE_TAILSCALE);
  }
  if (process.env.FAKE_SSH_TAMPER === "1") appendFileSync(join(stage, TAMPERED_FILE), "id\n");
  if (process.env.FAKE_SSH_GROW === "1")
    appendFileSync(join(stage, GROWN_FILE), Buffer.alloc(STAGE_BYTES_MAX));
  if (!stageMatches(stage, pinned)) {
    process.stderr.write(
      `setup.sh: the stage at ${stage} is not what the helper sent; nothing was installed\n`,
    );
    process.exit(EXIT_TAMPERED);
  }
  // What setup.sh would install as the config, and the Pi package files
  // harnesses.sh would install from, for the scenario to check.
  const pi = Object.fromEntries(
    ["package.json", "package-lock.json"].map((name) => [
      name,
      readFileSync(join(stage, PI_DEPS, name), "utf8"),
    ]),
  );
  appendFileSync(
    process.env.FAKE_SSH_LOG,
    `${JSON.stringify({ config: JSON.parse(readFileSync(`${stage}/config.json`, "utf8")), pi })}\n`,
  );
  process.stdout.write("@@step harnesses\n");
  if (process.env.FAKE_SSH_HARNESS_EXIT === "1") {
    process.stdout.write(`${HARNESS_LINES[0]}\n`);
    process.stderr.write(
      "harnesses.sh: the download of Codex 0.164.0 does not match its pinned SHA-256; nothing was installed\nsetup.sh: a harness install failed (exit 70); the runner was not installed\n",
    );
    process.exit(EXIT_HARNESS);
  }
  const agentUser = process.env.FAKE_SSH_AGENT_USER
    ? `@@agent-user ${process.env.FAKE_SSH_AGENT_USER}\n`
    : "";
  process.stdout.write(
    `${HARNESS_LINES.join("\n")}\n@@step install\ninstall.sh: buzz-runner is active.\n${agentUser}@@step serve\n@@step done\n`,
  );
  process.exit(0);
}
const removal = /^rm -rf -- (\S+)$/.exec(command);
if (removal && STAGE_RE.test(removal[1])) {
  rmSync(removal[1], { recursive: true, force: true });
  process.exit(0);
}
process.stderr.write(`fake-ssh: unexpected command: ${command.slice(0, 200)}\n`);
process.exit(EXIT_SSH);

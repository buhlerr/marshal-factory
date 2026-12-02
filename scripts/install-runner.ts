import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { RUNNER_LOG_PATH } from "../lib/config";

// Installs the runner as a user service (launchd LaunchAgent on macOS, systemd user unit on Linux):
// started at login, restarted when it exits, logging to RUNNER_LOG_PATH.
// Re-running with nothing changed leaves it alone.
//   bun scripts/install-runner.ts [--uninstall]

export const LABEL = "com.marshal-factory.runner";
export const SYSTEMD_UNIT = "marshal-factory-runner.service";
const root = join(import.meta.dirname, "..");
const logPath = RUNNER_LOG_PATH;
const uninstall = process.argv.includes("--uninstall");

const which = (bin: string) => execFileSync("which", [bin], { encoding: "utf8" }).trim();

function resolveRuntime() {
  // Services start with a bare PATH, so carry the directories of every tool the runner calls.
  const tools = ["bun", "git"].map(which);
  // T3 exports its CLI path only to sessions it starts; the daemon gets it from here.
  // T3 installs its launcher at ~/.t3/bin/t3 and puts it on the login shell's PATH; services have neither.
  const t3 = process.env.T3CODE_CLI_PATH ?? [join(homedir(), ".t3/bin/t3")].find(existsSync) ?? which("t3");
  const path = [...new Set([...tools.map(dirname), "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":");
  return { bun: tools[0]!, path, t3 };
}

function installMac() {
  const plistPath = join(homedir(), "Library/LaunchAgents", `${LABEL}.plist`);
  const domain = `gui/${userInfo().uid}`;
  const launchctl = (...args: string[]) => execFileSync("/bin/launchctl", args, { encoding: "utf8", stdio: "pipe" });
  const loaded = () => {
    try {
      launchctl("print", `${domain}/${LABEL}`);
      return true;
    } catch {
      return false;
    }
  };

  if (uninstall) {
    if (loaded()) launchctl("bootout", `${domain}/${LABEL}`);
    console.log(`unloaded  ${LABEL}; ${plistPath} left in place`);
    return;
  }

  const { bun, path, t3 } = resolveRuntime();
  const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${escape(bun)}</string><string>${escape(join(root, "runner/index.ts"))}</string></array>
  <key>WorkingDirectory</key><string>${escape(root)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${escape(path)}</string>
    <key>HOME</key><string>${escape(homedir())}</string>
    <key>T3CODE_CLI_PATH</key><string>${escape(t3)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${escape(logPath)}</string>
  <key>StandardErrorPath</key><string>${escape(logPath)}</string>
</dict>
</plist>
`;

  mkdirSync(dirname(plistPath), { recursive: true });
  mkdirSync(dirname(logPath), { recursive: true });
  const changed = !existsSync(plistPath) || readFileSync(plistPath, "utf8") !== plist;
  if (changed) writeFileSync(plistPath, plist);
  if (changed && loaded()) {
    launchctl("bootout", `${domain}/${LABEL}`);
    // bootout returns before the old process is gone; bootstrap fails until it is.
    for (let i = 0; i < 50 && loaded(); i++) execFileSync("/bin/sleep", ["0.2"]);
  }
  const wasLoaded = loaded();
  if (changed || !wasLoaded) launchctl("bootstrap", domain, plistPath);
  console.log(`${changed ? "installed" : wasLoaded ? "unchanged" : "loaded"} ${LABEL}; log ${logPath}`);
}

function installLinux() {
  const configHome = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  const unitPath = join(configHome, "systemd/user", SYSTEMD_UNIT);
  const systemctl = (...args: string[]) => execFileSync("systemctl", ["--user", ...args], { encoding: "utf8", stdio: "pipe" });
  const isActive = () => {
    try {
      return systemctl("is-active", SYSTEMD_UNIT).trim() === "active";
    } catch {
      return false;
    }
  };
  const isEnabled = () => {
    try {
      return systemctl("is-enabled", SYSTEMD_UNIT).trim() === "enabled";
    } catch {
      return false;
    }
  };

  if (uninstall) {
    if (isActive() || isEnabled()) systemctl("disable", "--now", SYSTEMD_UNIT);
    console.log(`unloaded  ${SYSTEMD_UNIT}; ${unitPath} left in place`);
    return;
  }

  const { bun, path, t3 } = resolveRuntime();
  const quote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const extraEnv = [
    ["T3CODE_HOME", process.env.T3CODE_HOME],
    ["CLAUDE_CONFIG_DIR", process.env.CLAUDE_CONFIG_DIR],
  ]
    .filter((entry): entry is [string, string] => Boolean(entry[1]))
    .map(([k, v]) => `Environment=${quote(`${k}=${v}`)}`);

  const unit = `[Unit]
Description=marshal-factory runner
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${quote(root)}
ExecStart=${quote(bun)} ${quote(join(root, "runner/index.ts"))}
Restart=always
RestartSec=10
Environment=${quote(`PATH=${path}`)}
Environment=${quote(`HOME=${homedir()}`)}
Environment=${quote(`T3CODE_CLI_PATH=${t3}`)}
${extraEnv.length > 0 ? `${extraEnv.join("\n")}\n` : ""}StandardOutput=append:${logPath}
StandardError=append:${logPath}

[Install]
WantedBy=default.target
`;

  mkdirSync(dirname(unitPath), { recursive: true });
  mkdirSync(dirname(logPath), { recursive: true });
  const changed = !existsSync(unitPath) || readFileSync(unitPath, "utf8") !== unit;
  if (changed) writeFileSync(unitPath, unit);
  const wasActive = isActive();
  const wasEnabled = isEnabled();
  if (changed || !wasActive || !wasEnabled) {
    systemctl("daemon-reload");
    systemctl("enable", "--now", SYSTEMD_UNIT);
    if (changed && wasActive) systemctl("restart", SYSTEMD_UNIT);
  }
  console.log(`${changed ? "installed" : wasActive && wasEnabled ? "unchanged" : "loaded"} ${SYSTEMD_UNIT}; log ${logPath}`);
}

if (process.platform === "darwin") installMac();
else if (process.platform === "linux") installLinux();
else {
  console.error(`unsupported platform: ${process.platform} (supported: darwin, linux)`);
  process.exit(1);
}

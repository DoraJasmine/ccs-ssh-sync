#!/usr/bin/env node
"use strict";

const os = require("os");
const path = require("path");
const readline = require("readline");
const { getPaths } = require("../src/config");
const { runAutoInstall } = require("../src/auto-discover");

function parseCliFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq > 2) {
      flags[a.slice(2, eq)] = a.slice(eq + 1);
    } else {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--") && (k === "timeout")) {
        flags[k] = next;
        i += 1;
      } else {
        flags[k] = true;
      }
    }
  }
  return flags;
}

function checkNodeVersion() {
  const [maj, min] = process.versions.node.split(".").map(Number);
  if (maj < 22 || (maj === 22 && min < 13)) {
    throw new Error(
      `需要 Node.js >= 22.13（当前版本 v${process.versions.node}），请先升级 Node.js。`
    );
  }
}

function printHelp() {
  console.log(`ccs-ssh-sync 一键自动安装与主机发现脚本

用法:
  node scripts/install.js [选项]

选项:
  --dry-run              仅扫描并展示识别到的 WSL 与 SSH 主机，不修改配置和注册表
  --include-known-hosts  同时扫描 ~/.ssh/known_hosts 中的明文记录（并测试免密连通性）
  --include-git          不自动过滤 GitHub / GitLab 等代码托管别名
  --include-stopped      同时检查已停止状态的 WSL 发行版目录
  --add-unreachable      将 ~/.ssh/config 中暂无法免密连通的主机按 enabled=false 加入配置
  --prefer-ssh-wsl       检测到 SSH 指向本机 WSL 时，优先使用 SSH 并禁用本地 WSL 源
  --skip-probe           跳过在线 SSH 连通性测试（离线预配置 ~/.ssh/config 主机）
  --no-autostart         仅更新配置（及执行首次同步），不安装 Windows 开机自启
  --no-sync              不立即执行首次同步
  --timeout <ms>         单台 SSH 探测超时时间（默认 6000 毫秒）
  --json                 输出 JSON 格式报告
  --help                 显示帮助
`);
}

function formatWslReport(wsl) {
  console.log(`\n[1/4] 本机 WSL 环境识别:`);
  if (wsl.installed.length === 0 && wsl.homes.length === 0) {
    console.log(`  - 未检测到已安装的 WSL 发行版`);
    return;
  }
  console.log(
    `  - 已安装发行版 (${wsl.installed.length}): ${wsl.installed.join(", ") || "无"}`
  );
  console.log(
    `  - 当前运行中 (${wsl.running.length}): ${wsl.running.join(", ") || "无"}`
  );
  for (const h of wsl.homes) {
    console.log(
      `  - 用户 ${h.distro}/${h.user}: 发现 ${h.fileCount} 个会话文件 (工具: ${h.tools.join(", ") || "暂无"})`
    );
  }
  console.log(`  - 配置动作: ${wsl.action}`);
}

function formatSshReport(ssh) {
  console.log(`\n[2/4] 本机 SSH 记录识别 (~/.ssh):`);
  if (!ssh.configExists && ssh.candidates.length === 0) {
    console.log(`  - 未检测到 ~/.ssh/config`);
  }
  if (ssh.skippedGit.length > 0) {
    console.log(`  - 已自动跳过代码托管别名: ${ssh.skippedGit.join(", ")}`);
  }
  if (ssh.candidates.length === 0) {
    console.log(`  - 未发现可配置的服务端 SSH 主机条目`);
    return;
  }
  for (const c of ssh.candidates) {
    const conn = c.reachable ? "可免密连通" : "未连通/跳过";
    const meta = c.probe
      ? `hostname=${c.probe.hostname}, python3=${c.probe.hasPython3 ? "ok" : "no"}, node=${c.probe.hasNode ? "ok" : "no"}, tools=[${c.probe.tools.join(",")}]`
      : c.reason || "";
    console.log(
      `  - [${c.action}] ${c.alias} (${c.origin}, ${conn})${meta ? ` — ${meta}` : ""}`
    );
  }
}

async function main() {
  const flags = parseCliFlags(process.argv.slice(2));
  if (flags.help || flags.h) {
    printHelp();
    return;
  }

  checkNodeVersion();

  const paths = getPaths();
  const res = await runAutoInstall({
    dryRun: Boolean(flags["dry-run"]),
    includeKnownHosts: Boolean(flags["include-known-hosts"]),
    includeGit: Boolean(flags["include-git"]),
    includeStoppedWsl: Boolean(flags["include-stopped"]),
    addUnreachable: Boolean(flags["add-unreachable"]),
    preferSshWsl: Boolean(flags["prefer-ssh-wsl"]),
    skipSshProbe: Boolean(flags["skip-probe"]),
    noAutostart: Boolean(flags["no-autostart"]),
    noSync: Boolean(flags["no-sync"]),
    probeTimeoutMs: flags.timeout ? Number(flags.timeout) : 6000,
    sshDir: path.join(os.homedir(), ".ssh"),
  });

  if (flags.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  console.log(
    `=== ccs-ssh-sync 自动识别与安装 ${res.dryRun ? "(Dry Run 预览)" : ""} ===`
  );
  console.log(`配置文件路径 : ${res.configPath}`);
  console.log(
    `CC Switch DB : ${res.ccSwitchDbPath} (${res.ccDbExists ? "已检测到" : "未找到，将在开启 CC Switch 后自动同步"})`
  );

  formatWslReport(res.wsl);
  formatSshReport(res.ssh);

  console.log(`\n[3/4] 生效同步源列表 (${res.config.sources.length}):`);
  for (const s of res.config.sources) {
    console.log(
      `  - ${s.id} [${s.type}] enabled=${s.enabled} label="${s.label}"${s.host ? ` host=${s.host}` : ""}`
    );
  }

  console.log(`\n[4/4] 开机自启与首次同步:`);
  if (res.dryRun) {
    console.log(`  - Dry-run 模式，未写入磁盘与注册表`);
  } else {
    if (res.autostart) {
      console.log(
        `  - Windows 自启: ${res.autostart.installed ? "已安装 (HKCU Run)" : "未启用"}, 后台守护进程: ${res.autostart.daemon?.running || res.autostart.daemon?.pid ? `RUNNING (PID ${res.autostart.daemon.pid})` : "已按计划启动"}`
      );
    } else {
      console.log(`  - 自启安装已跳过 (--no-autostart)`);
    }
    if (res.sync) {
      console.log(
        `  - 首次同步完成 (${res.sync.durationMs}ms): 新增 ${res.sync.totalImported} 条, 富化 ${res.sync.totalEnriched} 条, 扫描 ${res.sync.totalFilesScanned} 个文件`
      );
    } else if (!res.ccDbExists) {
      console.log(`  - 暂未检测到 cc-switch.db，首次打开 CC Switch 后守护进程将自动开始同步`);
    } else {
      console.log(`  - 首次同步已跳过 (--no-sync)`);
    }
  }
  console.log(`\n后续随时可用 \`node src/cli.js status\` 查看同步统计与守护状态。`);

  if (
    process.platform === "win32" &&
    process.env.CCS_CMD_WRAPPER === "1" &&
    process.argv.length === 2 &&
    !process.env.PROMPT &&
    process.stdin.isTTY &&
    !flags.json
  ) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    await new Promise((resolve) => rl.question("\n按回车键关闭窗口...", () => { rl.close(); resolve(); }));
  }
}

main().catch((err) => {
  console.error(`安装失败: ${err?.message || err}`);
  process.exit(1);
});

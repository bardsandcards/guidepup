import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { voiceOver } = require("../lib/index.js");

const SOCKET_PATH = "/tmp/at_driver_generic/driver.socket";
const SCR_VOICE_DEFAULT =
  "SCRCategories_SCRCategorySystemWide_SCRSpeechLanguages_default_SCRSpeechComponentSettings_SCRVoiceIdentifier";

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, args, opts = {}) {
  try {
    return execFileSync(cmd, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      ...opts,
    }).trim();
  } catch (err) {
    return `ERR(${err.status ?? err.code}): ${(err.stderr || err.message || "").trim()}`;
  }
}

function getExactVoiceId() {
  const out = run("swift", [
    "-e",
    `import AVFoundation
for v in AVSpeechSynthesisVoice.speechVoices() where v.name.contains("MacOSATDriverServer") || v.identifier.contains("bocoup") {
  print("\\(v.identifier)|\\(v.name)|\\(v.language)")
}`,
  ]);
  const firstLine = out.split("\n").find((l) => l.includes("|"));
  return firstLine ? firstLine.split("|")[0] : "";
}

function startSocketServer() {
  fs.mkdirSync(path.dirname(SOCKET_PATH), { recursive: true });
  try {
    fs.unlinkSync(SOCKET_PATH);
  } catch {}
  const events = [];
  const server = net.createServer((socket) => {
    let emitted = "";
    socket.on("data", (buf) => {
      emitted += buf.toString();
    });
    socket.on("end", () => {
      events.push({ ts: new Date().toISOString(), raw: emitted });
    });
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen({ path: SOCKET_PATH, writableAll: true }, () => {
      resolve({ server, events });
    });
  });
}

function clearVoicePrefs() {
  run("defaults", ["delete", "com.apple.SpeakSelection", "VoiceOverDefaultVoiceSelections"]);
  run("defaults", ["delete", "com.apple.Accessibility", "SpeechVoiceIdentifierForLanguage"]);
}

function voiceSelectionsXml(voiceId) {
  return (
    "<array>" +
    "<string>en</string>" +
    `<dict><key>_type</key><string>Speech.VoiceSelection</string><key>_version</key><integer>0</integer><key>boundLanguage</key><string>en</string><key>voiceId</key><string>${voiceId}</string></dict>` +
    "<string>en-US</string>" +
    `<dict><key>_type</key><string>Speech.VoiceSelection</string><key>_version</key><integer>0</integer><key>boundLanguage</key><string>en</string><key>voiceId</key><string>${voiceId}</string></dict>` +
    "</array>"
  );
}

async function runCase(name, events, fn) {
  console.log(`\n==================== ${name} ====================`);
  const startIdx = events.length;
  try {
    await fn();
  } catch (err) {
    console.error("  CASE ERROR:", err?.message || err, err?.cause ? `cause: ${err.cause}` : "");
  } finally {
    await delay(1000);
  }
  const got = events.slice(startIdx);
  console.log(`  socket events (${got.length}):`);
  for (const e of got.slice(0, 15)) {
    console.log("   ", e.ts, JSON.stringify(e.raw));
  }
}

async function exerciseVoiceOver(label, startOptions = {}) {
  await voiceOver.start({ timeout: 20000, ...startOptions });
  run("/usr/bin/osascript", ["-e", `tell application "VoiceOver" to output "${label}"`], {
    timeout: 10000,
  });
  await delay(1200);
  await voiceOver.next();
  console.log("  spokenPhraseLog:", await voiceOver.spokenPhraseLog());
  await voiceOver.stop();
}

async function main() {
  const voiceId = getExactVoiceId();
  if (!voiceId) {
    console.error("No MacOSATDriverServer voice found");
    process.exit(1);
  }
  console.log("Using exact VOICE_ID:", voiceId);

  const { server, events } = await startSocketServer();

  try {
    // Case A: Plain defaults write com.apple.SpeakSelection VoiceOverDefaultVoiceSelections
    await runCase("caseA-defaults-SpeakSelection-VoiceOverDefaultVoiceSelections", events, async () => {
      clearVoicePrefs();
      console.log(
        "  defaults write:",
        run("defaults", [
          "write",
          "com.apple.SpeakSelection",
          "VoiceOverDefaultVoiceSelections",
          voiceSelectionsXml(voiceId),
        ]),
      );
      await exerciseVoiceOver("hello from case A SpeakSelection");
    });

    // Case B: Plain defaults write com.apple.Accessibility SpeechVoiceIdentifierForLanguage {1 = {en = ...}}
    await runCase("caseB-defaults-Accessibility-key-1", events, async () => {
      clearVoicePrefs();
      console.log(
        "  defaults write:",
        run("defaults", [
          "write",
          "com.apple.Accessibility",
          "SpeechVoiceIdentifierForLanguage",
          `{1 = {en = "${voiceId}";};}`,
        ]),
      );
      await exerciseVoiceOver("hello from case B Accessibility key 1");
      console.log(
        "  post-run SpeakSelection:",
        run("defaults", ["read", "com.apple.SpeakSelection", "VoiceOverDefaultVoiceSelections"]),
      );
    });

    // Case C: Guidepup SCRVoiceIdentifier only (no SpeakSelection / Accessibility)
    await runCase("caseC-guidepup-SCRVoiceIdentifier-only", events, async () => {
      clearVoicePrefs();
      await exerciseVoiceOver("hello from case C SCRVoiceIdentifier only", {
        settings: {
          [SCR_VOICE_DEFAULT]: voiceId,
        },
      });
    });
  } finally {
    clearVoicePrefs();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

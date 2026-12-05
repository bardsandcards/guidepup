import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { voiceOver } = require("../lib/index.js");
const {
  mountGuidepupPreferences,
  unmountGuidepupPreferences,
} = require("../lib/macOS/VoiceOver/preferences");
const { start: startVO } = require("../lib/macOS/VoiceOver/start");
const {
  terminateVoiceOverProcess,
} = require("../lib/macOS/VoiceOver/terminateVoiceOverProcess");
const {
  waitForNotRunning,
} = require("../lib/macOS/VoiceOver/waitForNotRunning");

const SOCKET_PATH = "/tmp/at_driver_generic/driver.socket";
const SCR_VOICE_KEY =
  "SCRCategories_SCRCategorySystemWide_SCRSpeechLanguages_default_SCRSpeechComponentSettings_SCRVoiceIdentifier";
const SCR_CUSTOM_KEY =
  "SCRCategories_SCRCategorySystemWide_SCRSpeechLanguages_default_SCRSpeechComponentSettings_SCRVoiceUseCustomizedVoiceSettings";
const DEFAULT_PLIST =
  "/Volumes/GuidepupVoiceOverPreferences/VoiceOver/VoiceOver4.portable/default.plist";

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
  console.log("AVSpeechSynthesisVoice matches:\n" + (out || "(none)"));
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

function startLogStream(logFile) {
  const out = fs.openSync(logFile, "w");
  const predicate = [
    'subsystem == "com.bocoup.MacOSATDriverServer"',
    'subsystem == "com.apple.Accessibility"',
    'subsystem == "com.apple.TextToSpeech"',
    '(process == "VoiceOver" AND (eventMessage CONTAINS[c] "voice" OR eventMessage CONTAINS[c] "speech" OR eventMessage CONTAINS[c] "synth" OR eventMessage CONTAINS[c] "bocoup" OR eventMessage CONTAINS[c] "portable" OR eventMessage CONTAINS[c] "SCRVoice" OR eventMessage CONTAINS[c] "fallback"))',
  ].join(" OR ");
  const child = spawn(
    "/usr/bin/log",
    ["stream", "--style", "compact", "--level", "debug", "--predicate", predicate],
    { stdio: ["ignore", out, out] },
  );
  return {
    stop: async () => {
      child.kill("SIGTERM");
      await delay(500);
      fs.closeSync(out);
    },
  };
}

function summarizeLog(logFile) {
  const lines = fs
    .readFileSync(logFile, "utf8")
    .split("\n")
    .filter(
      (l) =>
        /bocoup|MacOSATDriver|SCRVoice|VoiceIdentifier|voice|synth|CoreSynthesizer|TTSSpeechQueue|SpeechVoiceIdentifier|AudioUnit|ausp|daniel|Samantha|fallback|wildcard|Utterance/i.test(
          l,
        ),
    );
  const unique = [];
  const seen = new Set();
  for (const l of lines) {
    const key = l.replace(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+\s+/, "");
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(l);
    }
  }
  console.log(`  log matches (${lines.length} total, ${unique.length} unique, showing up to 40):`);
  for (const l of unique.slice(0, 40)) {
    console.log("   ", l.slice(0, 220));
  }
}

function speakWithVoiceOver(text) {
  const script = `tell application "VoiceOver" to output "${text}"`;
  return run("/usr/bin/osascript", ["-e", script], { timeout: 10000 });
}

async function runCase(name, events, fn) {
  console.log(`\n==================== ${name} ====================`);
  const startIdx = events.length;
  const logFile = `/tmp/vo-probe-${name.replace(/[^a-z0-9]+/gi, "-")}.log`;
  const logger = startLogStream(logFile);
  await delay(1000);
  try {
    await fn();
  } catch (err) {
    console.error("  CASE ERROR:", err?.message || err, err?.cause ? `cause: ${err.cause}` : "");
  } finally {
    await delay(1500);
    await logger.stop();
  }
  const got = events.slice(startIdx);
  console.log(`  socket events (${got.length}):`);
  for (const e of got.slice(0, 20)) {
    console.log("   ", e.ts, JSON.stringify(e.raw));
  }
  summarizeLog(logFile);
}

async function main() {
  const voiceId = getExactVoiceId();
  if (!voiceId) {
    console.error("No MacOSATDriverServer voice found in AVSpeechSynthesisVoice.speechVoices()");
    process.exit(1);
  }
  console.log("Using exact VOICE_ID:", voiceId);

  const { server, events } = await startSocketServer();

  try {
    // Case 0: say sanity check
    await runCase("case0-say-probe", events, async () => {
      console.log("  say:", run("say", ["-v", "MacOSATDriverServerExtensionVoice", "case 0 say probe"]));
    });

    // Case 1: Bocoup baseline (NO Guidepup portable prefs)
    await runCase("case1-bocoup-baseline", events, async () => {
      try {
        unmountGuidepupPreferences();
      } catch {}
      console.log(
        "  defaults write:",
        run("defaults", [
          "write",
          "com.apple.Accessibility",
          "SpeechVoiceIdentifierForLanguage",
          `{2 = {en = "${voiceId}";};}`,
        ]),
      );
      run("killall", ["cfprefsd"]);
      await delay(500);
      console.log(
        "  Accessibility read:",
        run("defaults", ["read", "com.apple.Accessibility", "SpeechVoiceIdentifierForLanguage"]),
      );
      await terminateVoiceOverProcess();
      await waitForNotRunning();
      await startVO();
      await delay(2000);
      console.log("  VO output:", speakWithVoiceOver("hello from case 1 bocoup baseline"));
      await delay(2000);
      console.log("  VO last phrase:", run("/usr/bin/osascript", ["-e", 'tell application "VoiceOver" to return content of last phrase']));
      await terminateVoiceOverProcess();
      await waitForNotRunning();
    });

    // Case 2: Guidepup portable prefs with SCRVoiceIdentifier ONLY (no Accessibility key)
    await runCase("case2-guidepup-scr-only", events, async () => {
      run("defaults", ["delete", "com.apple.Accessibility", "SpeechVoiceIdentifierForLanguage"]);
      run("killall", ["cfprefsd"]);
      await delay(500);
      await voiceOver.start({
        settings: {
          [SCR_VOICE_KEY]: voiceId,
        },
      });
      console.log("  getSetting:", voiceOver.getSetting(SCR_VOICE_KEY));
      console.log("  VO output:", speakWithVoiceOver("hello from case 2 scr only"));
      await delay(1500);
      await voiceOver.next();
      console.log("  spokenPhraseLog:", await voiceOver.spokenPhraseLog());
      await voiceOver.stop();
    });

    // Case 3: Guidepup portable prefs with BOTH SCRVoiceIdentifier AND Accessibility key
    await runCase("case3-guidepup-both", events, async () => {
      run("defaults", [
        "write",
        "com.apple.Accessibility",
        "SpeechVoiceIdentifierForLanguage",
        `{2 = {en = "${voiceId}";};}`,
      ]);
      run("killall", ["cfprefsd"]);
      await delay(500);
      await voiceOver.start({
        settings: {
          [SCR_VOICE_KEY]: voiceId,
        },
      });
      console.log("  getSetting:", voiceOver.getSetting(SCR_VOICE_KEY));
      console.log("  VO output:", speakWithVoiceOver("hello from case 3 both"));
      await delay(1500);
      await voiceOver.next();
      console.log("  spokenPhraseLog:", await voiceOver.spokenPhraseLog());
      await voiceOver.stop();
    });

    // Case 4: Guidepup portable prefs with SCRVoiceIdentifier REMOVED + Accessibility key set
    await runCase("case4-guidepup-removed-scr-plus-accessibility", events, async () => {
      run("defaults", [
        "write",
        "com.apple.Accessibility",
        "SpeechVoiceIdentifierForLanguage",
        `{2 = {en = "${voiceId}";};}`,
      ]);
      await terminateVoiceOverProcess();
      await waitForNotRunning();
      mountGuidepupPreferences();
      console.log("  plutil remove SCRVoiceIdentifier:", run("plutil", ["-remove", SCR_VOICE_KEY, DEFAULT_PLIST]));
      console.log("  plutil remove SCRCustom:", run("plutil", ["-remove", SCR_CUSTOM_KEY, DEFAULT_PLIST]));
      run("killall", ["cfprefsd"]);
      await delay(500);
      await startVO();
      await delay(2000);
      console.log("  VO output:", speakWithVoiceOver("hello from case 4 removed scr"));
      await delay(2000);
      console.log("  VO last phrase:", run("/usr/bin/osascript", ["-e", 'tell application "VoiceOver" to return content of last phrase']));
      await terminateVoiceOverProcess();
      await waitForNotRunning();
      try {
        unmountGuidepupPreferences();
      } catch {}
    });

    // Case 5: Accessibility key with en-US + default + voiceId, NO portable prefs
    await runCase("case5-bocoup-en-US-and-domain-check", events, async () => {
      run("defaults", [
        "write",
        "com.apple.Accessibility",
        "SpeechVoiceIdentifierForLanguage",
        `{2 = {en = "${voiceId}"; "en-US" = "${voiceId}";}; 1 = {en = "${voiceId}"; "en-US" = "${voiceId}";};}`,
      ]);
      run("killall", ["cfprefsd"]);
      await delay(500);
      await terminateVoiceOverProcess();
      await waitForNotRunning();
      await startVO();
      await delay(2000);
      console.log("  VO output:", speakWithVoiceOver("hello from case 5 en-US"));
      await delay(2000);
      console.log("  VO last phrase:", run("/usr/bin/osascript", ["-e", 'tell application "VoiceOver" to return content of last phrase']));
      await terminateVoiceOverProcess();
      await waitForNotRunning();
    });
  } finally {
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

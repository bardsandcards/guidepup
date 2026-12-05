import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { voiceOver } = require("../lib/index.js");
const {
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
const SCR_VOICE_DEFAULT =
  "SCRCategories_SCRCategorySystemWide_SCRSpeechLanguages_default_SCRSpeechComponentSettings_SCRVoiceIdentifier";
const SCR_VOICE_EN =
  "SCRCategories_SCRCategorySystemWide_SCRSpeechLanguages_en_SCRSpeechComponentSettings_SCRVoiceIdentifier";
const SCR_VOICE_EN_US =
  "SCRCategories_SCRCategorySystemWide_SCRSpeechLanguages_en-US_SCRSpeechComponentSettings_SCRVoiceIdentifier";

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
    '(subsystem == "com.apple.Accessibility" AND (category == "TTSSpeechQueue" OR category == "CoreSynthesizer" OR category == "AXTTSCommon"))',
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
        /Run Item =>|Utterance \[|Migrating|bocoup|MacOSATDriver|synthesiz|error|fallback|MauiAUSP/i.test(
          l,
        ),
    );
  console.log(`  key log lines (${lines.length} total, showing up to 25):`);
  for (const l of lines.slice(0, 25)) {
    console.log("   ", l.slice(0, 240));
  }
}

function speakWithVoiceOver(text) {
  return run("/usr/bin/osascript", ["-e", `tell application "VoiceOver" to output "${text}"`], {
    timeout: 10000,
  });
}

async function runCase(name, events, fn) {
  console.log(`\n==================== ${name} ====================`);
  const startIdx = events.length;
  const logFile = `/tmp/vo-probe-${name.replace(/[^a-z0-9]+/gi, "-")}.log`;
  const logger = startLogStream(logFile);
  await delay(800);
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
    // Case 0: Direct SCRSpeechSynthesizer test (same ObjC class VoiceOver uses!)
    await runCase("case0-direct-SCRSpeechSynthesizer", events, async () => {
      const swiftCode = `
import Foundation
import ObjectiveC
dlopen("/System/Library/PrivateFrameworks/ScreenReader.framework/ScreenReader", RTLD_NOW)
dlopen("/System/Library/PrivateFrameworks/TextToSpeech.framework/TextToSpeech", RTLD_NOW)
let vid = "${voiceId}"
let scrCls = NSClassFromString("SCRSpeechSynthesizer") as! NSObject.Type
if let voices = scrCls.perform(NSSelectorFromString("availableVoices"))?.takeUnretainedValue() as? [String] {
  print("SCRSpeechSynthesizer.availableVoices has bocoup:", voices.filter { $0.contains("bocoup") || $0.contains("MacOSATDriver") })
}
let ttsCls = NSClassFromString("TTSSpeechSynthesizer") as! NSObject.Type
let ttsVoice = ttsCls.perform(NSSelectorFromString("voiceForIdentifier:"), with: vid)?.takeUnretainedValue()
print("TTSSpeechSynthesizer.voiceForIdentifier:", ttsVoice as Any)

let alloc = scrCls.perform(NSSelectorFromString("alloc"))!.takeUnretainedValue() as! NSObject
let synth = alloc.perform(NSSelectorFromString("initWithVoice:"), with: vid)!.takeUnretainedValue() as! NSObject
print("SCRSpeechSynthesizer voice:", synth.perform(NSSelectorFromString("voice"))?.takeUnretainedValue() as Any)
_ = synth.perform(NSSelectorFromString("startSpeakingString:"), with: "hello from direct SCRSpeechSynthesizer")
RunLoop.current.run(until: Date(timeIntervalSinceNow: 2.5))
`;
      console.log(run("swift", ["-e", swiftCode], { timeout: 20000 }));
    });

    // Case 1: Set via AXSettings.setSpeechVoiceIdentifier:forLanguage:sourceKey: (sourceKey = "1" = VoiceOver!)
    await runCase("case1-AXSettings-sourceKey-1-no-portable", events, async () => {
      try {
        unmountGuidepupPreferences();
      } catch {}
      const swiftCode = `
import Foundation
import ObjectiveC
dlopen("/System/Library/PrivateFrameworks/AccessibilityUtilities.framework/AccessibilityUtilities", RTLD_NOW)
dlopen("/System/Library/PrivateFrameworks/TextToSpeech.framework/TextToSpeech", RTLD_NOW)
let axCls = NSClassFromString("AXSettings") as! NSObject.Type
let ax = axCls.perform(NSSelectorFromString("sharedInstance"))!.takeUnretainedValue() as! NSObject
typealias SetVoiceFn = @convention(c) (AnyObject, Selector, NSString, NSString, NSString) -> Void
let sel = NSSelectorFromString("setSpeechVoiceIdentifier:forLanguage:sourceKey:")
let imp = ax.method(for: sel)!
let fn = unsafeBitCast(imp, to: SetVoiceFn.self)
fn(ax, sel, "${voiceId}" as NSString, "en-US" as NSString, "1" as NSString)
fn(ax, sel, "${voiceId}" as NSString, "en" as NSString, "1" as NSString)
print("AXSettings selectedSpeechVoiceIdentifiersForSourceKey(1):", ax.perform(NSSelectorFromString("selectedSpeechVoiceIdentifiersForSourceKey:"), with: "1")?.takeUnretainedValue() as Any)
`;
      console.log(run("swift", ["-e", swiftCode], { timeout: 15000 }));
      console.log(
        "  Accessibility SpeechVoiceIdentifierForLanguage:\n",
        run("defaults", ["read", "com.apple.Accessibility", "SpeechVoiceIdentifierForLanguage"]),
      );
      console.log(
        "  SpeakSelection VoiceOverDefaultVoiceSelections:\n",
        run("defaults", ["read", "com.apple.SpeakSelection", "VoiceOverDefaultVoiceSelections"]),
      );

      await terminateVoiceOverProcess();
      await waitForNotRunning();
      await startVO({ timeout: 20000 });
      await delay(1500);
      console.log("  VO output:", speakWithVoiceOver("hello from case 1 AXSettings source 1"));
      await delay(2000);
      await terminateVoiceOverProcess();
      await waitForNotRunning();
    });

    // Case 2: Guidepup voiceOver.start() WITH AXSettings sourceKey=1 already set AND SCRVoiceIdentifier set
    await runCase("case2-guidepup-plus-AXSettings-sourceKey-1", events, async () => {
      await voiceOver.start({
        timeout: 20000,
        settings: {
          [SCR_VOICE_DEFAULT]: voiceId,
          [SCR_VOICE_EN]: voiceId,
          [SCR_VOICE_EN_US]: voiceId,
        },
      });
      console.log("  VO output:", speakWithVoiceOver("hello from case 2 guidepup plus AXSettings"));
      await delay(1500);
      await voiceOver.next();
      console.log("  spokenPhraseLog:", await voiceOver.spokenPhraseLog());
      await voiceOver.stop();
    });

    // Case 3: Guidepup voiceOver.start() with AXSettings CLEARED, ONLY SCRVoiceIdentifier (default + en + en-US)
    await runCase("case3-guidepup-scr-all-keys-only", events, async () => {
      run("defaults", ["delete", "com.apple.Accessibility", "SpeechVoiceIdentifierForLanguage"]);
      run("defaults", ["delete", "com.apple.SpeakSelection", "VoiceOverDefaultVoiceSelections"]);
      await voiceOver.start({
        timeout: 20000,
        settings: {
          [SCR_VOICE_DEFAULT]: voiceId,
          [SCR_VOICE_EN]: voiceId,
          [SCR_VOICE_EN_US]: voiceId,
        },
      });
      console.log("  VO output:", speakWithVoiceOver("hello from case 3 scr all keys only"));
      await delay(1500);
      await voiceOver.next();
      console.log("  spokenPhraseLog:", await voiceOver.spokenPhraseLog());
      await voiceOver.stop();
    });

    // Case 4: Guidepup voiceOver.start() with AXSettings sourceKey=1 set, NO SCRVoiceIdentifier override (default daniel.premium in DMG)
    await runCase("case4-guidepup-default-dmg-plus-AXSettings-sourceKey-1", events, async () => {
      const swiftCode = `
import Foundation
import ObjectiveC
dlopen("/System/Library/PrivateFrameworks/AccessibilityUtilities.framework/AccessibilityUtilities", RTLD_NOW)
dlopen("/System/Library/PrivateFrameworks/TextToSpeech.framework/TextToSpeech", RTLD_NOW)
let axCls = NSClassFromString("AXSettings") as! NSObject.Type
let ax = axCls.perform(NSSelectorFromString("sharedInstance"))!.takeUnretainedValue() as! NSObject
typealias SetVoiceFn = @convention(c) (AnyObject, Selector, NSString, NSString, NSString) -> Void
let sel = NSSelectorFromString("setSpeechVoiceIdentifier:forLanguage:sourceKey:")
let fn = unsafeBitCast(ax.method(for: sel)!, to: SetVoiceFn.self)
fn(ax, sel, "${voiceId}" as NSString, "en-US" as NSString, "1" as NSString)
fn(ax, sel, "${voiceId}" as NSString, "en" as NSString, "1" as NSString)
`;
      run("swift", ["-e", swiftCode], { timeout: 15000 });
      await voiceOver.start({ timeout: 20000 });
      console.log("  VO output:", speakWithVoiceOver("hello from case 4 default dmg plus AXSettings"));
      await delay(1500);
      await voiceOver.next();
      console.log("  spokenPhraseLog:", await voiceOver.spokenPhraseLog());
      await voiceOver.stop();
    });
  } finally {
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

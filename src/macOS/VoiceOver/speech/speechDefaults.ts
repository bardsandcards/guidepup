import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import type { Socket } from "node:net";
import { SPEECH_VOICE_IDENTIFIER } from "./constants";

const DEFAULTS = "/usr/bin/defaults";

const VOICE = `<dict><key>_type</key><string>Speech.VoiceSelection</string><key>_version</key><integer>0</integer><key>boundLanguage</key><string>en</string><key>voiceId</key><string>${SPEECH_VOICE_IDENTIFIER}</string></dict>`;

const SPEECH_DEFAULTS = [
  {
    domain: "com.apple.SpeakSelection",
    key: "VoiceOverDefaultVoiceSelections",
    value: [
      `<array><string>en</string>${VOICE}<string>en-US</string>${VOICE}</array>`,
    ],
  },
  {
    // Otherwise VoiceOver reads other languages with Apple's voices, which
    // never reach the speech stream.
    domain: "com.apple.VoiceOverTouch",
    key: "VoiceOverLanguageDetectionEnabled",
    value: ["-bool", "false"],
  },
];

// Waits for its input to close, then puts back each domain, key and value. An
// empty value means there wasn't one.
const RESTORE_SCRIPT = `
cat > /dev/null
while [ $# -gt 0 ]; do
  if [ -n "$3" ]; then
    ${DEFAULTS} write "$1" "$2" "$3"
  else
    ${DEFAULTS} delete "$1" "$2"
  fi
  shift 3
done
`;

let plist;

function readDefault(domain: string, key: string): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  plist ??= require("plist");

  const xml = execFileSync(DEFAULTS, ["export", domain, "-"], {
    encoding: "utf-8",
  });
  const value = plist.parse(xml)[key];

  return value === undefined ? "" : plist.build(value);
}

/**
 * Have VoiceOver speak everything with the Guidepup voice.
 *
 * The Guidepup voice is silent, so the user's own settings are put back by a
 * separate process, which also does so if this one is killed.
 *
 * @returns {Function} Puts the user's own settings back.
 */
export function applySpeechDefaults(): () => Promise<void> {
  let previous = SPEECH_DEFAULTS.map(({ domain, key }) => [
    domain,
    key,
    readDefault(domain, key),
  ]);

  if (previous.flat().join().includes(SPEECH_VOICE_IDENTIFIER)) {
    // Left over from a run cut short by the machine going down.
    previous = SPEECH_DEFAULTS.map(({ domain, key }) => [domain, key, ""]);
  }

  // Detached so that Ctrl+C doesn't stop it too.
  const restorer = spawn(
    "/bin/sh",
    ["-c", RESTORE_SCRIPT, "sh", ...previous.flat()],
    { detached: true, stdio: ["pipe", "ignore", "ignore"] },
  );

  const restored = once(restorer, "exit");

  // Let Node exit without waiting for it.
  restorer.unref();
  (restorer.stdin as Socket).unref();

  for (const { domain, key, value } of SPEECH_DEFAULTS) {
    execFileSync(DEFAULTS, ["write", domain, key, ...value]);
  }

  return async () => {
    restorer.ref();
    restorer.stdin.end();

    await restored;
  };
}

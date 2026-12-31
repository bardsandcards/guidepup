import { SPEECH_EXTENSION_IDENTIFIER, SPEECH_VOICE_NAME } from "./constants";
import { base } from "../../../debug";
import { ERR_VOICE_OVER_SPEECH_REGISTER } from "../../errors";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { waitForCondition } from "../../../waitForCondition";

const debug = base.extend("registerSpeechApp");

const LSREGISTER =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

const PLUGINKIT = "/usr/bin/pluginkit";

function isRegistered(extensionPath: string): boolean {
  return execFileSync(
    PLUGINKIT,
    [
      "-m",
      "-v",
      "-p",
      "com.apple.AudioUnit",
      "-i",
      SPEECH_EXTENSION_IDENTIFIER,
    ],
    { encoding: "utf-8" },
  ).includes(extensionPath);
}

function isVoiceAvailable(): boolean {
  return execFileSync("/usr/bin/say", ["-v", "?"], {
    encoding: "utf-8",
  }).includes(SPEECH_VOICE_NAME);
}

/**
 * Make the Guidepup voice available to VoiceOver.
 */
export async function registerSpeechApp(appPath: string): Promise<void> {
  const extensionPath = join(
    appPath,
    "Contents",
    "PlugIns",
    "GuidepupSpeechExtension.appex",
  );

  if (isRegistered(extensionPath)) {
    return;
  }

  debug("registering", appPath);

  try {
    execFileSync(LSREGISTER, ["-f", "-R", "-trusted", appPath]);
    execFileSync(PLUGINKIT, ["-a", extensionPath]);
    execFileSync(PLUGINKIT, ["-e", "use", "-i", SPEECH_EXTENSION_IDENTIFIER]);
    execFileSync(join(appPath, "Contents", "MacOS", "GuidepupSpeech"), [
      "--register",
    ]);
  } catch (cause) {
    throw new Error(ERR_VOICE_OVER_SPEECH_REGISTER, { cause });
  }

  await waitForCondition(isVoiceAvailable, {
    pollInterval: 250,
    pollTimeout: 30_000,
    timeoutErrorMessage: ERR_VOICE_OVER_SPEECH_REGISTER,
  });

  debug("registered");
}

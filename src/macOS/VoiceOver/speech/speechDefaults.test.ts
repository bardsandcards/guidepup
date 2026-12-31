import { execFileSync, spawn } from "node:child_process";
import { applySpeechDefaults } from "./speechDefaults";
import { EventEmitter } from "node:events";
import { SPEECH_VOICE_IDENTIFIER } from "./constants";

jest.mock("node:child_process", () => ({
  execFileSync: jest.fn(),
  spawn: jest.fn(),
}));
jest.mock("plist", () => ({
  build: JSON.stringify,
  parse: JSON.parse,
}));

const voicesKey = [
  "com.apple.SpeakSelection",
  "VoiceOverDefaultVoiceSelections",
];
const languageKey = [
  "com.apple.VoiceOverTouch",
  "VoiceOverLanguageDetectionEnabled",
];

function mockDefaults(defaults: Record<string, object>) {
  jest
    .mocked(execFileSync)
    .mockImplementation((_, [command, domain]) =>
      command === "export" ? JSON.stringify({ ...defaults[domain] }) : "",
    );
}

describe("applySpeechDefaults", () => {
  let restorerStub;

  beforeEach(() => {
    jest.resetAllMocks();

    restorerStub = Object.assign(new EventEmitter(), {
      ref: jest.fn(),
      stdin: { end: jest.fn(), unref: jest.fn() },
      unref: jest.fn(),
    });
    jest.mocked(spawn).mockReturnValue(restorerStub);
  });

  const restoredValues = () => jest.mocked(spawn).mock.calls[0][1].slice(3);

  it("should have VoiceOver use the Guidepup voice", () => {
    mockDefaults({});
    applySpeechDefaults();

    expect(execFileSync).toHaveBeenCalledWith("/usr/bin/defaults", [
      "write",
      ...voicesKey,
      expect.stringContaining(SPEECH_VOICE_IDENTIFIER),
    ]);
    expect(execFileSync).toHaveBeenCalledWith("/usr/bin/defaults", [
      "write",
      ...languageKey,
      "-bool",
      "false",
    ]);
  });

  it("should be ready to put the user's own settings back before changing them", () => {
    mockDefaults({ [languageKey[0]]: { [languageKey[1]]: true } });
    jest.mocked(spawn).mockImplementation(() => {
      expect(execFileSync).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.arrayContaining(["write"]),
      );

      return restorerStub;
    });
    applySpeechDefaults();

    expect(restoredValues()).toEqual([
      ...voicesKey,
      "",
      ...languageKey,
      JSON.stringify(true),
    ]);
  });

  it("should not treat settings left over from an earlier run as the user's own", () => {
    mockDefaults({
      [voicesKey[0]]: { [voicesKey[1]]: ["en", SPEECH_VOICE_IDENTIFIER] },
      [languageKey[0]]: { [languageKey[1]]: false },
    });
    applySpeechDefaults();

    expect(restoredValues()).toEqual([...voicesKey, "", ...languageKey, ""]);
  });

  it("should put the user's own settings back when asked", async () => {
    mockDefaults({});
    restorerStub.stdin.end.mockImplementation(() => restorerStub.emit("exit"));

    const restore = applySpeechDefaults();

    expect(restorerStub.stdin.end).not.toHaveBeenCalled();

    await restore();

    expect(restorerStub.stdin.end).toHaveBeenCalled();
  });
});

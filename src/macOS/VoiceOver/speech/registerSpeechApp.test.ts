import { ERR_VOICE_OVER_SPEECH_REGISTER } from "../../errors";
import { execFileSync } from "node:child_process";
import { registerSpeechApp } from "./registerSpeechApp";
import { SPEECH_VOICE_NAME } from "./constants";
import { waitForCondition } from "../../../waitForCondition";

jest.mock("node:child_process", () => ({
  execFileSync: jest.fn(),
}));
jest.mock("../../../waitForCondition", () => ({
  waitForCondition: jest.fn(),
}));

const appPathDummy = "/test/GuidepupSpeech.app";
const extensionPathDummy = `${appPathDummy}/Contents/PlugIns/GuidepupSpeechExtension.appex`;
const registerCommand = [
  `${appPathDummy}/Contents/MacOS/GuidepupSpeech`,
  ["--register"],
];

describe("registerSpeechApp", () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  describe("when the app is already registered", () => {
    it("should not register it again", async () => {
      jest.mocked(execFileSync).mockReturnValue(extensionPathDummy);

      await registerSpeechApp(appPathDummy);

      expect(execFileSync).not.toHaveBeenCalledWith(...registerCommand);
    });
  });

  describe("when the app is not registered", () => {
    beforeEach(() => {
      jest.mocked(execFileSync).mockReturnValue("");
    });

    it("should register it", async () => {
      await registerSpeechApp(appPathDummy);

      expect(execFileSync).toHaveBeenCalledWith(...registerCommand);
    });

    it("should wait until macOS lists the voice", async () => {
      await registerSpeechApp(appPathDummy);

      const [condition] = jest.mocked(waitForCondition).mock.calls[0];

      expect(condition()).toBe(false);

      jest.mocked(execFileSync).mockReturnValue(SPEECH_VOICE_NAME);

      expect(condition()).toBe(true);
    });

    it("should throw if registering fails", async () => {
      const mockError = new Error("test-error");

      jest
        .mocked(execFileSync)
        .mockReturnValueOnce("")
        .mockImplementationOnce(() => {
          throw mockError;
        });

      await expect(registerSpeechApp(appPathDummy)).rejects.toMatchObject({
        message: ERR_VOICE_OVER_SPEECH_REGISTER,
        cause: mockError,
      });
    });
  });
});

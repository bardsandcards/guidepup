import { SPEECH, SpeechStream } from "./SpeechStream";
import { ERR_VOICE_OVER_SPEECH_STREAM } from "../../errors";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { SPEECH_READY_TIMEOUT } from "./constants";

jest.mock("node:child_process", () => ({
  spawn: jest.fn(),
}));

const mockError = new Error("test-error");

describe("SpeechStream", () => {
  let listenerStub;
  let speechStream: SpeechStream;
  let started: Promise<void>;

  const send = (event: object) =>
    listenerStub.stdout.write(`${JSON.stringify(event)}\n`);

  beforeEach(() => {
    jest.resetAllMocks();
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] });

    listenerStub = Object.assign(new EventEmitter(), {
      kill: jest.fn(),
      stdout: Object.assign(new PassThrough(), { unref: jest.fn() }),
      unref: jest.fn(),
    });
    jest.mocked(spawn).mockReturnValue(listenerStub);

    speechStream = new SpeechStream();
    started = speechStream.start("/test/GuidepupSpeech.app");
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("should emit each phrase once ready", async () => {
    send({ type: "ready" });
    await started;

    const phrase = new Promise((resolve) => speechStream.once(SPEECH, resolve));

    send({ type: "other" });
    send({ type: "speech", text: "test-phrase" });

    await expect(phrase).resolves.toBe("test-phrase");
  });

  it("should stop the listener", async () => {
    send({ type: "ready" });
    await started;

    speechStream.stop();
    speechStream.stop();

    expect(listenerStub.kill).toHaveBeenCalledTimes(1);
  });

  it.each`
    description             | fail                                                        | cause
    ${"cannot be run"}      | ${() => listenerStub.emit("error", mockError)}              | ${mockError}
    ${"exits early"}        | ${() => listenerStub.emit("exit")}                          | ${undefined}
    ${"is not ready in time"} | ${() => jest.advanceTimersByTime(SPEECH_READY_TIMEOUT)} | ${undefined}
  `("should throw if the listener $description", async ({ fail, cause }) => {
    fail();

    await expect(started).rejects.toMatchObject({
      message: ERR_VOICE_OVER_SPEECH_STREAM,
      cause,
    });
  });
});

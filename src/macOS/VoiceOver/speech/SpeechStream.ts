import { type ChildProcess, spawn } from "node:child_process";
import { base } from "../../../debug";
import { cleanSpokenPhrase } from "../cleanSpokenPhrase";
import { createInterface } from "node:readline";
import { ERR_VOICE_OVER_SPEECH_STREAM } from "../../errors";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import type { Socket } from "node:net";
import { SPEECH_READY_TIMEOUT } from "./constants";

const debug = base.extend("SpeechStream");

export const SPEECH = "speech";

/**
 * Emits each phrase VoiceOver sends to the Guidepup voice.
 */
export class SpeechStream extends EventEmitter {
  #listener: ChildProcess | null = null;

  /**
   * Resolves once phrases can be received.
   */
  async start(appPath: string): Promise<void> {
    const listener = spawn(
      join(appPath, "Contents", "MacOS", "GuidepupSpeech"),
      ["--listen"],
      { stdio: ["ignore", "pipe", "ignore"] },
    );

    this.#listener = listener;

    // Let Node exit, which stops VoiceOver, if `stop()` is never called.
    listener.unref();
    (listener.stdout as Socket).unref();

    await new Promise<void>((resolve, reject) => {
      const fail = (cause?: unknown) => {
        clearTimeout(timeoutId);
        reject(new Error(ERR_VOICE_OVER_SPEECH_STREAM, { cause }));
      };

      const timeoutId = setTimeout(fail, SPEECH_READY_TIMEOUT);

      listener.once("error", fail);
      listener.once("exit", () => fail());

      createInterface({ input: listener.stdout }).on("line", (line) => {
        const event = JSON.parse(line);

        if (event.type === "ready") {
          clearTimeout(timeoutId);
          resolve();
        } else if (event.type === "speech") {
          const phrase = cleanSpokenPhrase(event.text);

          debug("speech", phrase);
          this.emit(SPEECH, phrase);
        }
      });
    });
  }

  stop(): void {
    this.#listener?.kill();
    this.#listener = null;
  }
}

import {
  APPROX_WORDS_PER_SECOND,
  ITEM_TEXT_POLL_INTERVAL,
  ITEM_TEXT_RETRY_COUNT,
  MAX_SPOKEN_PHRASES_POLL_COUNT,
  SPOKEN_PHRASES_POLL_INTERVAL,
  SPOKEN_PHRASES_RETRY_COUNT,
} from "./constants";
import { SPEECH, type SpeechStream } from "./speech/SpeechStream";
import { base } from "../../debug";
import type { Capture } from "../../Capture";
import { cleanSpokenPhrase } from "./cleanSpokenPhrase";
import { CommandOptions } from "../../CommandOptions";
import { DEFAULT_CAPTURE } from "../../constants";
import { ERR_VOICE_OVER_NOT_RUNNING } from "../errors";
import { itemText as getItemText } from "./itemText";
import { lastSpokenPhrase } from "./lastSpokenPhrase";
import { SPEECH_DEBOUNCE_TIMEOUT } from "./speech/constants";

const debug = base.extend("VoiceOverClient");

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function countApproxWords(str) {
  return str.trim().split(/\s+/).length;
}

interface QueueAction {
  action: () => Promise<unknown>;
  options?: Pick<CommandOptions, "capture">;
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

export class VoiceOverClient {
  #inFlight: Promise<unknown> | null = null;
  #queue: QueueAction[] = [];
  #stopped = false;
  #capture: CommandOptions["capture"];
  #itemTextLogStore: string[] = [];
  #spokenPhraseLogStore: string[] = [];
  // The last phrase itself, as a log entry joins all the phrases of a capture.
  // Clearing the log keeps it.
  #previousSpokenPhrase = "";
  #speechStream: SpeechStream | null;

  constructor(
    options?: Pick<CommandOptions, "capture">,
    speechStream: SpeechStream | null = null,
  ) {
    this.#capture = options?.capture ?? DEFAULT_CAPTURE;
    this.#speechStream = speechStream;
  }

  /**
   * Stop VoiceOver action execution.
   */
  async stop(): Promise<void> {
    debug("stopping");
    this.#stopped = true;

    await this.#waitForAllActions();
    debug("stopped");
  }

  /**
   * Get the text of the item in the VoiceOver cursor.
   *
   * @returns {Promise<string>} The item's text.
   */
  async itemText(): Promise<string> {
    return (await this.itemTextLog()).at(-1) ?? "";
  }

  /**
   * Get the last spoken phrase.
   *
   * @returns {Promise<string>} The last spoken phrase.
   */
  async lastSpokenPhrase(): Promise<string> {
    return (await this.spokenPhraseLog()).at(-1) ?? "";
  }

  /**
   * Get the item text log.
   *
   * @returns {Promise<string[]>} The item text log.
   */
  async itemTextLog(): Promise<string[]> {
    await this.#waitForAllActions();

    return this.#itemTextLogStore;
  }

  /**
   * Clear the item text log.
   */
  async clearItemTextLog(): Promise<void> {
    await this.#waitForAllActions();

    this.#itemTextLogStore = [];
  }

  /**
   * Get the spoken phrase log.
   *
   * @returns {Promise<string[]>} The spoken phrase log.
   */
  async spokenPhraseLog(): Promise<string[]> {
    await this.#waitForAllActions();

    return this.#spokenPhraseLogStore;
  }

  /**
   * Clear the spoken phrase log.
   */
  async clearSpokenPhraseLog(): Promise<void> {
    await this.#waitForAllActions();

    this.#spokenPhraseLogStore = [];
  }

  /**
   * Enqueues an action and captures the logs for the performed action until
   * they stabilize. Actions are executed serially in the order they are
   * enqueued. Returns a promise that resolves with the action's result.
   *
   * @param {() => Promise<T>} action The action to enqueue and execute.
   * @param {object} options Additional options.
   * @returns {Promise<T>} Promise that resolves with the action's result.
   */
  async enqueueAndTap<T>(
    action: () => Promise<T>,
    options?: Pick<CommandOptions, "capture">,
  ): Promise<Capture<T>> {
    if (this.#stopped) {
      throw new Error(ERR_VOICE_OVER_NOT_RUNNING);
    }

    debug("enqueuing action");

    let resolve, reject;

    const promise = new Promise<Capture<T>>((_resolve, _reject) => {
      resolve = _resolve;
      reject = _reject;
    });

    this.#queue.push({ action, options, promise, resolve, reject });
    this.#processQueue();

    return promise;
  }

  async #waitForAllActions(): Promise<void> {
    const allPromises = this.#queue.map(({ promise }) => promise);

    if (this.#inFlight) {
      allPromises.push(this.#inFlight);
    }

    await Promise.allSettled(allPromises);
  }

  async #processQueue() {
    if (this.#inFlight || this.#queue.length === 0) {
      return;
    }

    debug("processing next queued action");

    const { action, options, resolve, reject, promise } = this.#queue.shift()!;
    this.#inFlight = promise;

    try {
      if (this.#stopped) {
        throw new Error(ERR_VOICE_OVER_NOT_RUNNING);
      }

      const capture = options?.capture ?? this.#capture;
      const speech =
        capture && this.#speechStream
          ? this.#listenForSpokenPhrases(this.#speechStream, capture)
          : null;

      debug("executing action");
      const result = await action().catch((error) => {
        speech?.stop();

        throw error;
      });
      debug("action completed");

      let itemText: string;
      let spokenPhrase: string;

      if (capture) {
        debug("executing polling for item text and spoken phrases");

        [itemText, spokenPhrase] = await Promise.all([
          this.#pollForItemText(),
          speech ? speech.settled() : this.#pollForSpokenPhrases(options),
        ]);

        debug("polling for item text and spoken phrases completed");

        this.#itemTextLogStore.push(itemText);
        this.#spokenPhraseLogStore.push(spokenPhrase);
      }

      resolve({
        itemText: itemText ?? "",
        result,
        spokenPhrase: spokenPhrase ?? "",
      });
    } catch (error) {
      reject(error);
    } finally {
      this.#inFlight = null;
      this.#processQueue();
    }
  }

  /**
   * Collect the phrases spoken from now until they settle: after the first one
   * for "initial" capture, otherwise once no more arrive for a while.
   */
  #listenForSpokenPhrases(
    speechStream: SpeechStream,
    capture: CommandOptions["capture"],
  ) {
    const phrases: string[] = [];
    let onPhrase: () => void = () => {};

    const handler = (phrase: string) => {
      phrases.push(phrase);
      onPhrase();
    };

    const stop = () => {
      speechStream.off(SPEECH, handler);
    };

    speechStream.on(SPEECH, handler);

    const settled = async (): Promise<string> => {
      await new Promise<void>((resolve) => {
        let timeoutId = setTimeout(resolve, SPEECH_DEBOUNCE_TIMEOUT);

        onPhrase = () => {
          clearTimeout(timeoutId);

          if (capture === "initial") {
            resolve();
          } else {
            timeoutId = setTimeout(resolve, SPEECH_DEBOUNCE_TIMEOUT);
          }
        };

        if (phrases.length) {
          onPhrase();
        }
      });

      stop();

      return (capture === "initial" ? phrases.slice(0, 1) : phrases).join(". ");
    };

    return { settled, stop };
  }

  async #pollForItemText() {
    for (let i = 0; i < ITEM_TEXT_RETRY_COUNT; i++) {
      let rawItemText = "";

      try {
        rawItemText = await getItemText();
      } catch {
        // swallow
      }

      const itemText = cleanSpokenPhrase(rawItemText);

      if (itemText) {
        return itemText;
      }

      await delay(ITEM_TEXT_POLL_INTERVAL);
    }

    return "";
  }

  async #pollForSpokenPhrases(options?: Pick<CommandOptions, "capture">) {
    // Attempt to combat VO picking up previous spoken phrase even though we
    // should be confident the action has completed.
    await delay(SPOKEN_PHRASES_POLL_INTERVAL);

    const previousSpokenPhrase = this.#previousSpokenPhrase;

    debug(
      "Polling for spoken phrases; previous phrase=%o, capture=%s",
      previousSpokenPhrase,
      options?.capture ?? this.#capture,
    );

    const phrases = [];
    let stableCount = 0;
    let pollCount = 0;

    while (pollCount < MAX_SPOKEN_PHRASES_POLL_COUNT) {
      let rawLastSpokenPhrase = "";

      try {
        rawLastSpokenPhrase = await lastSpokenPhrase();
      } catch {
        debug("Poll %d: failed to retrieve last spoken phrase", pollCount);

        // swallow
      }

      const phrase = cleanSpokenPhrase(rawLastSpokenPhrase);

      let pollTimeout;

      if (!phrase) {
        debug(
          "Poll %d: no spoken phrase; retrying in %dms",
          pollCount,
          SPOKEN_PHRASES_POLL_INTERVAL,
        );

        // Error retrieving phrase
        pollTimeout = SPOKEN_PHRASES_POLL_INTERVAL;
      } else if (
        pollCount < SPOKEN_PHRASES_RETRY_COUNT / 2 &&
        phrase === previousSpokenPhrase
      ) {
        debug(
          "Poll %d: previous spoken phrase still present; retrying in %dms",
          pollCount,
          SPOKEN_PHRASES_POLL_INTERVAL,
        );

        // Cater for VO not picking up the new phrase immediately
        pollTimeout = SPOKEN_PHRASES_POLL_INTERVAL;
      } else if (phrase === phrases.at(-1)) {
        stableCount++;

        debug(
          "Poll %d: spoken phrase stable (%d/%d); retrying in %dms",
          pollCount,
          stableCount,
          SPOKEN_PHRASES_RETRY_COUNT,
          SPOKEN_PHRASES_POLL_INTERVAL,
        );

        pollTimeout = SPOKEN_PHRASES_POLL_INTERVAL;
      } else {
        const approxWords = countApproxWords(phrase);

        stableCount = 0;
        pollTimeout =
          (approxWords / APPROX_WORDS_PER_SECOND) * 1000 +
          SPOKEN_PHRASES_POLL_INTERVAL;

        phrases.push(phrase);

        debug(
          "Poll %d: new spoken phrase=%o; approxWords=%d; next poll in %dms",
          pollCount,
          phrase,
          approxWords,
          pollTimeout,
        );
      }

      if (stableCount >= SPOKEN_PHRASES_RETRY_COUNT) {
        debug(
          "Polling complete after %d polls: phrase stable for %d polls",
          pollCount + 1,
          stableCount,
        );

        break;
      }

      if ((options?.capture ?? this.#capture) === "initial") {
        debug(
          "Polling complete after %d polls: initial capture",
          pollCount + 1,
        );

        break;
      }

      await delay(pollTimeout);

      pollCount++;
    }

    if (pollCount >= MAX_SPOKEN_PHRASES_POLL_COUNT) {
      debug(
        "Polling stopped after reaching maximum poll count (%d)",
        MAX_SPOKEN_PHRASES_POLL_COUNT,
      );
    }

    this.#previousSpokenPhrase = phrases.at(-1) ?? "";

    const result = phrases.filter(Boolean).join(". ");

    debug("Polling result: %o", result);

    return result;
  }
}

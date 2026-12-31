export const SPEECH_EXTENSION_IDENTIFIER =
  "dev.guidepup.GuidepupSpeech.GuidepupSpeechExtension";
export const SPEECH_VOICE_NAME = "GuidepupSpeechExtensionVoice";
// macOS prefixes the voice's own identifier with the extension's.
export const SPEECH_VOICE_IDENTIFIER = `${SPEECH_EXTENSION_IDENTIFIER}.GuidepupSpeechExtension`;

export const SPEECH_READY_TIMEOUT = 5_000;
export const SPEECH_DEBOUNCE_TIMEOUT = 1_000;

// VoiceOver preferences for as long as the speech stream is in use.
export const SPEECH_SETTINGS = {
  SCRCategories_SCRCategorySystemWide_SCRSpeechLanguages_default_SCRSpeechComponentSettings_SCRVoiceIdentifier:
    SPEECH_VOICE_IDENTIFIER,
  // Soon enough to be captured with the phrase the hint belongs to, but not so
  // soon that it's captured with the next one instead.
  SCRContextualHelpDelayInSeconds: 0.5,
};

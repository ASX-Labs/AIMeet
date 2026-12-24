# Privacy Policy — AIMeet

**Last updated: October 27, 2026**

## Data Collection

AIMeet does **not** collect, store, or transmit any personal data to external servers operated by ASX Labs.

## What stays on your device

- All meeting transcripts (stored in `chrome.storage.local`)
- API keys (stored in `chrome.storage.local`)
- Meeting summaries, action items, and notes
- Extension settings

## Transcription

**Caption mode:** AIMeet reads live captions directly from your meeting platform's webpage. This data never leaves your browser except when you request an AI summary.

**Microphone mode:** Audio is processed locally by your browser's Web Speech API (Google's speech recognition service). Only recognized text (not raw audio) is stored by AIMeet.

## AI Summaries & Features

When you request a summary, follow-up email, or any AI-powered feature, the meeting transcript text is sent directly from your browser to your chosen AI provider (OpenAI, Anthropic, or Google). ASX Labs has no access to this communication.

## Permissions

- **storage**: Save meetings, settings, and transcripts locally
- **sidePanel**: Display the AIMeet panel
- **Content script on meeting pages**: Reads captions on supported meeting platforms
- **host_permissions (AI provider APIs)**: Send your requests to the AI provider you choose

## Contact

For questions: https://github.com/ASX-Labs/AIMeet/issues

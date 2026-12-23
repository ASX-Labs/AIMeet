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
- **activeTab / tabs**: Communicate with the active meeting tab for caption extraction
- **scripting**: Inject caption-reading content script on meeting platforms
- **sidePanel**: Display the AIMeet panel
- **host_permissions (meet.google.com, teams, zoom)**: Required to read captions from these platforms

## Contact

For questions: https://github.com/ASX-Labs/AIMeet/issues

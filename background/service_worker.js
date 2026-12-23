// ── In-memory session buffer ──────────────────────────────────────────────────
// Map: sessionId → { tabId, session, transcript[] }

const activeSessions = new Map();

// ── Storage ───────────────────────────────────────────────────────────────────

const SESSIONS_KEY = 'aimeet_sessions';
const MAX_SESSIONS = 200;

async function getSettings() {
  const d = await chrome.storage.local.get([
    'openaiKey', 'anthropicKey', 'geminiKey', 'defaultModel', 'language', 'maxTranscriptChars', 'autoStart'
  ]);
  return {
    openaiKey: d.openaiKey || '',
    anthropicKey: d.anthropicKey || '',
    geminiKey: d.geminiKey || '',
    defaultModel: d.defaultModel || 'gpt-4o-mini',
    language: d.language || 'en-US',
    maxTranscriptChars: parseInt(d.maxTranscriptChars || '12000'),
    autoStart: d.autoStart !== false
  };
}

async function saveSettings(s) {
  await chrome.storage.local.set(s);
}

async function getSessions() {
  const d = await chrome.storage.local.get(SESSIONS_KEY);
  return d[SESSIONS_KEY] || [];
}

async function saveSession(session) {
  const sessions = await getSessions();
  const idx = sessions.findIndex(s => s.id === session.id);
  if (idx >= 0) sessions[idx] = session;
  else sessions.unshift(session);
  if (sessions.length > MAX_SESSIONS) sessions.splice(MAX_SESSIONS);
  await chrome.storage.local.set({ [SESSIONS_KEY]: sessions });
}

async function deleteSession(id) {
  const sessions = await getSessions();
  await chrome.storage.local.set({ [SESSIONS_KEY]: sessions.filter(s => s.id !== id) });
}

async function updateSessionField(id, field, value) {
  const sessions = await getSessions();
  const s = sessions.find(s => s.id === id);
  if (s) {
    s[field] = value;
    await chrome.storage.local.set({ [SESSIONS_KEY]: sessions });
  }
}

async function searchSessions(query) {
  const sessions = await getSessions();
  if (!query.trim()) return sessions;
  const q = query.toLowerCase();
  return sessions.filter(s =>
    s.title.toLowerCase().includes(q) ||
    s.platform.toLowerCase().includes(q) ||
    (s.summary || '').toLowerCase().includes(q) ||
    s.transcript.some(e => e.text.toLowerCase().includes(q))
  );
}

// ── Broadcast to panel ────────────────────────────────────────────────────────

function broadcast(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}

// ── AI streaming ──────────────────────────────────────────────────────────────

function provider(model) {
  if (model.startsWith('claude')) return 'anthropic';
  if (model.startsWith('gemini')) return 'gemini';
  return 'openai';
}

async function callAI(settings, systemPrompt, userPrompt, streamId) {
  const p = provider(settings.defaultModel);
  if (p === 'anthropic') await streamAnthropic(settings, systemPrompt, userPrompt, streamId);
  else if (p === 'gemini') await streamGemini(settings, systemPrompt, userPrompt, streamId);
  else await streamOpenAI(settings, systemPrompt, userPrompt, streamId);
}

async function streamOpenAI(s, system, user, streamId) {
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${s.openaiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: s.defaultModel, stream: true,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }]
    })
  });
  if (!r.ok) { const e = await r.json().catch(() => ({})); broadcast({ type: 'AI_ERROR', streamId, error: e.error?.message || `HTTP ${r.status}` }); return; }
  const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
  while (true) {
    const { done, value } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n'); buf = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const d = line.slice(6).trim();
      if (d === '[DONE]') { broadcast({ type: 'AI_DONE', streamId }); return; }
      try { const j = JSON.parse(d); const chunk = j.choices?.[0]?.delta?.content; if (chunk) broadcast({ type: 'AI_CHUNK', streamId, chunk }); } catch (_) {}
    }
  }
  broadcast({ type: 'AI_DONE', streamId });
}

async function streamAnthropic(s, system, user, streamId) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': s.anthropicKey, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: s.defaultModel, max_tokens: 4096, stream: true, system, messages: [{ role: 'user', content: user }] })
  });
  if (!r.ok) { const e = await r.json().catch(() => ({})); broadcast({ type: 'AI_ERROR', streamId, error: e.error?.message || `HTTP ${r.status}` }); return; }
  const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
  while (true) {
    const { done, value } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n'); buf = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      try { const j = JSON.parse(line.slice(6)); if (j.type === 'content_block_delta') { const chunk = j.delta?.text; if (chunk) broadcast({ type: 'AI_CHUNK', streamId, chunk }); } else if (j.type === 'message_stop') { broadcast({ type: 'AI_DONE', streamId }); return; } } catch (_) {}
    }
  }
  broadcast({ type: 'AI_DONE', streamId });
}

async function streamGemini(s, system, user, streamId) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${s.defaultModel}:streamGenerateContent?key=${s.geminiKey}&alt=sse`;
  const r = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: user }] }] })
  });
  if (!r.ok) { const e = await r.json().catch(() => ({})); broadcast({ type: 'AI_ERROR', streamId, error: e.error?.message || `HTTP ${r.status}` }); return; }
  const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
  while (true) {
    const { done, value } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n'); buf = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      try { const j = JSON.parse(line.slice(6)); const chunk = j.candidates?.[0]?.content?.parts?.[0]?.text; if (chunk) broadcast({ type: 'AI_CHUNK', streamId, chunk }); } catch (_) {}
    }
  }
  broadcast({ type: 'AI_DONE', streamId });
}

// ── Transcript formatting ─────────────────────────────────────────────────────

function transcriptToText(transcript, maxChars = 12000) {
  return transcript
    .map(e => `[${formatTime(e.time)}] ${e.speaker}: ${e.text}`)
    .join('\n')
    .slice(0, maxChars);
}

function formatTime(ms) {
  const m = Math.floor(ms / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
}

// ── AI features ───────────────────────────────────────────────────────────────

async function generateSummary(session, settings, streamId) {
  const transcript = transcriptToText(session.transcript, settings.maxTranscriptChars);
  const system = `You are an expert meeting facilitator. Create concise, actionable meeting summaries.`;
  const user = `Create a comprehensive summary for this meeting.

Meeting: ${session.title}
Platform: ${session.platform}
Date: ${new Date(session.date).toLocaleString()}
Duration: ${formatTime(session.duration || 0)}

=== TRANSCRIPT ===
${transcript || '(No transcript available)'}

${session.notes ? `=== ATTENDEE NOTES ===\n${session.notes}` : ''}

Format:

## Meeting Summary

**Date:** ${new Date(session.date).toLocaleDateString()}
**Duration:** ${formatTime(session.duration || 0)}
**Platform:** ${session.platform}

### Key Discussion Points
- [main topic 1]
- [main topic 2]
- [main topic 3]

### Decisions Made
- [decision 1 with context]
- [decision 2]

### Action Items
| Task | Owner | Due |
|------|-------|-----|
| [task] | [person] | [date/ASAP] |

### Open Questions
- [unresolved question]

### Next Steps
[brief paragraph on what happens next]`;

  await callAI(settings, system, user, streamId);
}

async function extractActionItems(session, settings, streamId) {
  const transcript = transcriptToText(session.transcript, settings.maxTranscriptChars);
  const system = `You are an expert at identifying action items from meeting transcripts.`;
  const user = `Extract all action items from this meeting transcript. Be specific and include the owner and deadline when mentioned.

Meeting: ${session.title} (${new Date(session.date).toLocaleDateString()})

=== TRANSCRIPT ===
${transcript || '(No transcript)'}

Output a clean checklist:

## Action Items from ${session.title}

- [ ] **[Task description]** — Owner: [name or "Team"] | Due: [date or "ASAP"]
[repeat for each action item]

If no clear action items found, list any implied next steps.`;

  await callAI(settings, system, user, streamId);
}

async function generateFollowUp(session, settings, streamId) {
  const transcript = transcriptToText(session.transcript, Math.min(settings.maxTranscriptChars, 6000));
  const system = `You are a professional meeting facilitator who writes excellent follow-up emails.`;
  const user = `Write a professional follow-up email for this meeting.

Meeting: ${session.title}
Date: ${new Date(session.date).toLocaleString()}
Duration: ${formatTime(session.duration || 0)}

=== TRANSCRIPT ===
${transcript || '(No transcript)'}

Requirements:
- Professional but concise (under 250 words)
- Thank participants for their time
- Summarize key decisions (2-3 bullets)
- List action items with owners
- State next meeting / next steps
- Use [YOUR NAME] as sender placeholder
- Include a clear Subject line

Output the complete email.`;

  await callAI(settings, system, user, streamId);
}

async function askMeetings(question, sessions, settings, streamId) {
  const context = sessions.slice(0, 8).map(s => {
    const transcript = transcriptToText(s.transcript, 2000);
    return `### ${s.title} (${new Date(s.date).toLocaleDateString()})
Platform: ${s.platform}
${transcript || s.summary || '(no transcript)'}`;
  }).join('\n\n---\n\n');

  const system = `You are an intelligent meeting assistant. Answer questions based on the user's meeting history. Be specific and cite which meeting the information came from.`;
  const user = `Using the meeting transcripts below, answer this question:

"${question}"

=== MEETING HISTORY ===
${context}

Be specific. If you reference something, say which meeting it was from and approximately when. If the information isn't in the provided meetings, say so clearly.`;

  await callAI(settings, system, user, streamId);
}

async function generateAgenda(topic, context, settings, streamId) {
  const system = `You are an expert meeting facilitator. Create focused, time-boxed meeting agendas.`;
  const user = `Create a meeting agenda.

Meeting Topic: ${topic}
${context ? `Additional context: ${context}` : ''}

Create a structured agenda with:

## Meeting Agenda: ${topic}

**Recommended Duration:** [X minutes]
**Purpose:** [one sentence]

| # | Agenda Item | Time | Owner |
|---|-------------|------|-------|
| 1 | Welcome & Context | 5 min | Host |
[continue...]

### Pre-read (if any)
- [document or info to review beforehand]

### Success Criteria
[what does a good outcome look like]`;

  await callAI(settings, system, user, streamId);
}

// ── Message router ────────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    const settings = await getSettings();

    switch (msg.type) {

      // Settings
      case 'GET_SETTINGS': sendResponse(settings); break;
      case 'SAVE_SETTINGS': await saveSettings(msg.settings); sendResponse({ ok: true }); break;

      // Meeting lifecycle from content script
      case 'MEETING_DETECTED': {
        const tabId = sender.tab?.id;
        const s = {
          id: msg.sessionId,
          title: msg.title,
          platform: msg.platform,
          url: msg.url,
          date: new Date().toISOString(),
          duration: 0,
          transcript: [],
          notes: '',
          summary: '',
          actionItems: [],
          followUpEmail: ''
        };
        activeSessions.set(msg.sessionId, { tabId, session: s, startedAt: null });
        broadcast({ type: 'MEETING_DETECTED', sessionId: msg.sessionId, title: msg.title, platform: msg.platform });

        if (settings.autoStart) {
          // Notify panel to show start prompt
          broadcast({ type: 'PROMPT_START_RECORDING', sessionId: msg.sessionId, platform: msg.platform, title: msg.title });
        }
        sendResponse({ ok: true });
        break;
      }

      case 'TRANSCRIPT_ENTRY': {
        const active = activeSessions.get(msg.sessionId);
        if (active) {
          active.session.transcript.push(msg.entry);
          if (!active.startedAt) active.startedAt = Date.now();
        }
        broadcast({ type: 'TRANSCRIPT_ENTRY', sessionId: msg.sessionId, entry: msg.entry });
        sendResponse({ ok: true });
        break;
      }

      case 'TRANSCRIPT_INTERIM': {
        broadcast({ type: 'TRANSCRIPT_INTERIM', sessionId: msg.sessionId, speaker: msg.speaker, text: msg.text });
        sendResponse({ ok: true });
        break;
      }

      case 'CAPTION_MODE_ACTIVE':
      case 'SPEECH_MODE_ACTIVE':
      case 'RECORDING_PAUSED':
      case 'RECORDING_RESUMED': {
        broadcast(msg);
        sendResponse({ ok: true });
        break;
      }

      case 'MIC_DENIED': {
        broadcast({ type: 'MIC_DENIED', sessionId: msg.sessionId });
        sendResponse({ ok: true });
        break;
      }

      case 'RECORDING_STOPPED': {
        const active = activeSessions.get(msg.sessionId);
        if (active && active.startedAt) {
          active.session.duration = Date.now() - active.startedAt;
        }
        broadcast({ type: 'RECORDING_STOPPED', sessionId: msg.sessionId });
        sendResponse({ ok: true });
        break;
      }

      case 'MEETING_LEFT': {
        const active = activeSessions.get(msg.sessionId);
        if (active) {
          if (active.startedAt) active.session.duration = Date.now() - active.startedAt;
          if (active.session.transcript.length > 0) await saveSession(active.session);
          activeSessions.delete(msg.sessionId);
        }
        broadcast({ type: 'MEETING_ENDED', sessionId: msg.sessionId });
        sendResponse({ ok: true });
        break;
      }

      // Panel requests to start/stop recording
      case 'START_RECORDING': {
        const active = activeSessions.get(msg.sessionId);
        if (active) {
          if (!active.startedAt) active.startedAt = Date.now();
          const result = await chrome.tabs.sendMessage(active.tabId, {
            type: 'START_RECORDING',
            preferMode: msg.preferMode || 'auto'
          }).catch(() => ({ ok: false, error: 'Tab not reachable' }));
          sendResponse(result);
        } else {
          sendResponse({ ok: false, error: 'Session not found' });
        }
        break;
      }

      case 'STOP_RECORDING': {
        const active = activeSessions.get(msg.sessionId);
        if (active) {
          await chrome.tabs.sendMessage(active.tabId, { type: 'STOP_RECORDING' }).catch(() => {});
          if (active.startedAt) active.session.duration = Date.now() - active.startedAt;
          if (active.session.transcript.length > 0) await saveSession(active.session);
        }
        sendResponse({ ok: true });
        break;
      }

      case 'PAUSE_RECORDING': {
        const active = activeSessions.get(msg.sessionId);
        if (active) await chrome.tabs.sendMessage(active.tabId, { type: 'PAUSE_RECORDING' }).catch(() => {});
        sendResponse({ ok: true });
        break;
      }

      case 'RESUME_RECORDING': {
        const active = activeSessions.get(msg.sessionId);
        if (active) await chrome.tabs.sendMessage(active.tabId, { type: 'RESUME_RECORDING' }).catch(() => {});
        sendResponse({ ok: true });
        break;
      }

      // Save user notes to active session
      case 'SAVE_NOTES': {
        const active = activeSessions.get(msg.sessionId);
        if (active) active.session.notes = msg.notes;
        await updateSessionField(msg.sessionId, 'notes', msg.notes);
        sendResponse({ ok: true });
        break;
      }

      // AI features
      case 'GENERATE_SUMMARY': {
        const active = activeSessions.get(msg.sessionId);
        let session = active?.session;
        if (!session) {
          const sessions = await getSessions();
          session = sessions.find(s => s.id === msg.sessionId);
        }
        if (!session) { sendResponse({ ok: false, error: 'Session not found' }); break; }
        generateSummary(session, settings, msg.streamId);
        sendResponse({ ok: true });
        break;
      }

      case 'EXTRACT_ACTIONS': {
        const active = activeSessions.get(msg.sessionId);
        let session = active?.session;
        if (!session) {
          const sessions = await getSessions();
          session = sessions.find(s => s.id === msg.sessionId);
        }
        if (!session) { sendResponse({ ok: false, error: 'Session not found' }); break; }
        extractActionItems(session, settings, msg.streamId);
        sendResponse({ ok: true });
        break;
      }

      case 'GENERATE_FOLLOWUP': {
        const active = activeSessions.get(msg.sessionId);
        let session = active?.session;
        if (!session) {
          const sessions = await getSessions();
          session = sessions.find(s => s.id === msg.sessionId);
        }
        if (!session) { sendResponse({ ok: false, error: 'Session not found' }); break; }
        generateFollowUp(session, settings, msg.streamId);
        sendResponse({ ok: true });
        break;
      }

      case 'ASK_MEETINGS': {
        const sessions = await getSessions();
        askMeetings(msg.question, sessions, settings, msg.streamId);
        sendResponse({ ok: true });
        break;
      }

      case 'GENERATE_AGENDA': {
        generateAgenda(msg.topic, msg.context, settings, msg.streamId);
        sendResponse({ ok: true });
        break;
      }

      // Session management
      case 'GET_SESSIONS': {
        const sessions = await getSessions();
        sendResponse(sessions);
        break;
      }

      case 'SEARCH_SESSIONS': {
        const results = await searchSessions(msg.query);
        sendResponse(results);
        break;
      }

      case 'GET_SESSION': {
        const active = activeSessions.get(msg.sessionId);
        if (active) { sendResponse(active.session); break; }
        const sessions = await getSessions();
        sendResponse(sessions.find(s => s.id === msg.sessionId) || null);
        break;
      }

      case 'DELETE_SESSION': {
        activeSessions.delete(msg.sessionId);
        await deleteSession(msg.sessionId);
        sendResponse({ ok: true });
        break;
      }

      case 'UPDATE_SESSION_FIELD': {
        const active = activeSessions.get(msg.sessionId);
        if (active) active.session[msg.field] = msg.value;
        await updateSessionField(msg.sessionId, msg.field, msg.value);
        sendResponse({ ok: true });
        break;
      }

      case 'GET_ACTIVE_SESSION': {
        // Get the session for the current active tab
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        const tabId = tabs[0]?.id;
        let found = null;
        for (const [sid, data] of activeSessions.entries()) {
          if (data.tabId === tabId) { found = { sessionId: sid, ...data.session }; break; }
        }
        sendResponse({ activeSession: found });
        break;
      }

      case 'EXPORT_ALL_SESSIONS': {
        const sessions = await getSessions();
        sendResponse(sessions);
        break;
      }

      case 'CLEAR_ALL_SESSIONS': {
        await chrome.storage.local.set({ [SESSIONS_KEY]: [] });
        sendResponse({ ok: true });
        break;
      }

      default: sendResponse({ ok: false, error: 'Unknown type' });
    }
  })();
  return true;
});

// ── Side panel & commands ─────────────────────────────────────────────────────

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

chrome.commands.onCommand.addListener(cmd => {
  if (cmd === 'open-panel') {
    chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
      if (tabs[0]) chrome.sidePanel.open({ tabId: tabs[0].id }).catch(() => {});
    });
  }
});

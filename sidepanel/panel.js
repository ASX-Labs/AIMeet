// ── State ────────────────────────────────────────────────────────────────────

const state = {
  screen: 'no-meeting',   // 'no-meeting' | 'ready' | 'active' | 'history' | 'detail' | 'agenda'
  prevScreen: 'no-meeting',
  sessionId: null,
  activeTab: 'live',
  detailSessionId: null,
  detailTab: 'dtranscript',
  streaming: false,
  streamBuf: '',
  currentStreamId: null,
  streamTarget: null,    // DOM element
  timerInterval: null,
  recordingStart: null,
  paused: false,
  liveActions: [],       // detected live action items
  settings: null
};

// ── Helpers ───────────────────────────────────────────────────────────────────

function sw(type, data = {}) {
  return new Promise(r => chrome.runtime.sendMessage({ type, ...data }, r));
}

function streamId() {
  return Math.random().toString(36).slice(2);
}

function formatDuration(ms) {
  const m = Math.floor(ms / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
}

function formatDate(iso) {
  try { return new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); }
  catch (_) { return ''; }
}

function esc(s) {
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

const $ = id => document.getElementById(id);

// ── Markdown ─────────────────────────────────────────────────────────────────

function md(text) {
  if (!text) return '';
  return text
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/^## (.+)$/gm,'<h2>$1</h2>')
    .replace(/^### (.+)$/gm,'<h3>$1</h3>')
    .replace(/^#### (.+)$/gm,'<h3>$1</h3>')
    .replace(/\*\*(.+?)\*\*/g,'<strong>$1</strong>')
    .replace(/\*(.+?)\*/g,'<em>$1</em>')
    .replace(/`([^`]+)`/g,'<code>$1</code>')
    .replace(/^> (.+)$/gm,'<blockquote>$1</blockquote>')
    .replace(/^\|(.+)\|$/gm, m => {
      const cells = m.slice(1,-1).split('|').map(c=>c.trim());
      if (cells.every(c=>/^[-:]+$/.test(c))) return '';
      return `<tr>${cells.map(c=>`<td>${c}</td>`).join('')}</tr>`;
    })
    .replace(/(<tr>[\s\S]+?<\/tr>)+/g,m=>`<table>${m}</table>`)
    .replace(/^---+$/gm,'<hr>')
    .replace(/^\- \[ \] (.+)$/gm,'<li class="task">☐ $1</li>')
    .replace(/^\- \[x\] (.+)$/gm,'<li class="task done">☑ $1</li>')
    .replace(/^\d+\. (.+)$/gm,'<li>$1</li>')
    .replace(/^[-*] (.+)$/gm,'<li>$1</li>')
    .replace(/(<li[^>]*>.*<\/li>\n?)+/g, m => `<ul>${m}</ul>`)
    .replace(/\n\n+/g,'</p><p>')
    .replace(/^(?!<[htbuop])(.+)$/gm,'$1')
    .trim();
}

// ── Screen management ────────────────────────────────────────────────────────

const SCREENS = {
  'no-meeting': 'screenNoMeeting',
  'ready': 'screenMeetingReady',
  'active': 'screenActive',
  'history': 'screenHistory',
  'detail': 'screenDetail',
  'agenda': 'screenAgenda'
};

function showScreen(name) {
  state.prevScreen = state.screen;
  state.screen = name;
  Object.entries(SCREENS).forEach(([k, id]) => {
    document.getElementById(id)?.classList.toggle('active', k === name);
  });
}

// ── Tab management ────────────────────────────────────────────────────────────

function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll('.tab-btn[data-tab]').forEach(b =>
    b.classList.toggle('active', b.dataset.tab === tab)
  );
  document.querySelectorAll('#screenActive .tab-pane').forEach(p =>
    p.classList.toggle('active', p.id === `tab-${tab}`)
  );
  const el = outputForTab(tab);
  const hasContent = el && el.textContent.trim().length > 0;
  $('copyBar')?.classList.toggle('hidden', !hasContent);
}

function switchDetailTab(tab) {
  state.detailTab = tab;
  document.querySelectorAll('.tab-btn[data-detail-tab]').forEach(b =>
    b.classList.toggle('active', b.dataset.detailTab === tab)
  );
  document.querySelectorAll('#screenDetail .tab-pane').forEach(p =>
    p.classList.toggle('active', p.id === `tab-${tab}`)
  );
}

function outputForTab(tab) {
  const map = { summary:'summaryOutput', actions:'actionsOutput', email:'emailOutput' };
  return $(map[tab]) || null;
}

// ── Timer ─────────────────────────────────────────────────────────────────────

function startTimer() {
  state.recordingStart = Date.now();
  const display = $('timerDisplay');
  display?.classList.remove('hidden');
  $('recBadge')?.classList.remove('hidden');
  state.timerInterval = setInterval(() => {
    if (!state.paused && state.recordingStart) {
      display.textContent = formatDuration(Date.now() - state.recordingStart);
    }
  }, 1000);
}

function stopTimer() {
  clearInterval(state.timerInterval);
  $('timerDisplay')?.classList.add('hidden');
  $('recBadge')?.classList.add('hidden');
  state.recordingStart = null;
}

// ── Transcript rendering ──────────────────────────────────────────────────────

function renderEntry(entry) {
  const container = $('liveTranscript');
  if (!container) return;

  $('liveEmpty')?.classList.add('hidden');

  const div = document.createElement('div');
  div.className = 'transcript-entry';

  const isYou = entry.speaker === 'You' || entry.speaker === 'you';
  const tags = (entry.tags || []).map(t =>
    `<span class="tag tag-${t}">${t}</span>`
  ).join('');

  div.innerHTML = `
    <div class="entry-meta">
      <span class="entry-speaker${isYou ? '' : ' other'}">${esc(entry.speaker)}</span>
      <span class="entry-time">${formatDuration(entry.time || 0)}</span>
    </div>
    <div class="entry-text">${esc(entry.text)}</div>
    ${tags ? `<div class="entry-tags">${tags}</div>` : ''}`;

  container.appendChild(div);
  div.scrollIntoView({ block: 'end', behavior: 'smooth' });

  // Track live action items
  if (entry.tags?.includes('action')) {
    state.liveActions.push(entry.text.slice(0, 60));
    renderLiveActions();
  }
}

function renderLiveActions() {
  const container = $('liveActionChips');
  if (!container) return;
  container.innerHTML = state.liveActions.slice(-6).map(a =>
    `<div class="action-chip" title="${esc(a)}">${esc(a)}</div>`
  ).join('');
}

function setInterim(speaker, text) {
  const el = $('interimLine');
  if (!el) return;
  el.classList.remove('hidden');
  el.textContent = text ? `${speaker}: ${text}` : '';
  if (!text) el.classList.add('hidden');
}

// ── Streaming ─────────────────────────────────────────────────────────────────

function startStream(outputEl, btnEl) {
  state.streaming = true;
  state.streamBuf = '';
  state.streamTarget = outputEl;
  if (outputEl) { outputEl.innerHTML = ''; outputEl.classList.add('streaming'); }
  if (btnEl) btnEl.disabled = true;
}

function appendChunk(chunk) {
  state.streamBuf += chunk;
  if (state.streamTarget) {
    state.streamTarget.innerHTML = md(state.streamBuf);
  }
}

function endStream() {
  state.streaming = false;
  if (state.streamTarget) state.streamTarget.classList.remove('streaming');
  // Show copy bar if we have content in an active tab
  const el = outputForTab(state.activeTab);
  if (el && el.textContent.trim()) $('copyBar')?.classList.remove('hidden');
  // Re-enable buttons
  document.querySelectorAll('button[disabled]').forEach(b => { b.disabled = false; });
}

function showStreamError(outputEl, error) {
  if (outputEl) { outputEl.classList.remove('streaming'); outputEl.innerHTML = `<p style="color:var(--red)">Error: ${esc(error)}</p>`; }
  state.streaming = false;
  document.querySelectorAll('button[disabled]').forEach(b => { b.disabled = false; });
}

function checkApiKey() {
  const s = state.settings;
  if (!s) return false;
  const m = s.defaultModel;
  const key = m?.startsWith('claude') ? s.anthropicKey : m?.startsWith('gemini') ? s.geminiKey : s.openaiKey;
  return !!key;
}

// ── AI actions ────────────────────────────────────────────────────────────────

async function aiAction(swType, outputEl, btnEl, extraData = {}) {
  if (state.streaming) return;
  if (!checkApiKey()) {
    if (outputEl) outputEl.innerHTML = `<p style="color:var(--yellow)">Add your API key in <a href="#" onclick="chrome.runtime.openOptionsPage();return false;" style="color:var(--yellow)">Settings</a></p>`;
    return;
  }
  const sid = streamId();
  state.currentStreamId = sid;
  startStream(outputEl, btnEl);
  await sw(swType, { sessionId: state.sessionId, streamId: sid, ...extraData });
}

// ── Meeting ready screen ──────────────────────────────────────────────────────

function showMeetingReady(sessionId, platform, title) {
  state.sessionId = sessionId;
  showScreen('ready');
  $('platformBadge').textContent = platform;
  $('detectedTitle').textContent = title;
}

function showMeetingActive(platform, title) {
  showScreen('active');
  $('activePlatformBadge').textContent = platform;
  $('activeMeetingTitle').textContent = title;
  startTimer();
}

// ── Recording controls ────────────────────────────────────────────────────────

async function startRecording(preferMode = 'auto') {
  const result = await sw('START_RECORDING', { sessionId: state.sessionId, preferMode });
  if (!result?.ok && result?.error) {
    console.warn('Start recording failed:', result.error);
  }
}

async function stopRecording() {
  if (!confirm('Stop recording and save this meeting?')) return;
  await sw('STOP_RECORDING', { sessionId: state.sessionId });
  stopTimer();
  showScreen('no-meeting');
  state.sessionId = null;
  state.liveActions = [];
  $('liveTranscript').innerHTML = '';
  $('liveEmpty')?.classList.remove('hidden');
}

async function togglePause() {
  if (state.paused) {
    state.paused = false;
    $('btnPause').innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>`;
    await sw('RESUME_RECORDING', { sessionId: state.sessionId });
  } else {
    state.paused = true;
    $('btnPause').innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>`;
    await sw('PAUSE_RECORDING', { sessionId: state.sessionId });
  }
}

// ── History ───────────────────────────────────────────────────────────────────

async function renderHistory(query = '') {
  const sessions = query
    ? await sw('SEARCH_SESSIONS', { query })
    : await sw('GET_SESSIONS');

  const list = $('historyList');
  if (!sessions || sessions.length === 0) {
    list.innerHTML = `<div class="history-empty">No meetings recorded yet.<br>Join a meeting and start transcribing!</div>`;
    return;
  }

  list.innerHTML = sessions.map(s => `
    <div class="session-card" data-id="${s.id}">
      <div class="session-card-header">
        <div class="session-card-title">${esc(s.title)}</div>
        <div class="session-card-date">${formatDate(s.date)}</div>
      </div>
      <div class="session-card-meta">
        <span class="platform-badge sm">${esc(s.platform)}</span>
        <span class="session-card-duration">${formatDuration(s.duration || 0)}</span>
        <span class="session-card-count">${s.transcript.length} lines</span>
        <button class="session-card-delete" data-delete="${s.id}" title="Delete">✕</button>
      </div>
    </div>`).join('');

  list.querySelectorAll('.session-card').forEach(card => {
    card.addEventListener('click', e => {
      if (e.target.closest('[data-delete]')) return;
      openSessionDetail(card.dataset.id);
    });
  });
  list.querySelectorAll('[data-delete]').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      if (!confirm('Delete this meeting?')) return;
      await sw('DELETE_SESSION', { sessionId: btn.dataset.delete });
      renderHistory($('historySearch').value);
    });
  });
}

async function openSessionDetail(sessionId) {
  state.detailSessionId = sessionId;
  const session = await sw('GET_SESSION', { sessionId });
  if (!session) return;

  showScreen('detail');
  $('detailTitle').textContent = session.title;
  $('detailMeta').textContent = `${session.platform} · ${formatDate(session.date)} · ${formatDuration(session.duration || 0)} · ${session.transcript.length} lines`;

  // Render transcript
  const transcriptEl = $('detailTranscript');
  if (session.transcript.length === 0) {
    transcriptEl.innerHTML = '<div style="color:var(--text3);padding:20px 0;text-align:center;font-size:12px">No transcript recorded</div>';
  } else {
    transcriptEl.innerHTML = session.transcript.map(e => {
      const isYou = e.speaker === 'You';
      const tags = (e.tags || []).map(t => `<span class="tag tag-${t}">${t}</span>`).join('');
      return `<div class="transcript-entry">
        <div class="entry-meta">
          <span class="entry-speaker${isYou ? '' : ' other'}">${esc(e.speaker)}</span>
          <span class="entry-time">${formatDuration(e.time || 0)}</span>
        </div>
        <div class="entry-text">${esc(e.text)}</div>
        ${tags ? `<div class="entry-tags">${tags}</div>` : ''}
      </div>`;
    }).join('');
  }

  // Pre-populate summary if saved
  if (session.summary) $('detailSummaryOutput').innerHTML = md(session.summary);

  switchDetailTab('dtranscript');
}

// ── Agenda ────────────────────────────────────────────────────────────────────

async function generateAgenda() {
  const topic = $('agendaTopic').value.trim();
  if (!topic) { $('agendaTopic').focus(); return; }
  if (!checkApiKey()) {
    $('agendaOutput').innerHTML = `<p style="color:var(--yellow)">Add API key in Settings first.</p>`;
    return;
  }
  const sid = streamId();
  state.currentStreamId = sid;
  const el = $('agendaOutput');
  startStream(el, $('btnGenAgenda'));
  await sw('GENERATE_AGENDA', { topic, context: $('agendaContext').value.trim(), streamId: sid });
}

// ── Ask meetings ──────────────────────────────────────────────────────────────

async function askMeetings() {
  const q = $('askInput').value.trim();
  if (!q) return;
  if (!checkApiKey()) {
    $('askOutput').innerHTML = `<p style="color:var(--yellow)">Add API key in Settings first.</p>`;
    $('askOutput').classList.remove('hidden');
    return;
  }
  const sid = streamId();
  state.currentStreamId = sid;
  const el = $('askOutput');
  el.classList.remove('hidden');
  el.innerHTML = '';
  el.classList.add('streaming');
  state.streamTarget = el;
  state.streamBuf = '';
  state.streaming = true;
  await sw('ASK_MEETINGS', { question: q, streamId: sid });
}

// ── Copy / Export ─────────────────────────────────────────────────────────────

function copyOutput() {
  const text = state.streamBuf || outputForTab(state.activeTab)?.innerText || '';
  navigator.clipboard.writeText(text).then(() => {
    const btn = $('btnCopy');
    btn.textContent = 'Copied!';
    setTimeout(() => { btn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg> Copy`; }, 1500);
  });
}

function exportOutput() {
  const text = state.streamBuf || outputForTab(state.activeTab)?.innerText || '';
  if (!text.trim()) return;
  const blob = new Blob([text], { type: 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `aimeet-${state.activeTab}-${Date.now()}.txt`;
  a.click();
}

async function exportAllSessions() {
  const sessions = await sw('EXPORT_ALL_SESSIONS');
  const text = sessions.map(s =>
    `# ${s.title}\n**${s.platform}** · ${formatDate(s.date)} · ${formatDuration(s.duration || 0)}\n\n` +
    s.transcript.map(e => `[${formatDuration(e.time)}] ${e.speaker}: ${e.text}`).join('\n') +
    (s.summary ? `\n\n---\n## Summary\n${s.summary}` : '')
  ).join('\n\n' + '='.repeat(60) + '\n\n');
  const blob = new Blob([text], { type: 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `aimeet-all-meetings-${Date.now()}.txt`;
  a.click();
}

// ── Event listeners ───────────────────────────────────────────────────────────

$('btnSettings').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('btnOpenHistory').addEventListener('click', () => { showScreen('history'); renderHistory(); });
$('btnMakeAgenda').addEventListener('click', () => showScreen('agenda'));
$('btnBackFromHistory').addEventListener('click', () => showScreen(state.prevScreen === 'history' ? 'no-meeting' : state.prevScreen));
$('btnBackFromDetail').addEventListener('click', () => showScreen('history'));
$('btnBackFromAgenda').addEventListener('click', () => showScreen(state.prevScreen === 'agenda' ? 'no-meeting' : state.prevScreen));
$('btnExportAll').addEventListener('click', exportAllSessions);

$('btnStartCaption').addEventListener('click', async () => {
  showMeetingActive($('platformBadge').textContent, $('detectedTitle').textContent);
  await startRecording('auto');
  $('modeIndicator').textContent = 'Caption mode — transcribing all participants';
});

$('btnStartMic').addEventListener('click', async () => {
  showMeetingActive($('platformBadge').textContent, $('detectedTitle').textContent);
  await startRecording('speech');
  $('modeIndicator').textContent = 'Mic mode — transcribing your voice only';
});

$('btnPause').addEventListener('click', togglePause);
$('btnStop').addEventListener('click', stopRecording);

// Active tab buttons
$('btnSummary').addEventListener('click', () => aiAction('GENERATE_SUMMARY', $('summaryOutput'), $('btnSummary')));
$('btnExtractActions').addEventListener('click', () => aiAction('EXTRACT_ACTIONS', $('actionsOutput'), $('btnExtractActions')));
$('btnFollowUp').addEventListener('click', () => aiAction('GENERATE_FOLLOWUP', $('emailOutput'), $('btnFollowUp')));

// Detail tab buttons
$('btnDetailSummary').addEventListener('click', () => {
  if (!checkApiKey()) return;
  const sid = streamId();
  state.currentStreamId = sid;
  const el = $('detailSummaryOutput');
  startStream(el, $('btnDetailSummary'));
  sw('GENERATE_SUMMARY', { sessionId: state.detailSessionId, streamId: sid });
});
$('btnDetailActions').addEventListener('click', () => {
  if (!checkApiKey()) return;
  const sid = streamId();
  state.currentStreamId = sid;
  startStream($('detailActionsOutput'), $('btnDetailActions'));
  sw('EXTRACT_ACTIONS', { sessionId: state.detailSessionId, streamId: sid });
});
$('btnDetailEmail').addEventListener('click', () => {
  if (!checkApiKey()) return;
  const sid = streamId();
  state.currentStreamId = sid;
  startStream($('detailEmailOutput'), $('btnDetailEmail'));
  sw('GENERATE_FOLLOWUP', { sessionId: state.detailSessionId, streamId: sid });
});

// Active meeting tabs
document.querySelectorAll('.tab-btn[data-tab]').forEach(btn => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});
document.querySelectorAll('.tab-btn[data-detail-tab]').forEach(btn => {
  btn.addEventListener('click', () => switchDetailTab(btn.dataset.detailTab));
});

// Notes auto-save
let notesTimer;
$('notesArea').addEventListener('input', () => {
  clearTimeout(notesTimer);
  notesTimer = setTimeout(() => {
    if (state.sessionId) sw('SAVE_NOTES', { sessionId: state.sessionId, notes: $('notesArea').value });
  }, 1500);
});
$('btnSaveNotes').addEventListener('click', async () => {
  if (state.sessionId) {
    await sw('SAVE_NOTES', { sessionId: state.sessionId, notes: $('notesArea').value });
    $('btnSaveNotes').textContent = 'Saved!';
    setTimeout(() => { $('btnSaveNotes').textContent = 'Save Notes'; }, 1500);
  }
});

// History search
let searchTimer;
$('historySearch').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => renderHistory($('historySearch').value), 300);
});

// Ask meetings
$('btnAsk').addEventListener('click', askMeetings);
$('askInput').addEventListener('keydown', e => { if (e.key === 'Enter') askMeetings(); });

// Agenda
$('btnGenAgenda').addEventListener('click', generateAgenda);

// Copy / Export
$('btnCopy').addEventListener('click', copyOutput);
$('btnExportTxt').addEventListener('click', exportOutput);

// ── Incoming messages ─────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg) => {
  switch (msg.type) {
    case 'MEETING_DETECTED':
    case 'PROMPT_START_RECORDING':
      if (state.screen === 'no-meeting' || state.screen === 'history') {
        showMeetingReady(msg.sessionId, msg.platform, msg.title);
      }
      break;

    case 'CAPTION_MODE_ACTIVE':
      $('modeIndicator').textContent = 'Caption mode — transcribing all participants';
      break;

    case 'SPEECH_MODE_ACTIVE':
      $('modeIndicator').textContent = 'Mic mode — transcribing your voice only (enable captions for all participants)';
      break;

    case 'MIC_DENIED':
      $('modeIndicator').textContent = 'Microphone access denied. Enable captions in your meeting instead.';
      $('modeIndicator').style.color = 'var(--red)';
      break;

    case 'TRANSCRIPT_ENTRY':
      if (msg.sessionId === state.sessionId && state.screen === 'active') {
        renderEntry(msg.entry);
        setInterim('', '');
      }
      break;

    case 'TRANSCRIPT_INTERIM':
      if (msg.sessionId === state.sessionId && state.screen === 'active') {
        setInterim(msg.speaker, msg.text);
      }
      break;

    case 'RECORDING_STOPPED':
      stopTimer();
      break;

    case 'MEETING_ENDED':
      if (msg.sessionId === state.sessionId) {
        stopTimer();
        if (state.screen === 'active') {
          showScreen('no-meeting');
          state.sessionId = null;
        }
      }
      break;

    case 'AI_CHUNK':
      if (msg.streamId === state.currentStreamId) appendChunk(msg.chunk);
      break;

    case 'AI_DONE':
      if (msg.streamId === state.currentStreamId) endStream();
      break;

    case 'AI_ERROR':
      if (msg.streamId === state.currentStreamId) {
        showStreamError(state.streamTarget, msg.error);
      }
      break;
  }
});

// ── Init ─────────────────────────────────────────────────────────────────────

async function init() {
  state.settings = await sw('GET_SETTINGS');

  // Check if there's already an active meeting on the current tab
  const { activeSession } = await sw('GET_ACTIVE_SESSION');
  if (activeSession) {
    state.sessionId = activeSession.id;
    // Already recording — jump straight to active screen
    showMeetingActive(activeSession.platform, activeSession.title);
    $('modeIndicator').textContent = 'Recording in progress';
    startTimer();
  }
}

init();

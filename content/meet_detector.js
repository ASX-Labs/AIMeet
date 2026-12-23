(() => {
  // ── Platform detection ────────────────────────────────────────────────────

  const PLATFORM_MAP = {
    'meet.google.com': 'Google Meet',
    'teams.microsoft.com': 'Microsoft Teams',
    'teams.live.com': 'Microsoft Teams',
    'app.zoom.us': 'Zoom',
    'zoom.us': 'Zoom'
  };

  function getPlatform() {
    const host = window.location.hostname;
    for (const [key, name] of Object.entries(PLATFORM_MAP)) {
      if (host.includes(key)) return name;
    }
    return null;
  }

  function isInMeeting() {
    const href = window.location.href;
    const platform = getPlatform();
    if (platform === 'Google Meet') return /meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}/.test(href);
    if (platform === 'Microsoft Teams') return href.includes('/meetings/') || !!document.querySelector('[data-tid="calling-screen"]');
    if (platform === 'Zoom') return href.includes('/wc/') || href.includes('/j/');
    return false;
  }

  function getMeetingTitle() {
    const platform = getPlatform();
    const title = document.title;
    if (platform === 'Google Meet') {
      const h1 = document.querySelector('h1, [jscontroller] h2');
      if (h1 && h1.textContent.trim()) return h1.textContent.trim();
    }
    if (platform === 'Microsoft Teams') {
      const el = document.querySelector('[data-tid="call-title"]');
      if (el) return el.textContent.trim();
    }
    return title.replace(/^\(\d+\)\s*/, '').replace(/ [-|] .+$/, '').trim() || 'Meeting';
  }

  // ── Session state ─────────────────────────────────────────────────────────

  let session = null;
  let mode = 'idle'; // 'idle' | 'caption' | 'speech'
  let captionObserver = null;
  let speechRecognition = null;
  let startTime = null;
  let lastSpeaker = 'Participant';

  function sendMsg(type, data = {}) {
    chrome.runtime.sendMessage({ type, ...data }).catch(() => {});
  }

  // ── Caption scraping (reads platform captions — all participants) ──────────

  const CAPTION_SELECTORS = {
    'Google Meet': {
      container: [
        '[jsname="tgaKEf"]', '.a4cQT', '[data-is-caption]',
        '[aria-live="polite"]', '[aria-live="assertive"]'
      ],
      speaker: ['.zs7s8d', '.KF4T6b', '[data-self-name]', '.NTkRvc'],
      text: ['.CNusmb span', '.bj2O6b', '.iTTPOb span']
    },
    'Microsoft Teams': {
      container: [
        '[data-tid="closed-captions"]', '[class*="caption"]',
        '[aria-live="polite"]', '[data-testid*="caption"]'
      ],
      speaker: ['[class*="speakerName"]', '[class*="speaker-name"]'],
      text: ['[class*="captionText"]', '[class*="caption-text"]']
    },
    'Zoom': {
      container: [
        '.caption-kit-text', '#wc-container-right',
        '[aria-label*="caption"]', '[class*="caption"]'
      ],
      speaker: ['.caption-speaker'],
      text: ['.caption-kit-text > div']
    }
  };

  function queryFirst(selectors, root = document) {
    for (const s of selectors) {
      try {
        const el = root.querySelector(s);
        if (el) return el;
      } catch (_) {}
    }
    return null;
  }

  function querySelectorAll(selectors, root = document) {
    for (const s of selectors) {
      try {
        const els = root.querySelectorAll(s);
        if (els.length > 0) return [...els];
      } catch (_) {}
    }
    return [];
  }

  // Smart caption container finder — looks for aria-live regions that update
  const captionCandidates = new Map(); // element -> update count

  function findCaptionContainer() {
    const platform = getPlatform();
    const cfg = CAPTION_SELECTORS[platform] || CAPTION_SELECTORS['Google Meet'];

    // Try known selectors first
    for (const sel of cfg.container) {
      try {
        const el = document.querySelector(sel);
        if (el && el.textContent.trim().length > 0) return el;
      } catch (_) {}
    }

    // Fall back: highest-update-count candidate
    if (captionCandidates.size > 0) {
      let best = null, bestCount = 0;
      for (const [el, count] of captionCandidates.entries()) {
        if (count > bestCount) { bestCount = count; best = el; }
      }
      if (bestCount >= 3) return best;
    }

    return null;
  }

  // Track mutation candidates to find caption container
  const tracker = new MutationObserver(muts => {
    for (const m of muts) {
      const target = m.target;
      if (!target || target.tagName === 'SCRIPT' || target.tagName === 'STYLE') continue;
      const text = (target.textContent || '').trim();
      if (text.length < 3 || text.length > 300) continue;
      const role = target.getAttribute('aria-live') || target.getAttribute('role') || '';
      if (role) {
        captionCandidates.set(target, (captionCandidates.get(target) || 0) + 1);
      }
    }
  });

  function startCaptionMode() {
    const platform = getPlatform();
    const cfg = CAPTION_SELECTORS[platform] || CAPTION_SELECTORS['Google Meet'];

    // Start tracking mutations to discover caption container
    tracker.observe(document.body, {
      childList: true, subtree: true, characterData: true
    });

    let lastTexts = new Map(); // speaker -> last seen text

    captionObserver = new MutationObserver(() => {
      if (mode !== 'caption') return;
      const container = findCaptionContainer();
      if (!container) return;

      // Try to extract speaker + text from known selectors
      const speakerEls = querySelectorAll(cfg.speaker, container);
      const textEls = querySelectorAll(cfg.text, container);

      if (speakerEls.length > 0 && textEls.length > 0) {
        speakerEls.forEach((speakerEl, i) => {
          const speaker = speakerEl.textContent.trim() || 'Participant';
          const textEl = textEls[i] || textEls[textEls.length - 1];
          const text = textEl.textContent.trim();
          if (!text) return;

          const prev = lastTexts.get(speaker) || '';
          if (text === prev) return;

          // Detect if text is "complete" (previous text no longer growing)
          if (prev && !text.startsWith(prev.slice(0, 10))) {
            // Previous utterance is done
            emitEntry(speaker, prev);
          }
          lastTexts.set(speaker, text);

          sendMsg('TRANSCRIPT_INTERIM', {
            sessionId: session.id,
            speaker,
            text
          });
        });
      } else {
        // Generic approach: look for direct text children
        const text = container.textContent.trim();
        if (text && text !== (lastTexts.get('_generic') || '')) {
          const prev = lastTexts.get('_generic') || '';
          if (prev && text.length < prev.length) {
            // Text was replaced (previous utterance done)
            emitEntry(lastSpeaker, prev);
          }
          lastTexts.set('_generic', text);
          sendMsg('TRANSCRIPT_INTERIM', { sessionId: session.id, speaker: lastSpeaker, text });
        }
      }
    });

    captionObserver.observe(document.body, {
      childList: true, subtree: true, characterData: true
    });

    sendMsg('CAPTION_MODE_ACTIVE', { sessionId: session.id });
    return true;
  }

  function emitEntry(speaker, text) {
    if (!text || !session) return;
    const entry = {
      time: Date.now() - startTime,
      speaker,
      text,
      timestamp: new Date().toISOString(),
      tags: detectTags(text)
    };
    sendMsg('TRANSCRIPT_ENTRY', { sessionId: session.id, entry });
  }

  // ── Web Speech API fallback (user mic only) ───────────────────────────────

  function startSpeechMode() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      sendMsg('SPEECH_NOT_SUPPORTED', { sessionId: session?.id });
      return false;
    }

    speechRecognition = new SR();
    speechRecognition.continuous = true;
    speechRecognition.interimResults = true;
    speechRecognition.lang = session?.language || 'en-US';
    speechRecognition.maxAlternatives = 1;

    let interimText = '';

    speechRecognition.onstart = () => {
      sendMsg('SPEECH_MODE_ACTIVE', { sessionId: session?.id });
    };

    speechRecognition.onresult = (e) => {
      if (mode !== 'speech') return;
      interimText = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) {
          const text = r[0].transcript.trim();
          if (text) emitEntry('You', text);
        } else {
          interimText += r[0].transcript;
        }
      }
      if (interimText) {
        sendMsg('TRANSCRIPT_INTERIM', { sessionId: session?.id, speaker: 'You', text: interimText });
      }
    };

    speechRecognition.onerror = (e) => {
      if (e.error === 'not-allowed') {
        sendMsg('MIC_DENIED', { sessionId: session?.id });
        mode = 'idle';
      } else if (e.error !== 'no-speech' && mode === 'speech') {
        setTimeout(() => { try { speechRecognition.start(); } catch(_) {} }, 500);
      }
    };

    speechRecognition.onend = () => {
      if (mode === 'speech') {
        setTimeout(() => { try { speechRecognition.start(); } catch(_) {} }, 300);
      }
    };

    try {
      speechRecognition.start();
      return true;
    } catch(_) {
      return false;
    }
  }

  // ── Tag detection ─────────────────────────────────────────────────────────

  function detectTags(text) {
    const tags = [];
    const t = text.toLowerCase();
    if (/\b(i['']ll|i will|will you|can you|please|action item|to.?do|follow up|by (monday|tuesday|wednesday|thursday|friday|next week|end of week)|deadline)\b/.test(t)) tags.push('action');
    if (/\b(we decided|agreed|decision|going with|we['']ll go|we chose|let['']s go with)\b/.test(t)) tags.push('decision');
    if (text.trim().endsWith('?')) tags.push('question');
    if (/\b(important|critical|blocker|urgent|priority|must)\b/.test(t)) tags.push('important');
    return tags;
  }

  // ── Recording control ─────────────────────────────────────────────────────

  function startRecording(preferMode = 'auto') {
    if (!session) return;
    startTime = Date.now();
    session.startTime = new Date().toISOString();

    if (preferMode === 'speech') {
      mode = 'speech';
      startSpeechMode();
    } else {
      // Try caption mode first
      mode = 'caption';
      const captionStarted = startCaptionMode();
      if (!captionStarted) {
        mode = 'speech';
        startSpeechMode();
      }
    }
  }

  function stopRecording() {
    const wasMode = mode;
    mode = 'idle';

    if (captionObserver) { captionObserver.disconnect(); captionObserver = null; }
    tracker.disconnect();
    if (speechRecognition) { try { speechRecognition.stop(); } catch(_) {} speechRecognition = null; }

    sendMsg('RECORDING_STOPPED', { sessionId: session?.id, mode: wasMode });
  }

  function pauseRecording() {
    if (mode === 'speech' && speechRecognition) {
      try { speechRecognition.stop(); } catch(_) {}
    }
    sendMsg('RECORDING_PAUSED', { sessionId: session?.id });
  }

  function resumeRecording() {
    if (mode === 'speech' && speechRecognition) {
      try { speechRecognition.start(); } catch(_) {}
    }
    sendMsg('RECORDING_RESUMED', { sessionId: session?.id });
  }

  // ── Meeting lifecycle ─────────────────────────────────────────────────────

  function onMeetingJoined() {
    const platform = getPlatform();
    session = {
      id: Date.now().toString(),
      title: getMeetingTitle(),
      platform,
      url: window.location.href,
      date: new Date().toISOString(),
      transcript: [],
      notes: '',
      summary: '',
      actionItems: [],
      followUpEmail: ''
    };
    sendMsg('MEETING_DETECTED', {
      sessionId: session.id,
      platform,
      title: session.title,
      url: session.url
    });
  }

  function onMeetingLeft() {
    if (!session) return;
    stopRecording();
    sendMsg('MEETING_LEFT', { sessionId: session.id });
    session = null;
  }

  // ── Message listener ──────────────────────────────────────────────────────

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    switch (msg.type) {
      case 'START_RECORDING':
        if (session) {
          startRecording(msg.preferMode || 'auto');
          reply({ ok: true, mode, sessionId: session.id });
        } else {
          reply({ ok: false, error: 'No active meeting' });
        }
        break;
      case 'STOP_RECORDING':
        stopRecording();
        reply({ ok: true });
        break;
      case 'PAUSE_RECORDING':
        pauseRecording();
        reply({ ok: true });
        break;
      case 'RESUME_RECORDING':
        resumeRecording();
        reply({ ok: true });
        break;
      case 'GET_SESSION_INFO':
        reply({ session: session ? { id: session.id, title: session.title, platform: session.platform, mode } : null });
        break;
      case 'UPDATE_TITLE':
        if (session) { session.title = msg.title; reply({ ok: true }); }
        break;
    }
    return true;
  });

  // ── SPA navigation detection ──────────────────────────────────────────────

  let lastHref = window.location.href;
  let wasInMeeting = false;

  function checkNavigation() {
    const href = window.location.href;
    if (href === lastHref) return;
    lastHref = href;

    const inMeeting = isInMeeting();
    if (inMeeting && !wasInMeeting) {
      setTimeout(onMeetingJoined, 1500); // Wait for page to settle
    } else if (!inMeeting && wasInMeeting) {
      onMeetingLeft();
    }
    wasInMeeting = inMeeting;
  }

  const navObserver = new MutationObserver(checkNavigation);
  navObserver.observe(document.body, { childList: true, subtree: false });
  window.addEventListener('popstate', checkNavigation);

  // Initial check
  if (isInMeeting()) {
    wasInMeeting = true;
    setTimeout(onMeetingJoined, 2000);
  }

  // Detect meeting end via page unload
  window.addEventListener('beforeunload', () => {
    if (session) onMeetingLeft();
  });

})();

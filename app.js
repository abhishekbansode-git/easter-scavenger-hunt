/**
 * v2 Frontend UI Controller — verbatim parity with v1/index.html & v1/easter.html.
 * Only difference: clue defaults, mapping solver, capacity limits (maxCap), and Canvas
 * display lists come from the private Cloudflare Worker API instead of shipping in the browser.
 */
(function (global) {
  'use strict';

  const EDITION = (global.APP_CONFIG && global.APP_CONFIG.EDITION === 'easter') ? 'easter' : 'standard';
  const IS_EASTER = EDITION === 'easter';
  const API_BASE = ((global.APP_CONFIG && global.APP_CONFIG.API_BASE_URL) || '').replace(/\/+$/, '');

  const AppState = { selectedTheme: 1 };
  const PrintState = { layout: 'portrait' };
  const Step3PrintState = { runId: 0, isOverlayOpen: false, isPrinting: false, pdfCancelled: false, activeMode: 'game' };

  let DEFAULT_HUNT_CLUES = [];
  let huntClues = [];
  let currentActiveStep = 1;
  let currentPreviewClue = 1;
  let cluePreviewMode = 'game';
  let isRestoringSavedState = false;
  let mappingToastTimer = null;
  let draggedIndex = null;
  let touchDragState = null;
  let step2CanvasSeq = 0;
  let step2CanvasTimer = null;
  let step2CanvasOverlayTimer = null;
  let step2ResUpgradeTimer = null;
  let step2FetchController = null;
  let mapSyncTimer = null;
  let mapSyncSeq = 0;
  let lastPreviewCard = null;
  const MAX_PREVIEW_CACHE = 48;
  const previewCardCache = new Map();
  let lastDeckCache = { key: null, deck: null };
  let appResizeRafId = null;
  let exportWakeLock = null;
  const limitNoticeTimers = new Map();
  let approvedDuplicateSignature = null;
  const SPOT_ALIASES = {
    tv: 'television',
    fridge: 'refrigerator'
  };

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }, { once: true });
  }

  const API_TIMEOUT_MS = 15000;
  const API_BODY_TIMEOUT_MS = 60000;
  const FRIENDLY_ERROR = "We're having trouble loading your hunt. Please try again in a few minutes.";
  // Longest clue supported in the Easter edition (Clue #5 Wheel Decoder and Clue #1 Pigpen accept 15 letters incl. repeats).
  const EASTER_MAX_LETTERS = 15;

  function friendlyApiError(detail) {
    console.error('Puzzle service error:', detail);
    return new Error(FRIENDLY_ERROR);
  }

  async function fetchWithTimeout(url, options, externalSignal = null) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const onExternalAbort = () => { if (controller) controller.abort(); };
    if (externalSignal) {
      if (externalSignal.aborted) {
        if (controller) controller.abort();
      } else if (controller) {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const timer = controller ? setTimeout(() => controller.abort(), API_TIMEOUT_MS) : null;
    try {
      const res = await fetch(url, controller ? { ...options, signal: controller.signal } : options);
      // The reply can also stall part-way, so limit the time to read it. This does nothing once it has been read.
      if (controller) setTimeout(() => controller.abort(), API_BODY_TIMEOUT_MS);
      return res;
    } catch (err) {
      if (err && err.name === 'AbortError') {
        if (externalSignal && externalSignal.aborted) throw err;
        throw friendlyApiError('Request timed out');
      }
      throw friendlyApiError(err);
    } finally {
      if (timer) clearTimeout(timer);
      if (externalSignal && controller) externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  async function apiGet(path) {
    const res = await fetchWithTimeout(`${API_BASE}${path}`, { method: 'GET', headers: { 'Accept': 'application/json' } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok !== true) throw friendlyApiError(`${res.status} ${data.error || ''}`);
    return data;
  }

  async function apiPost(path, payload, externalSignal = null) {
    const res = await fetchWithTimeout(`${API_BASE}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(payload)
    }, externalSignal);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok !== true) throw friendlyApiError(`${res.status} ${data.error || ''}`);
    return data;
  }

  function minifyCluesForApi() {
    return huntClues.map(c => {
      const min = {
        puzzleId: c.puzzleId || 0,
        location: typeof c.location === 'string' ? c.location : '',
        selectedForHunt: !!c.selectedForHunt
      };
      if (c.disabled) min.disabled = true;
      if (c.isStatic) min.isStatic = true;
      if (c.staticChecked === false) min.staticChecked = false;
      return min;
    });
  }

  function buildCluesSignature() {
    return huntClues.map(c => [
      c.puzzleId || 0,
      c.location || '',
      c.disabled ? 1 : 0,
      c.staticChecked === false ? 0 : 1,
      c.selectedForHunt ? 1 : 0
    ]);
  }

  function buildPreviewCacheKey(themeId, isAnswer, cardIndex) {
    return JSON.stringify([EDITION, themeId, isAnswer ? 1 : 0, cardIndex, buildCluesSignature()]);
  }

  function getCachedPreviewCard(key) {
    if (!previewCardCache.has(key)) return null;
    const card = previewCardCache.get(key);
    previewCardCache.delete(key);
    previewCardCache.set(key, card);
    return card;
  }

  function setCachedPreviewCard(key, card) {
    if (previewCardCache.has(key)) previewCardCache.delete(key);
    previewCardCache.set(key, card);
    while (previewCardCache.size > MAX_PREVIEW_CACHE) {
      previewCardCache.delete(previewCardCache.keys().next().value);
    }
  }

  function buildDeckCacheKey(themeId, isAnswer) {
    return JSON.stringify([EDITION, themeId, isAnswer ? 1 : 0, buildCluesSignature()]);
  }

  function getLocalStorageStateKey() {
    return `easter_hunt_v2_state_${EDITION}`;
  }

  function saveLocalHuntState() {
    if (isRestoringSavedState || typeof huntClues === 'undefined' || !Array.isArray(huntClues)) return;
    try {
      const payload = {
        v: 2,
        selectedTheme: AppState.selectedTheme || 1,
        layout: PrintState.layout || 'portrait',
        clues: huntClues.map(c => ({
          location: typeof c.location === 'string' ? c.location : '',
          placeholder: typeof c.placeholder === 'string' ? c.placeholder : '',
          disabled: !!c.disabled,
          staticChecked: c.staticChecked !== false,
          selectedForHunt: !!c.selectedForHunt
        }))
      };
      localStorage.setItem(getLocalStorageStateKey(), JSON.stringify(payload));
    } catch { }
  }

  function loadLocalHuntState() {
    try {
      const raw = localStorage.getItem(getLocalStorageStateKey());
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return (parsed && typeof parsed === 'object') ? parsed : null;
    } catch {
      return null;
    }
  }

  function selectTheme(themeId) {
    AppState.selectedTheme = themeId;
    if (global.CanvasPlayer && typeof global.CanvasPlayer.evictInactiveThemeBorders === 'function') {
      global.CanvasPlayer.evictInactiveThemeBorders(themeId);
    }
    for (let i = 1; i <= 4; i++) {
      const chip = document.getElementById(`step3-theme-chip-${i}`);
      if (chip) chip.classList.toggle('active', i === themeId);
    }

    if (currentActiveStep === 2) renderCurrentCluePreview();
    saveLocalHuntState();
  }

  function showMappingToast(message, duration = 3200) {
    const toast = document.getElementById('mapping-toast');
    const text = document.getElementById('mapping-toast-text');
    if (!toast || !text) return;
    text.textContent = message;
    toast.style.display = 'flex';
    void toast.offsetWidth;
    toast.classList.add('visible');
    if (mappingToastTimer) clearTimeout(mappingToastTimer);
    mappingToastTimer = setTimeout(() => { hideMappingToast(); }, duration);
  }

  function hideMappingToast() {
    const toast = document.getElementById('mapping-toast');
    if (!toast) return;
    toast.classList.remove('visible');
    if (mappingToastTimer) {
      clearTimeout(mappingToastTimer);
      mappingToastTimer = null;
    }
    setTimeout(() => {
      if (!toast.classList.contains('visible')) toast.style.display = 'none';
    }, 300);
  }

  function getActiveHuntClues() {
    if (huntClues.length > 0) {
      const step2El = document.getElementById('panel-step-2');
      const step3El = document.getElementById('panel-step-3');
      const inStep2Or3 = (currentActiveStep >= 2) ||
        ((step2El && step2El.style.display !== 'none') ||
          (step3El && step3El.style.display !== 'none'));

      if (inStep2Or3) {
        return huntClues.filter(c => {
          if (c.disabled) return false;
          if (c.isStatic) return c.staticChecked !== false;
          return !!c.selectedForHunt;
        });
      }

      return huntClues.filter(c => {
        if (c.disabled) return false;
        if (c.isStatic) return c.staticChecked !== false;
        return getLetterCount(c.location) > 0;
      });
    }
    return DEFAULT_HUNT_CLUES;
  }

  function getLetterCount(str) {
    if (!str) return 0;
    return str.replace(/[^a-zA-Z]/g, '').length;
  }

  function sanitizeLocationInput(str) {
    return (str || '').replace(/[^a-zA-Z ]/g, '');
  }

  function normalizeLocationCanonical(str) {
    return sanitizeLocationInput(str).trim().replace(/\s+/g, ' ');
  }

  function getInvalidLocationMessage(rawValue) {
    const s = rawValue || '';
    const hasDigits = /[0-9]/.test(s);
    const hasOther = /[^a-zA-Z0-9 ]/.test(s);
    if (hasDigits && hasOther) {
      return 'Only English letters (A–Z) and spaces are allowed. Numbers and other characters were removed.';
    }
    return hasDigits
      ? 'Numbers are not allowed in hiding spots. Use English letters (A–Z) only.'
      : 'Only English letters (A–Z) and spaces are allowed in hiding spots.';
  }

  function canonicalizeNonStaticLocations() {
    let changed = false;
    huntClues.forEach(c => {
      // The Easter page has no tick boxes, so an emptied fixed spot is not part of the hunt.
      if (IS_EASTER && c.isStatic && getLetterCount(c.location) === 0) {
        c.isStatic = false;
        c.selectedForHunt = false;
        changed = true;
      }
      if (!c.isStatic) {
        const next = normalizeLocationCanonical(c.location);
        if (next !== c.location) {
          c.location = next;
          changed = true;
        }
      }
    });
    return changed;
  }

  function getUniqueLetterCount(str) {
    const letters = String(str || '').toUpperCase().replace(/[^A-Z]/g, '');
    return new Set(letters.split('')).size;
  }

  function limitToMaxUniqueLetters(str, maxUnique) {
    const seen = new Set();
    let out = '';
    for (const ch of String(str || '')) {
      if (/[a-zA-Z]/.test(ch)) {
        const up = ch.toUpperCase();
        if (!seen.has(up)) {
          if (seen.size >= maxUnique) continue;
          seen.add(up);
        }
      }
      out += ch;
    }
    return out;
  }

  function limitToMaxLetters(str, maxLetters) {
    let count = 0;
    let out = '';
    for (const ch of String(str || '')) {
      if (/[a-zA-Z]/.test(ch)) {
        if (count >= maxLetters) break;
        count++;
      }
      out += ch;
    }
    return out;
  }

  function hasConsecutiveDuplicateLetters(str) {
    const letters = String(str || '').toUpperCase().replace(/[^A-Z]/g, '');
    for (let i = 1; i < letters.length; i++) {
      if (letters[i] === letters[i - 1]) return true;
    }
    return false;
  }

  function stripConsecutiveDuplicateLetters(str) {
    let prev = '';
    let out = '';
    for (const ch of String(str || '')) {
      if (/[a-zA-Z]/.test(ch)) {
        const up = ch.toUpperCase();
        if (up === prev) continue;
        prev = up;
      }
      out += ch;
    }
    return out;
  }

  function hasAnyDuplicateLetter(str) {
    const seen = new Set();
    const letters = String(str || '').toUpperCase().replace(/[^A-Z]/g, '');
    for (const ch of letters) {
      if (seen.has(ch)) return true;
      seen.add(ch);
    }
    return false;
  }

  function stripDuplicateLetters(str) {
    const seen = new Set();
    let out = '';
    for (const ch of String(str || '')) {
      if (/[a-zA-Z]/.test(ch)) {
        const up = ch.toUpperCase();
        if (seen.has(up)) continue;
        seen.add(up);
      }
      out += ch;
    }
    return out;
  }

  function getMaxAvailableCapacityForSpot(slotIndex) {
    const item = huntClues[slotIndex];
    if (typeof slotIndex !== 'number' || !item || item.disabled) return 15;
    if (IS_EASTER) {
      // The puzzle service reuses a puzzle when no unused one fits, so every spot can take the longest name.
      return EASTER_MAX_LETTERS;
    }
    return typeof item.maxCap === 'number' ? item.maxCap : (item.maxLen || 15);
  }

  function getMaxLengthMessage(maxCap) {
    const top = IS_EASTER ? EASTER_MAX_LETTERS : 15;
    return maxCap < top
      ? `All longer clue slots are in use. Maximum length available is ${maxCap} letters.`
      : `Maximum clue length is ${top} letters.`;
  }

  function applyMappedClues(mappedClues) {
    if (!Array.isArray(mappedClues) || mappedClues.length !== huntClues.length) return;
    mappedClues.forEach((m, i) => {
      const cur = huntClues[i];
      if (!cur) return;
      cur.puzzleId = m.puzzleId;
      cur.name = m.name;
      cur.maxLen = m.maxLen;
      cur.maxCap = typeof m.maxCap === 'number' ? m.maxCap : cur.maxCap;
      cur.isStatic = !!m.isStatic;
      if ((EDITION === 'standard' || !cur.placeholder) && typeof m.placeholder === 'string' && m.placeholder) {
        cur.placeholder = m.placeholder;
      }
    });
  }

  async function syncMappingFromServer(focusedIndex = -1, rerenderIfNeeded = false) {
    if (mapSyncTimer) { clearTimeout(mapSyncTimer); mapSyncTimer = null; }
    if (!huntClues.length) return false;
    const mySeq = ++mapSyncSeq;
    // buildCluesSignature() returns a new array each time, so compare it as text.
    const sentSig = JSON.stringify(buildCluesSignature());
    try {
      const res = await apiPost('/api/map', { edition: EDITION, clues: minifyCluesForApi() });
      // Discard out-of-order responses or replies invalidated by a newer edit while in flight.
      if (mySeq !== mapSyncSeq || JSON.stringify(buildCluesSignature()) !== sentSig) return false;
      applyMappedClues(res.clues);
      if (rerenderIfNeeded && currentActiveStep === 1) {
        updateSpotsListDOMInPlace(focusedIndex);
      }
      saveLocalHuntState();
      return true;
    } catch { return false; }
  }

  function scheduleMappingSync(focusedIndex = -1) {
    if (mapSyncTimer) clearTimeout(mapSyncTimer);
    mapSyncTimer = setTimeout(() => {
      mapSyncTimer = null;
      syncMappingFromServer(focusedIndex, true);
    }, 500);
  }

  function formatSpotBadgeHtml(numOrDash, isActive) {
    if (!isActive && numOrDash === '—') {
      return '<span class="spot-badge-prefix">Clue </span>—';
    }
    return `<span class="spot-badge-prefix">Clue #</span>${numOrDash}`;
  }

  function updateSpotsListDOMInPlace(focusedIndex) {
    let slotNumber = 0;
    huntClues.forEach((item, i) => {
      const card = document.getElementById(`spot-card-${i}`);
      const badge = document.getElementById(`spot-badge-${i}`);
      const input = document.getElementById(`spot-input-${i}`);
      if (!card) return;

      const isNotExplicitlyDisabled = !item.disabled;
      const isStatic = !!item.isStatic;
      const isStaticChecked = isStatic ? (item.staticChecked !== false) : true;
      const hasText = IS_EASTER ? (getLetterCount(item.location) > 0) : (isStatic ? isStaticChecked : getLetterCount(item.location) > 0);
      const isActiveInHunt = isNotExplicitlyDisabled && hasText;

      if (isActiveInHunt) slotNumber++;

      if (!isNotExplicitlyDisabled) {
        card.classList.add('is-disabled');
        card.classList.remove('is-dimmed');
        if (badge) badge.innerHTML = formatSpotBadgeHtml(i + 1, false);
      } else if (!hasText) {
        card.classList.remove('is-disabled');
        card.classList.add('is-dimmed');
        if (badge) badge.innerHTML = formatSpotBadgeHtml('—', false);
      } else {
        card.classList.remove('is-disabled');
        card.classList.remove('is-dimmed');
        if (badge) badge.innerHTML = formatSpotBadgeHtml(slotNumber, true);
      }

      const maxCap = isNotExplicitlyDisabled ? getMaxAvailableCapacityForSpot(i) : (item.maxLen || 15);
      if (input && (IS_EASTER || !isStatic)) {
        input.maxLength = maxCap + 8;
        if (i !== focusedIndex) {
          input.placeholder = item.placeholder || `Location #${i + 1}`;
        }
      }
    });
  }

  function toggleStaticClue(index, forceState) {
    const item = huntClues[index];
    if (!item || !item.isStatic) return;
    if (typeof forceState === 'boolean') item.staticChecked = forceState;
    else item.staticChecked = (item.staticChecked === false) ? true : false;
    const isChecked = (item.staticChecked !== false);
    const card = document.getElementById(`spot-card-${index}`);
    const btn = document.getElementById(`static-check-btn-${index}`);
    if (card) card.classList.toggle('is-dimmed', !isChecked);
    if (btn) {
      btn.classList.toggle('is-checked', isChecked);
      btn.setAttribute('aria-checked', isChecked ? 'true' : 'false');
      btn.textContent = isChecked ? '✓' : '';
      btn.title = isChecked ? 'Exclude this clue from hunt' : 'Include this clue in hunt';
    }
    syncHidingSpots();
    updateSpotsListDOMInPlace(-1);
    updateStep3SheetCounts();
    if (currentActiveStep === 2) renderCurrentCluePreview();
    scheduleMappingSync(-1);
  }

  function syncHidingSpots() {
    updateStep3SheetCounts();
    saveLocalHuntState();
  }

  let _appDialogResolve = null;

  function isAppDialogOpen() {
    const ov = document.getElementById('app-dialog-overlay');
    return !!(ov && ov.style.display === 'flex');
  }

  function closeAppDialog(result) {
    const ov = document.getElementById('app-dialog-overlay');
    if (ov) ov.style.display = 'none';
    if (_appDialogResolve) {
      const fn = _appDialogResolve;
      _appDialogResolve = null;
      fn(!!result);
    }
  }

  function showAppDialog({ title = 'Notice', message = '', confirmLabel = 'OK', cancelLabel = 'Cancel', isConfirm = false, isDanger = false } = {}) {
    if (_appDialogResolve) closeAppDialog(false);
    const ov = document.getElementById('app-dialog-overlay');
    const titleEl = document.getElementById('app-dialog-title');
    const msgEl = document.getElementById('app-dialog-message');
    const okBtn = document.getElementById('app-dialog-ok');
    const cancelBtn = document.getElementById('app-dialog-cancel');
    if (!ov || !titleEl || !msgEl || !okBtn || !cancelBtn) return Promise.resolve(false);

    titleEl.textContent = title;
    msgEl.textContent = message;
    okBtn.textContent = confirmLabel;
    okBtn.className = 'app-dialog-btn ' + (isDanger ? 'app-dialog-btn-danger' : 'app-dialog-btn-primary');
    cancelBtn.textContent = cancelLabel;
    cancelBtn.style.display = isConfirm ? '' : 'none';

    ov.style.display = 'flex';
    okBtn.onclick = () => closeAppDialog(true);
    cancelBtn.onclick = () => closeAppDialog(false);
    ov.onclick = (e) => { if (e.target === ov) closeAppDialog(false); };

    return new Promise((resolve) => {
      _appDialogResolve = resolve;
      setTimeout(() => {
        if (isConfirm && isDanger) cancelBtn.focus();
        else okBtn.focus();
      }, 0);
    });
  }

  function appAlert(message, title = 'Notice') {
    return showAppDialog({ title, message, confirmLabel: 'OK', isConfirm: false });
  }

  function appConfirm(message, title = 'Please confirm', opts = {}) {
    return showAppDialog({ title, message, isConfirm: true, ...opts });
  }

  async function resetDefaultSpots() {
    const confirmed = await appConfirm(`Reset back to the ${DEFAULT_HUNT_CLUES.length} default clues and spots?`, 'Reset Clues?', { confirmLabel: 'Reset', isDanger: true });
    if (confirmed) {
      huntClues = DEFAULT_HUNT_CLUES.map(item => ({
        ...item,
        selectedForHunt: !item.disabled && (item.isStatic ? item.staticChecked !== false : getLetterCount(item.location) > 0)
      }));
      syncHidingSpots();
      renderSpotsList();
      syncMappingFromServer(-1, true);
      currentPreviewClue = 1;
      updateStep3SheetCounts();
      if (currentActiveStep === 2) renderCurrentCluePreview();
    }
  }

  async function clearAllSpots() {
    const confirmed = await appConfirm('Clear all hiding spots to start blank?', 'Clear All Spots?', { confirmLabel: 'Clear All', isDanger: true });
    if (confirmed) {
      huntClues.forEach((item, i) => {
        if (IS_EASTER || !item.isStatic) {
          // The Easter page has no tick boxes, so fixed spots are cleared like all the others.
          item.location = '';
          item.placeholder = `Location #${i + 1}`;
          if (IS_EASTER) {
            item.isStatic = false;
            item.staticChecked = true;
          }
        } else {
          item.staticChecked = false;
        }
        item.selectedForHunt = false;
      });
      syncHidingSpots();
      renderSpotsList();
      syncMappingFromServer(-1, true);
      currentPreviewClue = 1;
      updateStep3SheetCounts();
      if (currentActiveStep === 2) renderCurrentCluePreview();
      const firstInput = document.getElementById('spot-input-0');
      if (firstInput) firstInput.focus();
    }
  }

  function getMaxLocationLength(clueNum) {
    const active = getActiveHuntClues();
    const item = (active && active[clueNum - 1]) || huntClues[clueNum - 1] || DEFAULT_HUNT_CLUES[clueNum - 1];
    return item ? item.maxLen : 15;
  }

  function showLimitNoticeTemporarily(badge, input, maxLenOrMsg, duration = 1800, shake = false) {
    if (!badge) return;
    badge.textContent = (typeof maxLenOrMsg === 'string')
      ? maxLenOrMsg
      : `Max ${maxLenOrMsg} letters reached`;
    badge.classList.add('visible');
    if (input) input.classList.add('input-at-max');
    if (shake) {
      badge.classList.remove('limit-shake');
      void badge.offsetWidth;
      badge.classList.add('limit-shake');
      setTimeout(() => badge.classList.remove('limit-shake'), 280);
    }
    if (limitNoticeTimers.has(badge)) clearTimeout(limitNoticeTimers.get(badge));
    if (duration > 0) {
      const timer = setTimeout(() => {
        badge.classList.remove('visible');
        if (input) input.classList.remove('input-at-max');
        limitNoticeTimers.delete(badge);
      }, duration);
      limitNoticeTimers.set(badge, timer);
    } else {
      limitNoticeTimers.delete(badge);
    }
  }

  function wordFitsCurrentPuzzle(item, val) {
    if (!item) return true;
    const maxLen = item.maxLen || 15;
    if (getLetterCount(val) > maxLen) return false;
    const pid = item.puzzleId;
    if ((pid === 6 || pid === 20) && hasAnyDuplicateLetter(val)) return false;
    if (pid === 21 && (hasConsecutiveDuplicateLetters(val) || getUniqueLetterCount(val) > 9)) return false;
    return true;
  }

  function hideLimitNotice(badge, input) {
    if (!badge) return;
    if (limitNoticeTimers.has(badge)) {
      clearTimeout(limitNoticeTimers.get(badge));
      limitNoticeTimers.delete(badge);
    }
    badge.classList.remove('visible');
    if (input) input.classList.remove('input-at-max');
  }

  function handleLocationKeydown(e, maxLen, arg3, arg4) {
    let badgeEl = null;
    let slotIndex = null;
    let isStep2 = false;

    if (typeof arg3 === 'number') {
      slotIndex = arg3;
    } else if (arg3 && arg3.nodeType) {
      badgeEl = arg3;
      if (typeof arg4 === 'number') slotIndex = arg4;
      else isStep2 = true;
    }
    if (!badgeEl && !isStep2 && typeof slotIndex === 'number') {
      badgeEl = document.getElementById(`spot-limit-badge-${slotIndex}`);
    }

    if (!e.key || e.ctrlKey || e.metaKey || e.altKey) return;

    if (e.key.length === 1 && !/^[a-zA-Z ]$/.test(e.key)) {
      e.preventDefault();
      if (badgeEl) showLimitNoticeTemporarily(badgeEl, e.target, 'Letters A–Z only', 1500, true);
      showMappingToast(getInvalidLocationMessage(e.key));
      return;
    }

    if (e.key.length !== 1 || e.key === ' ') return;

    const currentVal = e.target.value || '';
    const selStart = e.target.selectionStart || 0;
    const selEnd = e.target.selectionEnd || 0;
    const nextVal = currentVal.substring(0, selStart) + e.key + currentVal.substring(selEnd);
    const maxCap = (isStep2 && !IS_EASTER) ? maxLen : ((typeof slotIndex === 'number') ? getMaxAvailableCapacityForSpot(slotIndex) : (IS_EASTER ? EASTER_MAX_LETTERS : maxLen));

    const selectedText = currentVal.substring(selStart, selEnd);
    const lettersAfterKey = getLetterCount(currentVal) - getLetterCount(selectedText) + 1;

    if (lettersAfterKey > maxCap) {
      e.preventDefault();
      if (badgeEl) showLimitNoticeTemporarily(badgeEl, e.target, maxCap, 1800, true);
      if (!isStep2) {
        showMappingToast(getMaxLengthMessage(maxCap));
      }
      return;
    }

    const targetItem = isStep2
      ? (getActiveHuntClues()[currentPreviewClue - 1] || huntClues[currentPreviewClue - 1] || DEFAULT_HUNT_CLUES[currentPreviewClue - 1])
      : (typeof slotIndex === 'number' ? huntClues[slotIndex] : null);
    const puzzleId = targetItem ? targetItem.puzzleId : (isStep2 ? currentPreviewClue : null);
    if (!IS_EASTER) {
      if (puzzleId === 6 || puzzleId === 20) {
        if (hasAnyDuplicateLetter(nextVal)) {
          e.preventDefault();
          const puzzleLabel = puzzleId === 6 ? 'Missing Letters' : 'Egg Count Wheel';
          if (badgeEl) showLimitNoticeTemporarily(badgeEl, e.target, 'No repeated letters', 1800, true);
          else showMappingToast(`${puzzleLabel} does not allow repeated letters.`);
          return;
        }
      }
      if (puzzleId === 21) {
        if (hasConsecutiveDuplicateLetters(nextVal)) {
          e.preventDefault();
          if (badgeEl) showLimitNoticeTemporarily(badgeEl, e.target, 'Double letters not allowed', 1800, true);
          else showMappingToast('Arrow Grid does not allow consecutive double letters.');
          return;
        }
        if (getUniqueLetterCount(nextVal) > 9) {
          e.preventDefault();
          if (badgeEl) showLimitNoticeTemporarily(badgeEl, e.target, 'Max 9 unique letters', 1800, true);
          else showMappingToast('Arrow Grid supports at most 9 unique letters.');
          return;
        }
      }
    }
  }

  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function renderSpotsList() {
    const list = document.getElementById('spots-list');
    if (!list) return;

    let slotNumber = 0;
    list.innerHTML = huntClues.map((item, i) => {
      const isDisabled = !!item.disabled;
      const maxCap = getMaxAvailableCapacityForSpot(i);
      const isStatic = !!item.isStatic;
      const isStaticChecked = isStatic ? (item.staticChecked !== false) : true;
      const hasText = IS_EASTER ? (getLetterCount(item.location) > 0) : (isStatic ? isStaticChecked : getLetterCount(item.location) > 0);
      const isActiveInHunt = !isDisabled && hasText;

      if (isActiveInHunt) slotNumber++;
      const clueBadgeHtml = isActiveInHunt
        ? formatSpotBadgeHtml(slotNumber, true)
        : (isDisabled ? formatSpotBadgeHtml(i + 1, false) : formatSpotBadgeHtml('—', false));

      let cardClass = '';
      if (isDisabled) cardClass = 'is-disabled';
      else if (!hasText) cardClass = 'is-dimmed';

      const readOnlyAttr = IS_EASTER
        ? (isDisabled ? 'readonly' : '')
        : ((isStatic || isDisabled) ? 'readonly' : '');
      const inputHandlers = IS_EASTER
        ? (isDisabled ? '' : `oninput="updateSpot(${i}, this.value)" onkeydown="handleLocationKeydown(event, ${maxCap}, ${i})" onblur="finalizeSpotInput(${i})"`)
        : ((isStatic || isDisabled) ? '' : `oninput="updateSpot(${i}, this.value)" onkeydown="handleLocationKeydown(event, ${maxCap}, ${i})" onblur="finalizeSpotInput(${i})"`);

      const actionBtnHtml = IS_EASTER
        ? `<button type="button" class="spot-btn spot-btn-delete" title="Clear location" onclick="clearSpotLocation(${i})" ${isDisabled ? 'disabled' : ''}>✕</button>`
        : (isStatic
          ? `<button type="button" class="spot-btn spot-btn-check ${isStaticChecked ? 'is-checked' : ''}" id="static-check-btn-${i}" role="checkbox" aria-checked="${isStaticChecked ? 'true' : 'false'}" title="${isStaticChecked ? 'Exclude this clue from hunt' : 'Include this clue in hunt'}" onclick="toggleStaticClue(${i})">${isStaticChecked ? '✓' : ''}</button>`
          : `<button type="button" class="spot-btn spot-btn-delete" title="Move clue to end" onclick="toggleClueDisabled(${i})" ${isDisabled ? 'disabled' : ''}>✕</button>`);

      return `
        <div
          class="spot-card ${cardClass}"
          id="spot-card-${i}"
          ${isDisabled ? '' : 'draggable="true"'}
          ondragstart="handleDragStart(event, ${i})"
          ondragover="handleDragOver(event)"
          ondragleave="handleDragLeave(event)"
          ondrop="handleDrop(event, ${i})"
          ondragend="handleDragEnd(event)"
        >
          <div
            class="spot-drag-handle"
            ${isDisabled ? 'title="Reorder disabled" aria-disabled="true"' : `id="spot-drag-handle-${i}" role="button" tabindex="0" aria-label="Reorder slot ${i + 1}, use Up or Down arrow keys or drag" title="Drag to reorder (or press Up/Down arrows)" onpointerdown="handleTouchDragStart(event, ${i})" onkeydown="handleDragHandleKeydown(event, ${i})"`}
          >⠿</div>
          <div class="spot-meta-col">
            <div class="spot-badge" id="spot-badge-${i}" ${isDisabled ? '' : `onpointerdown="handleTouchDragStart(event, ${i})"`}>${clueBadgeHtml}</div>
          </div>
          <div class="spot-input-wrap">
            <input
              type="text"
              class="spot-input"
              id="spot-input-${i}"
              aria-label="Hiding spot ${i + 1}"
              maxlength="${maxCap + 8}"
              placeholder="${escapeHtml(item.placeholder || `Location #${i + 1}`)}"
              value="${escapeHtml(item.location)}"
              ${readOnlyAttr}
              ${inputHandlers}
            >
            <span class="limit-notice-badge" id="spot-limit-badge-${i}" aria-live="polite"></span>
          </div>
          <div class="spot-actions">
            <button
              type="button"
              class="spot-btn spot-btn-up"
              title="Move Up"
              onclick="moveSpot(${i}, -1)"
              ${(isDisabled || i === 0 || (huntClues[i - 1] && huntClues[i - 1].disabled)) ? 'disabled' : ''}
            >▲</button>
            <button
              type="button"
              class="spot-btn spot-btn-down"
              title="Move Down"
              onclick="moveSpot(${i}, 1)"
              ${(isDisabled || i === huntClues.length - 1 || (huntClues[i + 1] && huntClues[i + 1].disabled)) ? 'disabled' : ''}
            >▼</button>
            ${actionBtnHtml}
          </div>
        </div>
      `;
    }).join('');

    if (!IS_EASTER) {
      setTimeout(() => {
        updateStep1ColumnWidth();
        updateStep1ScrollArrows();
      }, 30);
    }
  }

  function clearSpotLocation(index) {
    if (!huntClues[index]) return;
    huntClues[index].location = '';
    if (IS_EASTER) {
      huntClues[index].isStatic = false;
      huntClues[index].staticChecked = true;
      huntClues[index].selectedForHunt = false;
    }
    syncHidingSpots();
    renderSpotsList();
    syncMappingFromServer(-1, true);
    const el = document.getElementById(`spot-input-${index}`);
    if (el) el.focus();
  }

  function toggleClueDisabled(index) {
    if (!huntClues[index]) return;
    const enabledClues = huntClues.filter(c => !c.disabled);
    const targetIndex = enabledClues.length - 1;
    if (index < targetIndex) {
      const [movedItem] = huntClues.splice(index, 1);
      movedItem.location = '';
      huntClues.splice(targetIndex, 0, movedItem);
    } else {
      huntClues[index].location = '';
    }
    syncHidingSpots();
    renderSpotsList();
    syncMappingFromServer(-1, true);

    const el = document.getElementById(`spot-card-${targetIndex}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

    const activeClues = getActiveHuntClues();
    if (currentPreviewClue > activeClues.length) currentPreviewClue = Math.max(1, activeClues.length);
    if (currentActiveStep === 2) renderCurrentCluePreview();
    updateStep3SheetCounts();
  }

  function updateSpot(index, value) {
    const item = huntClues[index];
    if (!item) return;

    const input = document.getElementById(`spot-input-${index}`);
    const rawValue = value || '';
    value = sanitizeLocationInput(rawValue);
    const blockedInvalid = (value !== rawValue);
    if (input && blockedInvalid) input.value = value;

    if (!IS_EASTER) {
      if (item.puzzleId === 6 || item.puzzleId === 20) {
        if (hasAnyDuplicateLetter(value)) {
          value = stripDuplicateLetters(value);
          if (input) input.value = value;
          const puzzleLabel = item.puzzleId === 6 ? 'Missing Letters' : 'Egg Count Wheel';
          showMappingToast(`${puzzleLabel} does not allow repeated letters.`);
        }
      }
      if (item.puzzleId === 21) {
        if (hasConsecutiveDuplicateLetters(value)) {
          value = stripConsecutiveDuplicateLetters(value);
          if (input) input.value = value;
          showMappingToast('Arrow Grid does not allow consecutive double letters.');
        }
        if (getUniqueLetterCount(value) > 9) {
          value = limitToMaxUniqueLetters(value, 9);
          if (input) input.value = value;
          showMappingToast('Arrow Grid supports at most 9 unique letters.');
        }
      }
    }

    const maxCap = getMaxAvailableCapacityForSpot(index);
    let wasTruncated = false;
    if (getLetterCount(value) > maxCap) {
      value = limitToMaxLetters(value, maxCap);
      if (input) input.value = value;
      wasTruncated = true;
    }

    item.location = value;
    updateSpotsListDOMInPlace(index);
    syncHidingSpots();
    scheduleMappingSync(index);

    if (blockedInvalid) {
      showLimitNoticeTemporarily(document.getElementById(`spot-limit-badge-${index}`), document.getElementById(`spot-input-${index}`), 'Letters A–Z only', 1500, true);
      showMappingToast(getInvalidLocationMessage(rawValue));
    } else if (wasTruncated) {
      showMappingToast(getMaxLengthMessage(maxCap));
    }

    if (currentActiveStep === 2) renderCurrentCluePreview();
  }

  function finalizeSpotInput(index) {
    const item = huntClues[index];
    if (!item || (!IS_EASTER && item.isStatic) || item.disabled) return;
    const cleaned = normalizeLocationCanonical(item.location);
    if (cleaned !== item.location) updateSpot(index, cleaned);
    else syncMappingFromServer(-1, true);
  }

  function moveSpot(index, delta) {
    if (huntClues[index] && huntClues[index].disabled) return;
    const target = index + delta;
    if (target < 0 || target >= huntClues.length || (huntClues[target] && huntClues[target].disabled)) return;
    const item = huntClues.splice(index, 1)[0];
    huntClues.splice(target, 0, item);
    syncHidingSpots();
    renderSpotsList();
    syncMappingFromServer(-1, true);
    const el = document.getElementById(`spot-card-${target}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function handleDragHandleKeydown(e, index) {
    if (!e) return;
    let delta = 0;
    if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') delta = -1;
    else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') delta = 1;
    if (!delta) return;
    e.preventDefault();
    const target = index + delta;
    if (target < 0 || target >= huntClues.length || (huntClues[target] && huntClues[target].disabled)) return;
    moveSpot(index, delta);
    const nextHandle = document.getElementById(`spot-drag-handle-${target}`);
    if (nextHandle) nextHandle.focus();
  }

  function handleDragStart(e, index) {
    draggedIndex = index;
    e.dataTransfer.effectAllowed = 'move';
    const card = document.getElementById(`spot-card-${index}`);
    if (card) card.classList.add('dragging');
  }

  function handleDragOver(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const card = e.currentTarget.closest('.spot-card');
    if (card) card.classList.add('drag-over');
  }

  function handleDragLeave(e) {
    const card = e.currentTarget.closest('.spot-card');
    if (card) card.classList.remove('drag-over');
  }

  function handleDrop(e, targetIndex) {
    e.preventDefault();
    const card = e.currentTarget.closest('.spot-card');
    if (card) card.classList.remove('drag-over');
    if (draggedIndex === null || draggedIndex === targetIndex) return;
    const enabledClues = huntClues.filter(c => !c.disabled);
    if (targetIndex >= enabledClues.length || draggedIndex >= enabledClues.length) return;
    const item = huntClues.splice(draggedIndex, 1)[0];
    huntClues.splice(targetIndex, 0, item);
    draggedIndex = null;
    syncHidingSpots();
    renderSpotsList();
    syncMappingFromServer(-1, true);
  }

  function cleanupTouchDrag() {
    if (!touchDragState) return;
    window.removeEventListener('pointermove', handleTouchDragMove);
    window.removeEventListener('pointerup', handleTouchDragEnd);
    window.removeEventListener('pointercancel', handleTouchDragCancel);
    if (touchDragState.ghost && touchDragState.ghost.parentNode) {
      touchDragState.ghost.parentNode.removeChild(touchDragState.ghost);
    }
    document.querySelectorAll('.spot-card').forEach(c => {
      c.classList.remove('dragging', 'drag-over');
    });
    touchDragState = null;
  }

  function handleTouchDragStart(e, index) {
    if (!e || e.pointerType === 'mouse') return;
    const item = huntClues[index];
    if (!item || item.disabled) return;
    const card = document.getElementById(`spot-card-${index}`);
    if (!card) return;
    e.preventDefault();
    e.stopPropagation();
    cleanupTouchDrag();

    const rect = card.getBoundingClientRect();
    const ghost = card.cloneNode(true);
    ghost.removeAttribute('id');
    ghost.querySelectorAll('[id]').forEach(n => n.removeAttribute('id'));
    ghost.style.position = 'fixed';
    ghost.style.left = `${rect.left}px`;
    ghost.style.top = `${rect.top}px`;
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    ghost.style.zIndex = '99999';
    ghost.style.pointerEvents = 'none';
    ghost.style.opacity = '0.92';
    ghost.style.boxShadow = '0 14px 32px rgba(124, 58, 237, 0.28)';
    ghost.style.borderColor = 'var(--primary-color)';
    ghost.style.transform = 'scale(1.02)';
    ghost.style.margin = '0';
    document.body.appendChild(ghost);

    card.classList.add('dragging');
    touchDragState = {
      index,
      pointerId: e.pointerId,
      offsetX: e.clientX - rect.left,
      offsetY: e.clientY - rect.top,
      targetIndex: index,
      ghost
    };
    window.addEventListener('pointermove', handleTouchDragMove, { passive: false });
    window.addEventListener('pointerup', handleTouchDragEnd);
    window.addEventListener('pointercancel', handleTouchDragCancel);
  }

  function handleTouchDragMove(e) {
    if (!touchDragState || e.pointerId !== touchDragState.pointerId) return;
    e.preventDefault();
    const { ghost, offsetX, offsetY, index } = touchDragState;
    if (ghost) {
      ghost.style.left = `${e.clientX - offsetX}px`;
      ghost.style.top = `${e.clientY - offsetY}px`;
    }
    const el = document.elementFromPoint(e.clientX, e.clientY);
    const overCard = el ? el.closest('.spot-card') : null;
    let nextTarget = index;
    document.querySelectorAll('.spot-card.drag-over').forEach(c => c.classList.remove('drag-over'));
    if (overCard && overCard.id && overCard.id.startsWith('spot-card-') && !overCard.classList.contains('is-disabled')) {
      const idx = parseInt(overCard.id.replace('spot-card-', ''), 10);
      const enabledClues = huntClues.filter(c => !c.disabled);
      if (!Number.isNaN(idx) && idx < enabledClues.length && huntClues[idx] && !huntClues[idx].disabled) {
        nextTarget = idx;
        if (idx !== index) overCard.classList.add('drag-over');
      }
    }
    touchDragState.targetIndex = nextTarget;
  }

  function handleTouchDragEnd(e) {
    if (!touchDragState || e.pointerId !== touchDragState.pointerId) return;
    const { index, targetIndex } = touchDragState;
    cleanupTouchDrag();
    if (targetIndex !== index && targetIndex >= 0) {
      const enabledClues = huntClues.filter(c => !c.disabled);
      if (targetIndex < enabledClues.length && index < enabledClues.length) {
        const moved = huntClues.splice(index, 1)[0];
        huntClues.splice(targetIndex, 0, moved);
        syncHidingSpots();
        renderSpotsList();
        syncMappingFromServer(-1, true);
      }
    }
  }

  function handleTouchDragCancel(e) {
    if (!touchDragState || e.pointerId !== touchDragState.pointerId) return;
    cleanupTouchDrag();
  }

  function handleDragEnd() {
    draggedIndex = null;
    document.querySelectorAll('.spot-card').forEach(c => {
      c.classList.remove('dragging', 'drag-over');
    });
  }

  function updateStep1ColumnWidth() {
    const viewport = document.getElementById('spots-scroll-viewport');
    const list = document.getElementById('spots-list');
    if (!viewport || !list) return;
    if (window.innerWidth <= 950) {
      list.style.height = 'auto';
      viewport.style.removeProperty('--step1-col-w');
      return;
    }
    const w = viewport.clientWidth;
    if (w > 0) {
      const gap = Math.max(8, Math.min(14, window.innerWidth * 0.012));
      const colW = (w - (2 * gap)) / 3;
      viewport.style.setProperty('--step1-col-w', `${colW.toFixed(2)}px`);
    }
    if (window.innerWidth <= 1024) {
      list.style.height = 'auto';
      return;
    }
    const h = viewport.clientHeight;
    if (h > 100) list.style.height = `${h}px`;
  }

  function scrollStep1Clues(direction) {
    const viewport = document.getElementById('spots-scroll-viewport');
    if (!viewport) return;
    const w = viewport.clientWidth;
    const gap = Math.max(8, Math.min(14, window.innerWidth * 0.012));
    const colStep = ((w - (2 * gap)) / 3) + gap;
    viewport.scrollBy({ left: direction * colStep, behavior: 'smooth' });
    setTimeout(updateStep1ScrollArrows, 150);
    setTimeout(updateStep1ScrollArrows, 350);
    setTimeout(updateStep1ScrollArrows, 550);
  }

  function updateStep1ScrollArrows() {
    const viewport = document.getElementById('spots-scroll-viewport');
    const leftBtn = document.getElementById('step1-scroll-left');
    const rightBtn = document.getElementById('step1-scroll-right');
    if (!viewport || !leftBtn || !rightBtn) return;
    const maxScroll = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
    leftBtn.classList.toggle('is-hidden', viewport.scrollLeft <= 5);
    rightBtn.classList.toggle('is-hidden', viewport.scrollLeft >= maxScroll - 5 || maxScroll <= 5);
  }

  function updateStep3SheetCounts() {
    const activeClues = getActiveHuntClues();
    const count = (activeClues.length > 0 ? activeClues.length : 1) + 2;
    const halfCount = Math.ceil(count / 2);
    const portCountEl = document.getElementById('sheet-count-portrait');
    const landCountEl = document.getElementById('sheet-count-landscape');
    if (portCountEl) portCountEl.textContent = `${count} Sheets`;
    if (landCountEl) landCountEl.textContent = `${halfCount} Sheets`;
  }

  function navigateToStep(stepNum) {
    currentActiveStep = stepNum;
    document.querySelectorAll('.step-panel').forEach(p => { p.style.display = 'none'; });
    const panel = document.getElementById(`panel-step-${stepNum}`);
    if (panel) panel.style.display = '';
    if (stepNum !== 2) cancelStep2PreviewLoad();
    if (stepNum !== 3) cancelStep3PrintOverlay();
    if (stepNum === 1) {
      renderSpotsList();
      setTimeout(updateStep1ColumnWidth, 30);
      setTimeout(updateStep1ScrollArrows, 50);
    }
    if (stepNum === 2) {
      switchCluePreview(currentPreviewClue);
      setTimeout(updateClueStageScale, 50);
      setTimeout(updateClueStageScale, 200);
    }
    if (stepNum === 3) {
      updateStep3SheetCounts();
    }
    document.querySelectorAll('.step-item').forEach((el, i) => {
      const num = i + 1;
      el.classList.remove('active', 'completed');
      if (num < stepNum) el.classList.add('completed');
      else if (num === stepNum) el.classList.add('active');
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function getCanonicalSpotKey(raw) {
    const lower = String(raw || '').replace(/\s+/g, ' ').trim().toLowerCase();
    return SPOT_ALIASES[lower] || lower;
  }

  function getDuplicateSpotNames(clues) {
    const seen = new Map();
    const groups = new Map();
    for (const c of clues) {
      const raw = String((c && c.location) || '').replace(/\s+/g, ' ').trim();
      if (!raw) continue;
      const key = getCanonicalSpotKey(raw);
      if (seen.has(key)) {
        const names = groups.get(key) || [seen.get(key)];
        if (!names.some(n => n.toLowerCase() === raw.toLowerCase())) names.push(raw);
        groups.set(key, names);
      } else {
        seen.set(key, raw);
      }
    }
    return [...groups.values()].map(names => names.join(' / '));
  }

  function buildDuplicateSignature(validClues) {
    return validClues.map(c => getCanonicalSpotKey(c.location)).join('|');
  }

  async function confirmDuplicatesIfNeeded(validClues) {
    const duplicateSpots = getDuplicateSpotNames(validClues);
    if (duplicateSpots.length === 0) {
      approvedDuplicateSignature = null;
      return true;
    }
    const sig = buildDuplicateSignature(validClues);
    if (sig === approvedDuplicateSignature) return true;
    const proceed = await appConfirm(
      `Duplicate hiding spot${duplicateSpots.length > 1 ? 's' : ''} found: ${duplicateSpots.join(', ')}.\n\nPlayers may find multiple clues at the same spot and skip a step.`,
      'Duplicate Hiding Spots',
      { confirmLabel: 'Continue Anyway', cancelLabel: 'Edit Spots' }
    );
    if (proceed) approvedDuplicateSignature = sig;
    return proceed;
  }

  async function proceedToStep2() {
    canonicalizeNonStaticLocations();
    const validClues = huntClues.filter(c => {
      if (c.disabled) return false;
      if (IS_EASTER && getLetterCount(c.location) === 0) return false;
      if (c.isStatic) return c.staticChecked !== false;
      return getLetterCount(c.location) > 0;
    });

    if (validClues.length === 0) {
      await appAlert('Please enter at least one hiding spot location!', 'Missing Hiding Spot');
      const firstInput = document.getElementById('spot-input-0');
      if (firstInput) firstInput.focus();
      return;
    }

    if (!(await confirmDuplicatesIfNeeded(validClues))) return;

    huntClues.forEach(c => { c.selectedForHunt = validClues.includes(c); });
    if (currentPreviewClue > validClues.length) currentPreviewClue = 1;
    saveLocalHuntState();
    await syncMappingFromServer(-1, false);
    navigateToStep(2);
  }

  function goBackToStep1() {
    navigateToStep(1);
  }

  async function proceedToStep3() {
    canonicalizeNonStaticLocations();
    if (currentActiveStep === 2) {
      const currentActive = getActiveHuntClues();
      const emptyIdx = currentActive.findIndex(c => !c.isStatic && getLetterCount(c.location) === 0);
      if (emptyIdx !== -1) {
        const clueNum = emptyIdx + 1;
        await appAlert(`Please enter an answer for Clue ${clueNum} before proceeding to download.`, 'Answer Required');
        switchCluePreview(clueNum);
        const input = document.getElementById('preview-clue-input');
        if (input) {
          input.focus();
          input.select();
        }
        return;
      }
    }

    const validClues = huntClues.filter(c => {
      if (c.disabled) return false;
      if (IS_EASTER && getLetterCount(c.location) === 0) return false;
      if (c.isStatic) return c.staticChecked !== false;
      return getLetterCount(c.location) > 0;
    });
    if (validClues.length === 0) {
      await appAlert('Please enter at least one hiding spot location!', 'Missing Hiding Spot');
      navigateToStep(1);
      const firstInput = document.getElementById('spot-input-0');
      if (firstInput) firstInput.focus();
      return;
    }

    if (!(await confirmDuplicatesIfNeeded(validClues))) return;

    if (IS_EASTER && validClues.some(c => !c.isStatic && !wordFitsCurrentPuzzle(c, c.location))) {
      await syncMappingFromServer(-1, false);
    }

    huntClues.forEach(c => { c.selectedForHunt = validClues.includes(c); });
    saveLocalHuntState();
    navigateToStep(3);
  }

  function goBackToStep2() {
    navigateToStep(2);
  }

  function getTotalCluesCount() {
    const active = getActiveHuntClues();
    return (active && active.length > 0) ? active.length : 1;
  }

  function navigateCluePreview(delta) {
    const total = getTotalCluesCount();
    let next = currentPreviewClue + delta;
    if (next < 1) next = total;
    if (next > total) next = 1;
    switchCluePreview(next);
  }

  function syncPreviewInputMeta(item, clueNum) {
    const isStatic = !!(item && item.isStatic);
    const label = document.getElementById('preview-clue-label');
    const input = document.getElementById('preview-clue-input');
    const locVal = (item && typeof item.location === 'string') ? item.location : '';
    const placeholderVal = item ? (item.placeholder || `Location #${clueNum}`) : `Location #${clueNum}`;
    const maxLen = item ? item.maxLen : 15;

    if (input) {
      input.maxLength = (IS_EASTER && !isStatic) ? (EASTER_MAX_LETTERS + 8) : (maxLen + 8);
      input.value = locVal;
      input.placeholder = placeholderVal;
      input.disabled = isStatic;
      if (isStatic) {
        input.classList.add('is-static-locked');
        input.title = 'Go back to hiding spots step to edit';
      } else {
        input.classList.remove('is-static-locked');
        input.title = '';
      }
    }
    if (label) {
      label.textContent = isStatic
        ? `Answer #${clueNum} (Go back to hiding spots step to edit):`
        : `Answer #${clueNum}:`;
    }
  }

  function switchCluePreview(clueNum) {
    const total = getTotalCluesCount();
    if (clueNum < 1) clueNum = 1;
    if (clueNum > total) clueNum = total;
    currentPreviewClue = clueNum;

    const titleEl = document.getElementById('clue-stepper-title');
    if (titleEl) titleEl.textContent = `Clue ${clueNum} of ${total}`;

    const idx = clueNum - 1;
    const activeClues = getActiveHuntClues();
    const item = activeClues[idx] || DEFAULT_HUNT_CLUES[idx];
    const input = document.getElementById('preview-clue-input');

    syncPreviewInputMeta(item, clueNum);
    hideLimitNotice(document.getElementById('preview-clue-limit-badge'), input);

    renderCurrentCluePreview();
    updateClueStageScale();
  }

  function updateClueStageScale() {
    const paper = document.getElementById('clue-preview-card-paper');
    const wrap = document.getElementById('clue-card-stage-wrap');
    const step2 = document.getElementById('panel-step-2');
    const stage = document.querySelector('.step3-card-column');
    const mat = document.querySelector('.step3-studio-mat');
    if (!paper || !step2 || step2.style.display === 'none' || !stage) return;

    const baseCardW = 480;
    const baseCardH = 480 * (3508 / 2480);
    let finalScale = 1.0;

    if (window.innerWidth <= 950) {
      const matEl = mat || stage;
      const cs = (matEl && typeof window.getComputedStyle === 'function') ? window.getComputedStyle(matEl) : null;
      const padX = cs ? ((parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0)) : 16;
      const rawW = (matEl && matEl.clientWidth) ? (matEl.clientWidth - padX) : (window.innerWidth - 44);
      finalScale = Math.min(Math.max(180, Math.floor(rawW)) / baseCardW, 1.0);
    } else {
      const matEl = mat || stage;
      const rect = matEl.getBoundingClientRect();
      const availH = Math.max(260, window.innerHeight - rect.top - 44);
      const heightScale = Math.max(240, availH - 32) / baseCardH;
      const availW = Math.max(300, (matEl.clientWidth || stage.clientWidth) - 40);
      const widthScale = availW / baseCardW;
      finalScale = Math.max(0.55, Math.min(widthScale, heightScale, 1.85));
    }

    const cardW = baseCardW * finalScale;
    const cardH = baseCardH * finalScale;
    paper.style.transform = '';
    paper.style.zoom = '';
    if (wrap) {
      wrap.style.width = `${cardW.toFixed(1)}px`;
      wrap.style.height = `${cardH.toFixed(1)}px`;
    }
    maybeUpgradeStep2PreviewResolution(cardW);
  }

  function handleAppResize() {
    if (appResizeRafId) cancelAnimationFrame(appResizeRafId);
    appResizeRafId = requestAnimationFrame(() => {
      if (currentActiveStep === 1) {
        updateStep1ColumnWidth();
        updateStep1ScrollArrows();
      } else if (currentActiveStep === 2) {
        updateClueStageScale();
      }
    });
  }

  window.addEventListener('resize', handleAppResize, { passive: true });
  window.addEventListener('orientationchange', () => { setTimeout(handleAppResize, 150); });
  window.addEventListener('keydown', (e) => {
    if (isAppDialogOpen()) {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeAppDialog(false);
      }
      return;
    }
    if (e.key === 'Escape') cancelStep3PrintOverlay();
    const step2 = document.getElementById('panel-step-2');
    if (step2 && step2.style.display !== 'none') {
      if (document.activeElement && (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA')) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); navigateCluePreview(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); navigateCluePreview(1); }
    }
  });

  function setCluePreviewMode(mode) {
    cluePreviewMode = mode;
    const btnGame = document.getElementById('btn-mode-game');
    const btnAns = document.getElementById('btn-mode-answer');
    if (btnGame) btnGame.classList.toggle('active', mode === 'game');
    if (btnAns) btnAns.classList.toggle('active', mode === 'answer');
    renderCurrentCluePreview();
  }

  function updatePreviewLimitNotice(val, maxLen, wasTruncated = false, blockedDuplicate = false, blockedUnique = false, blockedInvalid = false) {
    const badge = document.getElementById('preview-clue-limit-badge');
    const input = document.getElementById('preview-clue-input');
    if (!badge) return;
    if (blockedInvalid) showLimitNoticeTemporarily(badge, input, 'Letters A–Z only', 1500, true);
    else if (blockedDuplicate) showLimitNoticeTemporarily(badge, input, 'No duplicate letters', 1500, true);
    else if (blockedUnique) showLimitNoticeTemporarily(badge, input, 'Max 9 unique letters', 1500, true);
    else if (wasTruncated) showLimitNoticeTemporarily(badge, input, maxLen, 1500, true);
    else hideLimitNotice(badge, input);
  }

  function handleLiveSpotInput(val) {
    const input = document.getElementById('preview-clue-input');
    const rawVal = val || '';
    val = sanitizeLocationInput(rawVal);
    const blockedInvalid = (val !== rawVal);
    if (input && blockedInvalid) input.value = val;

    const idx = currentPreviewClue - 1;
    const activeClues = getActiveHuntClues();
    const item = activeClues[idx] || huntClues[idx] || DEFAULT_HUNT_CLUES[idx];
    const puzzleId = item ? item.puzzleId : currentPreviewClue;
    if (item && item.isStatic) return;
    const maxLen = item ? item.maxLen : 15;
    let blockedDuplicate = false;
    let blockedUnique = false;
    let wasTruncated = false;
    let needsRemap = false;
    if (IS_EASTER) {
      if (getLetterCount(val) > EASTER_MAX_LETTERS) {
        val = limitToMaxLetters(val, EASTER_MAX_LETTERS);
        if (input) input.value = val;
        wasTruncated = true;
      }
      needsRemap = getLetterCount(val) > 0 && !wordFitsCurrentPuzzle(item, val);
    } else {
      if ((puzzleId === 6 || puzzleId === 20) && hasAnyDuplicateLetter(val)) {
        val = stripDuplicateLetters(val);
        if (input) input.value = val;
        blockedDuplicate = true;
      }
      if (puzzleId === 21 && hasConsecutiveDuplicateLetters(val)) {
        val = stripConsecutiveDuplicateLetters(val);
        if (input) input.value = val;
        blockedDuplicate = true;
      }
      if (puzzleId === 21 && getUniqueLetterCount(val) > 9) {
        val = limitToMaxUniqueLetters(val, 9);
        if (input) input.value = val;
        blockedUnique = true;
      }
      if (getLetterCount(val) > maxLen) {
        val = limitToMaxLetters(val, maxLen);
        if (input) input.value = val;
        wasTruncated = true;
      }
    }

    if (item) {
      item.location = val;
      const huntIdx = huntClues.indexOf(item);
      if (huntIdx !== -1) {
        const step1Input = document.getElementById(`spot-input-${huntIdx}`);
        if (step1Input) step1Input.value = val;
      }
    }
    syncHidingSpots();
    if (needsRemap) {
      showLimitNoticeTemporarily(document.getElementById('preview-clue-limit-badge'), input, 'Updates puzzle when done', 0, false);
      if (blockedInvalid) showMappingToast(getInvalidLocationMessage(rawVal));
      return;
    }
    updatePreviewLimitNotice(val, IS_EASTER ? EASTER_MAX_LETTERS : maxLen, wasTruncated, blockedDuplicate, blockedUnique, blockedInvalid);
    if (blockedInvalid) showMappingToast(getInvalidLocationMessage(rawVal));

    renderCurrentCluePreview(true);
  }

  async function finalizeLiveSpotInput() {
    const expectedClueNum = currentPreviewClue;
    const idx = expectedClueNum - 1;
    const activeClues = getActiveHuntClues();
    const item = activeClues[idx] || huntClues[idx];
    if (!item || item.isStatic) return;
    const cleaned = normalizeLocationCanonical(item.location);
    if (cleaned !== item.location) {
      const input = document.getElementById('preview-clue-input');
      if (input && currentPreviewClue === expectedClueNum) input.value = cleaned;
      item.location = cleaned;
      const huntIdx = huntClues.indexOf(item);
      if (huntIdx !== -1) {
        const step1Input = document.getElementById(`spot-input-${huntIdx}`);
        if (step1Input) step1Input.value = cleaned;
      }
      syncHidingSpots();
    }
    const needsRemap = IS_EASTER && getLetterCount(item.location) > 0 && !wordFitsCurrentPuzzle(item, item.location);
    const wasStatic = !!item.isStatic;
    const applied = await syncMappingFromServer(-1, false);
    if (!applied || currentActiveStep !== 2 || currentPreviewClue !== expectedClueNum) return;
    const updatedItem = getActiveHuntClues()[expectedClueNum - 1];
    if (!updatedItem || updatedItem !== item) return;
    if (needsRemap || !!updatedItem.isStatic !== wasStatic) {
      syncPreviewInputMeta(updatedItem, expectedClueNum);
    }
    if (needsRemap) {
      hideLimitNotice(document.getElementById('preview-clue-limit-badge'), document.getElementById('preview-clue-input'));
      renderCurrentCluePreview(false);
    } else if (!!updatedItem.isStatic !== wasStatic) {
      renderCurrentCluePreview(false);
    }
  }

  function getStep2PreviewTargetWidth(overrideCssW) {
    const wrap = document.getElementById('clue-card-stage-wrap');
    const cssW = (typeof overrideCssW === 'number' && overrideCssW > 0)
      ? overrideCssW
      : ((wrap && parseFloat(wrap.style.width)) || (wrap && wrap.clientWidth) || 480);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const snapped = Math.ceil((cssW * dpr) / 80) * 80;
    return Math.max(1200, Math.min(snapped, 1920));
  }

  function maybeUpgradeStep2PreviewResolution(cssW) {
    const liveCanvas = document.getElementById('clue-preview-canvas');
    if (!liveCanvas || !lastPreviewCard) return;
    const neededW = getStep2PreviewTargetWidth(cssW);
    if (liveCanvas.width >= neededW) return;
    if (step2ResUpgradeTimer) clearTimeout(step2ResUpgradeTimer);
    step2ResUpgradeTimer = setTimeout(async () => {
      step2ResUpgradeTimer = null;
      if (currentActiveStep === 2 && lastPreviewCard) {
        const mySeq = step2CanvasSeq;
        const offscreen = await global.CanvasPlayer.playDisplayList(lastPreviewCard, neededW, null);
        if (mySeq !== step2CanvasSeq) {
          if (global.DirectPdfEngine) global.DirectPdfEngine.releaseCanvas(offscreen);
          return;
        }
        const root = document.getElementById('clue-preview-content-root');
        if (root) {
          offscreen.id = 'clue-preview-canvas';
          offscreen.style.cssText = 'display:block;width:100%;height:100%;';
          root.innerHTML = '';
          root.appendChild(offscreen);
        }
      }
    }, 180);
  }

  function getOverlayEls(prefix) {
    return {
      overlay: document.getElementById(prefix === 'step2' ? 'step2-preview-overlay' : 'step3-print-overlay'),
      titleEl: document.getElementById(prefix + '-overlay-title'),
      pctEl: document.getElementById(prefix + '-overlay-pct'),
      fillEl: document.getElementById(prefix + '-overlay-fill'),
      trackEl: document.getElementById(prefix + '-overlay-track'),
      countEl: document.getElementById(prefix + '-overlay-count'),
      subEl: document.getElementById(prefix + '-overlay-sub'),
      actionsEl: document.getElementById(prefix + '-overlay-actions')
    };
  }

  function hideStep2PreviewOverlay() {
    const { overlay, fillEl, subEl, countEl } = getOverlayEls('step2');
    if (overlay) overlay.style.display = 'none';
    if (fillEl) fillEl.classList.remove('is-indeterminate');
    if (subEl) subEl.style.display = 'none';
    if (countEl) countEl.style.display = 'none';
  }

  function cancelStep2PreviewLoad() {
    step2CanvasSeq += 1;
    if (step2CanvasTimer) { clearTimeout(step2CanvasTimer); step2CanvasTimer = null; }
    if (step2CanvasOverlayTimer) { clearTimeout(step2CanvasOverlayTimer); step2CanvasOverlayTimer = null; }
    if (step2ResUpgradeTimer) { clearTimeout(step2ResUpgradeTimer); step2ResUpgradeTimer = null; }
    if (step2FetchController) { try { step2FetchController.abort(); } catch (_) {} step2FetchController = null; }
    hideStep2PreviewOverlay();
  }

  function renderCurrentCluePreview(isTyping = false) {
    const root = document.getElementById('clue-preview-content-root');
    if (!root) return;
    const activeClues = getActiveHuntClues();
    if (!activeClues.length) return;
    const cardIndex = Math.max(0, Math.min(currentPreviewClue - 1, activeClues.length - 1));
    const isAnswer = (cluePreviewMode === 'answer');
    const themeId = AppState.selectedTheme || 1;

    if (step2CanvasTimer) { clearTimeout(step2CanvasTimer); step2CanvasTimer = null; }
    if (step2CanvasOverlayTimer) { clearTimeout(step2CanvasOverlayTimer); step2CanvasOverlayTimer = null; }
    if (step2FetchController) { try { step2FetchController.abort(); } catch (_) {} step2FetchController = null; }
    const mySeq = ++step2CanvasSeq;

    const cacheKey = buildPreviewCacheKey(themeId, isAnswer, cardIndex);
    const cachedCard = getCachedPreviewCard(cacheKey);
    const delayMs = cachedCard ? 0 : (isTyping ? 220 : 120);

    step2CanvasOverlayTimer = setTimeout(() => {
      if (mySeq !== step2CanvasSeq) return;
      const { overlay, titleEl, pctEl, trackEl, fillEl, countEl, subEl, actionsEl } = getOverlayEls('step2');
      if (titleEl) titleEl.textContent = 'Loading card...';
      if (pctEl) pctEl.style.display = 'none';
      if (trackEl) trackEl.style.display = '';
      if (fillEl) fillEl.classList.add('is-indeterminate');
      if (countEl) countEl.style.display = 'none';
      if (subEl) subEl.style.display = 'none';
      if (actionsEl) actionsEl.style.display = 'none';
      if (overlay) overlay.style.display = 'flex';
    }, 180);

    step2CanvasTimer = setTimeout(async () => {
      step2CanvasTimer = null;
      const controller = (!cachedCard && typeof AbortController !== 'undefined') ? new AbortController() : null;
      if (controller) step2FetchController = controller;
      try {
        await global.CanvasPlayer.loadAllFonts();
        let card = cachedCard;
        if (!card) {
          const res = await apiPost('/api/preview-card', {
            edition: EDITION,
            themeId,
            isAnswer,
            cardIndex,
            clues: minifyCluesForApi()
          }, controller ? controller.signal : null);
          if (mySeq !== step2CanvasSeq) return;
          card = res.card;
          setCachedPreviewCard(cacheKey, card);
        }
        if (controller && step2FetchController === controller) step2FetchController = null;
        if (mySeq !== step2CanvasSeq) return;
        lastPreviewCard = card;
        const targetW = getStep2PreviewTargetWidth();
        const offscreen = await global.CanvasPlayer.playDisplayList(card, targetW, null);
        if (mySeq !== step2CanvasSeq) {
          if (global.DirectPdfEngine) global.DirectPdfEngine.releaseCanvas(offscreen);
          return;
        }
        offscreen.id = 'clue-preview-canvas';
        offscreen.style.cssText = 'display:block;width:100%;height:100%;';
        root.innerHTML = '';
        root.appendChild(offscreen);
        if (step2CanvasOverlayTimer) { clearTimeout(step2CanvasOverlayTimer); step2CanvasOverlayTimer = null; }
        hideStep2PreviewOverlay();
      } catch (err) {
        if (controller && step2FetchController === controller) step2FetchController = null;
        if (mySeq !== step2CanvasSeq || (err && err.name === 'AbortError')) return;
        if (step2CanvasOverlayTimer) { clearTimeout(step2CanvasOverlayTimer); step2CanvasOverlayTimer = null; }
        const { overlay, titleEl, trackEl, fillEl, subEl, actionsEl } = getOverlayEls('step2');
        if (titleEl) titleEl.textContent = 'Preview failed';
        if (trackEl) trackEl.style.display = 'none';
        if (fillEl) fillEl.classList.remove('is-indeterminate');
        if (subEl) { subEl.textContent = (err && err.message) ? err.message : 'Unable to render this card.'; subEl.style.display = ''; }
        if (actionsEl) {
          actionsEl.innerHTML = '<button type="button" class="loading-overlay-btn primary" onclick="renderCurrentCluePreview()">Try Again</button><button type="button" class="loading-overlay-btn" onclick="cancelStep2PreviewLoad()">Close</button>';
          actionsEl.style.display = 'flex';
        }
        if (overlay) overlay.style.display = 'flex';
      }
    }, delayMs);
  }

  function selectPrintLayout(layout) {
    PrintState.layout = (layout === 'landscape') ? 'landscape' : 'portrait';
    const portCard = document.getElementById('layout-card-portrait');
    const landCard = document.getElementById('layout-card-landscape');
    const portInd = document.getElementById('layout-indicator-portrait');
    const landInd = document.getElementById('layout-indicator-landscape');
    if (portCard) portCard.classList.toggle('selected', PrintState.layout === 'portrait');
    if (landCard) landCard.classList.toggle('selected', PrintState.layout === 'landscape');
    if (portInd) portInd.textContent = PrintState.layout === 'portrait' ? '✓ Selected' : 'Select';
    if (landInd) landInd.textContent = PrintState.layout === 'landscape' ? '✓ Selected' : 'Select';
    saveLocalHuntState();
  }

  function setStep3ButtonsLocked(locked) {
    const a = document.getElementById('btn-download-answer');
    const g = document.getElementById('btn-download-print');
    if (a) a.disabled = !!locked;
    if (g) g.disabled = !!locked;
  }

  async function acquireExportWakeLock() {
    try {
      if (navigator.wakeLock && typeof navigator.wakeLock.request === 'function' && !exportWakeLock) {
        exportWakeLock = await navigator.wakeLock.request('screen');
        exportWakeLock.addEventListener('release', () => { exportWakeLock = null; });
      }
    } catch (_) { exportWakeLock = null; }
  }

  function releaseExportWakeLock() {
    const lock = exportWakeLock;
    exportWakeLock = null;
    if (lock && typeof lock.release === 'function') lock.release().catch(() => {});
  }

  function cancelStep3PrintOverlay() {
    Step3PrintState.pdfCancelled = true;
    Step3PrintState.runId += 1;
    Step3PrintState.isOverlayOpen = false;
    releaseExportWakeLock();
    const overlay = document.getElementById('step3-print-overlay');
    if (overlay) overlay.style.display = 'none';
    if (!Step3PrintState.isPrinting) setStep3ButtonsLocked(false);
  }

  async function executePureCanvasExport(mode, myRunId) {
    if (Step3PrintState.isPrinting) return;
    const activeRunId = (typeof myRunId === 'number') ? myRunId : ++Step3PrintState.runId;
    const isAnswer = (mode === 'answer');
    const baseFilename = 'Easter-' + (isAnswer ? 'Answers' : 'Clues') + '-Design' + (AppState.selectedTheme || 1) + '-A4';
    const layout = (PrintState.layout === 'landscape') ? 'landscape' : 'portrait';

    Step3PrintState.pdfCancelled = false;
    Step3PrintState.isPrinting = true;
    Step3PrintState.isOverlayOpen = true;
    setStep3ButtonsLocked(true);
    acquireExportWakeLock();

    const { overlay, titleEl, pctEl, fillEl, trackEl, countEl, subEl, actionsEl } = getOverlayEls('step3');
    if (overlay) overlay.style.display = 'flex';
    if (titleEl) titleEl.textContent = 'Preparing your PDF...';
    if (pctEl) { pctEl.textContent = '0%'; pctEl.style.display = ''; }
    if (fillEl) fillEl.style.width = '0%';
    if (trackEl) trackEl.style.display = '';
    if (countEl) { countEl.textContent = 'Starting...'; countEl.style.display = ''; }
    if (subEl) { subEl.textContent = 'Keep this tab open until your download starts.'; subEl.style.display = ''; }
    if (actionsEl) {
      actionsEl.innerHTML = '<button type="button" class="loading-overlay-btn" onclick="cancelStep3PrintOverlay()">Cancel</button>';
      actionsEl.style.display = 'flex';
    }

    try {
      if (!global.DirectPdfEngine || !global.CanvasPlayer) throw new Error('PDF export engine failed to load.');
      const themeId = AppState.selectedTheme || 1;
      const deckKey = buildDeckCacheKey(themeId, isAnswer);
      let deck = (lastDeckCache.key === deckKey && lastDeckCache.deck) ? lastDeckCache.deck : null;
      if (!deck) {
        deck = await apiPost('/api/render-deck', {
          edition: EDITION,
          themeId,
          isAnswer,
          horVersion: 2,
          clues: minifyCluesForApi()
        });
        if (Step3PrintState.pdfCancelled || activeRunId !== Step3PrintState.runId) return;
        lastDeckCache = { key: deckKey, deck };
      }

      if (Array.isArray(deck.assets) && deck.assets.length > 0 && typeof global.CanvasPlayer.preloadAssets === 'function') {
        if (countEl) countEl.textContent = 'Loading images...';
        await global.CanvasPlayer.preloadAssets(deck.assets, 6);
        if (Step3PrintState.pdfCancelled || activeRunId !== Step3PrintState.runId) return;
      }

      const result = await global.CanvasPlayer.generateDirectPdfFromDeck(deck.pages, {
        layout,
        baseFilename,
        jpegQuality: 0.95,
        isCancelled: () => Step3PrintState.pdfCancelled || activeRunId !== Step3PrintState.runId,
        onProgress: ({ pct, done, total, label }) => {
          if (Step3PrintState.pdfCancelled || activeRunId !== Step3PrintState.runId) return;
          if (titleEl) titleEl.textContent = 'Preparing your PDF...';
          if (pctEl) pctEl.textContent = pct + '%';
          if (fillEl) fillEl.style.width = pct + '%';
          if (countEl) countEl.textContent = label || ('Page ' + done + ' of ' + total);
        }
      });
      if ((result && result.cancelled) || Step3PrintState.pdfCancelled || activeRunId !== Step3PrintState.runId) return;
      const f = result && result.files && result.files[0];
      if (titleEl) titleEl.textContent = 'PDF Downloaded!';
      if (pctEl) pctEl.textContent = '100%';
      if (fillEl) fillEl.style.width = '100%';
      if (trackEl) trackEl.style.display = 'none';
      if (countEl) countEl.style.display = 'none';
      if (subEl) { subEl.textContent = f ? ('Downloaded ' + f.filename + ' (' + f.pages + ' pages).') : 'Your PDF has started downloading.'; subEl.style.display = ''; }
      if (actionsEl) {
        actionsEl.innerHTML = '<button type="button" class="loading-overlay-btn primary" onclick="cancelStep3PrintOverlay()">Done</button>';
        actionsEl.style.display = 'flex';
      }
    } catch (err) {
      if (Step3PrintState.pdfCancelled) return;
      if (titleEl) titleEl.textContent = 'PDF export paused';
      if (subEl) { subEl.textContent = (err && err.message) ? err.message : 'PDF export failed.'; subEl.style.display = ''; }
      if (actionsEl) {
        actionsEl.innerHTML = '<button type="button" class="loading-overlay-btn primary" onclick="retryPureCanvasExport()">Try Again</button><button type="button" class="loading-overlay-btn" onclick="cancelStep3PrintOverlay()">Close</button>';
        actionsEl.style.display = 'flex';
      }
    } finally {
      releaseExportWakeLock();
      Step3PrintState.isPrinting = false;
      if (!Step3PrintState.isOverlayOpen) setStep3ButtonsLocked(false);
    }
  }

  function retryPureCanvasExport() {
    executePureCanvasExport(Step3PrintState.activeMode, ++Step3PrintState.runId);
  }

  async function triggerDownloadAndPrint(mode = 'game') {
    if (Step3PrintState.isPrinting || Step3PrintState.isOverlayOpen) return;
    canonicalizeNonStaticLocations();
    const activeClues = getActiveHuntClues();
    if (!activeClues || activeClues.length === 0) {
      await appAlert('Please enter at least one hiding spot location before downloading.', 'Missing Hiding Spot');
      navigateToStep(1);
      return;
    }
    const emptyIdx = activeClues.findIndex(c => !c.isStatic && getLetterCount(c.location) === 0);
    if (emptyIdx !== -1) {
      await appAlert('Please enter an answer for Clue ' + (emptyIdx + 1) + ' before downloading.', 'Answer Required');
      navigateToStep(2);
      switchCluePreview(emptyIdx + 1);
      return;
    }
    Step3PrintState.activeMode = mode;
    executePureCanvasExport(mode, ++Step3PrintState.runId);
  }

  function startHuntCreator() {
    const menu = document.getElementById('main-menu-page');
    const app = document.getElementById('app-layout');
    if (menu) menu.style.display = 'none';
    if (app) {
      app.style.display = 'flex';
      setTimeout(updateStep1ColumnWidth, 40);
      setTimeout(updateStep1ScrollArrows, 80);
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function returnToMainMenu() {
    const menu = document.getElementById('main-menu-page');
    const app = document.getElementById('app-layout');
    if (app) app.style.display = 'none';
    if (menu) menu.style.display = 'flex';
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  let _stepClickBound = false;

  async function initApp() {
    isRestoringSavedState = true;
    try {
      let initData = null;
      try {
        const staticRes = await fetchWithTimeout(`./init-${EDITION}.json`, { method: 'GET', headers: { 'Accept': 'application/json' } });
        if (staticRes.ok) initData = await staticRes.json();
      } catch (_) {}
      if (!initData || !Array.isArray(initData.clues)) {
        initData = await apiGet(`/api/init?edition=${EDITION}`);
      }
      DEFAULT_HUNT_CLUES = Array.isArray(initData.clues) ? initData.clues : [];
    } catch (err) {
      console.error('Init API error:', err);
      isRestoringSavedState = false;
      const retry = await appConfirm(
        FRIENDLY_ERROR,
        'Please try again',
        { confirmLabel: 'Try Again', cancelLabel: 'Close' }
      );
      if (retry) return initApp();
      return;
    }

    const saved = loadLocalHuntState();
    huntClues = DEFAULT_HUNT_CLUES.map((item, idx) => {
      const s = (saved && Array.isArray(saved.clues) && saved.clues.length === DEFAULT_HUNT_CLUES.length) ? saved.clues[idx] : null;
      if (s && typeof s === 'object') {
        const merged = {
          ...item,
          location: typeof s.location === 'string' ? normalizeLocationCanonical(s.location) : item.location,
          placeholder: (typeof s.placeholder === 'string' && s.placeholder) ? s.placeholder : item.placeholder,
          disabled: !!s.disabled,
          staticChecked: IS_EASTER || s.staticChecked !== false
        };
        if (IS_EASTER && getLetterCount(merged.location) === 0) {
          merged.isStatic = false;
          merged.staticChecked = true;
        }
        merged.selectedForHunt = (typeof s.selectedForHunt === 'boolean')
          ? (s.selectedForHunt && (merged.isStatic ? merged.staticChecked !== false : getLetterCount(merged.location) > 0))
          : (!merged.disabled && (merged.isStatic ? merged.staticChecked !== false : getLetterCount(merged.location) > 0));
        return merged;
      }
      return { ...item, selectedForHunt: !item.disabled && (item.isStatic ? item.staticChecked !== false : getLetterCount(item.location) > 0) };
    });

    const restoredTheme = (saved && Number(saved.selectedTheme) >= 1 && Number(saved.selectedTheme) <= 4) ? Number(saved.selectedTheme) : 1;
    selectTheme(restoredTheme);
    if (saved && (saved.layout === 'portrait' || saved.layout === 'landscape')) selectPrintLayout(saved.layout);
    if (saved) await syncMappingFromServer(-1, false);
    syncHidingSpots();
    renderSpotsList();
    isRestoringSavedState = false;
    navigateToStep(1);

    if (!_stepClickBound) {
      _stepClickBound = true;
      const vp = document.getElementById('spots-scroll-viewport');
      if (vp) vp.addEventListener('scroll', updateStep1ScrollArrows, { passive: true });
      document.querySelectorAll('.step-item').forEach((el, i) => {
        el.style.cursor = 'pointer';
        el.addEventListener('click', () => {
          if (i === 0) navigateToStep(1);
          else if (i === 1) proceedToStep2();
          else if (i === 2) proceedToStep3();
        });
      });
    }
    updateStep1ColumnWidth();
    setTimeout(updateStep1ScrollArrows, 80);
  }

  function bindPreviewClueInput() {
    const input = document.getElementById('preview-clue-input');
    if (!input) return;
    const badge = document.getElementById('preview-clue-limit-badge');
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        // Leaving the box updates the puzzle.
        e.preventDefault();
        input.blur();
        return;
      }
      handleLocationKeydown(e, getMaxLocationLength(currentPreviewClue), badge);
    });
    input.addEventListener('blur', () => {
      finalizeLiveSpotInput();
      hideLimitNotice(badge, input);
    });
  }

  window.addEventListener('DOMContentLoaded', bindPreviewClueInput);
  window.addEventListener('DOMContentLoaded', initApp);

  Object.assign(global, {
    cancelStep2PreviewLoad,
    cancelStep3PrintOverlay,
    clearAllSpots,
    clearSpotLocation,
    finalizeLiveSpotInput,
    finalizeSpotInput,
    getMaxLocationLength,
    goBackToStep1,
    goBackToStep2,
    handleDragEnd,
    handleDragHandleKeydown,
    handleDragLeave,
    handleDragOver,
    handleDragStart,
    handleDrop,
    handleLiveSpotInput,
    handleLocationKeydown,
    handleTouchDragStart,
    hideMappingToast,
    moveSpot,
    navigateCluePreview,
    proceedToStep2,
    proceedToStep3,
    renderCurrentCluePreview,
    resetDefaultSpots,
    retryPureCanvasExport,
    returnToMainMenu,
    scrollStep1Clues,
    selectPrintLayout,
    selectTheme,
    setCluePreviewMode,
    startHuntCreator,
    toggleClueDisabled,
    toggleStaticClue,
    triggerDownloadAndPrint,
    updateSpot
  });
})(window);

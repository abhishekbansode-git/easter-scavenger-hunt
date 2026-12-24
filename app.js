/**
 * Thin Frontend Client (v2):
 * Contains only UI state, step navigation, font switching, cached letter-limit
 * input guards, and async API calls to the protected Cloudflare Worker backend.
 * Zero mapping solver rules or cipher algorithms live in this file.
 */

const isSafariBrowser = (typeof navigator !== 'undefined') && /^((?!chrome|android|crios|fxios|edgios).)*safari/i.test(navigator.userAgent || '');
if (isSafariBrowser && typeof document !== 'undefined' && document.documentElement && document.documentElement.classList) {
  document.documentElement.classList.add('is-safari-browser');
}
const decodedImgElements = (typeof WeakSet === 'function') ? new WeakSet() : null;
const SAFARI_DECODE_TIMEOUT_MS = 4000;
let currentPrintRootVersion = 0;
let safariPaintedVersion = -1;

function areSafariPrintBitmapsReady(containerEl) {
  if (!isSafariBrowser) return true;
  if (!containerEl || currentPrintRootVersion === 0 || safariPaintedVersion !== currentPrintRootVersion) return false;
  if (!decodedImgElements) return true;
  const imgs = Array.from(containerEl.querySelectorAll('img'));
  return imgs.every(img => decodedImgElements.has(img));
}

function clearSafariPrintPrep() {
  if (!isSafariBrowser) return;
  const root = document.getElementById('print-sheet-root');
  if (root && root.classList) root.classList.remove('safari-print-prep');
}

async function waitForSafariPrintPaint(containerEl, versionToMark, timeoutMs = SAFARI_DECODE_TIMEOUT_MS) {
  if (!isSafariBrowser || !containerEl) return true;
  if (containerEl.classList) containerEl.classList.add('safari-print-prep');
  const imgs = Array.from(containerEl.querySelectorAll('img'));
  let allDecoded = true;
  const pending = imgs.map(img => {
    if (decodedImgElements && decodedImgElements.has(img)) return Promise.resolve();
    const p = (typeof img.decode === 'function')
      ? img.decode().then(() => {
          if (decodedImgElements) decodedImgElements.add(img);
        }).catch(() => {
          allDecoded = false;
        })
      : Promise.resolve().then(() => {
          if (decodedImgElements) decodedImgElements.add(img);
        });
    return p;
  });
  let timedOut = false;
  if (pending.length > 0) {
    let timer = null;
    try {
      timedOut = await Promise.race([
        Promise.all(pending).then(() => false),
        new Promise(resolve => { timer = setTimeout(() => resolve(true), timeoutMs); })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  if (typeof requestAnimationFrame === 'function') {
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  }
  await new Promise(r => setTimeout(r, 80));
  const ok = allDecoded && !timedOut;
  if (ok && versionToMark === currentPrintRootVersion) {
    safariPaintedVersion = versionToMark;
  }
  return ok;
}

const AppState = {
  selectedTheme: 1
};

const PrintState = {
  layout: 'portrait' // 'portrait' (1 per page) or 'landscape' (2 per page)
};

const IS_ALL32_CATALOG = (typeof window !== 'undefined') && (
  window.HUNT_CATALOG_MODE === 'all32' ||
  /\/allclues(\.html)?\/?$/i.test(window.location.pathname || '') ||
  new URLSearchParams(window.location.search).get('catalog') === 'all32'
);
const V2_LOCAL_STORAGE_KEY = IS_ALL32_CATALOG ? 'easter_hunt_v2_all32_state' : 'easter_hunt_v2_state';
let isRestoringSavedState = false;

function saveLocalHuntState() {
  if (isRestoringSavedState || !Array.isArray(huntClues) || huntClues.length === 0) return;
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
    localStorage.setItem(V2_LOCAL_STORAGE_KEY, JSON.stringify(payload));
  } catch {}
}

function loadLocalHuntState() {
  try {
    const raw = localStorage.getItem(V2_LOCAL_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object') ? parsed : null;
  } catch {
    return null;
  }
}

let currentActiveStep = 1;
let currentPreviewClue = 1;
let cluePreviewMode = 'game'; // 'game' or 'answer'
let huntClues = [];
let hidingSpots = [];

let mappingDebounceTimer = null;
let livePreviewDebounceTimer = null;
let mappingRequestSeq = 0;
let previewRequestSeq = 0;
let activePrintPromise = null;
let printWarmSeq = 0;
let printWarmDebounceTimer = null;
let backendSlotLimits = null;
const step2PreviewCache = new Map();
const printDocCache = new Map();

function clearLockedStep2Mappings() {
  if (!Array.isArray(huntClues)) return;
  huntClues.forEach(c => {
    if (c && 'lockedRef' in c) delete c.lockedRef;
  });
}

function invalidateAllContentCaches() {
  if (typeof clearScheduledPrintWarmup === 'function') {
    clearScheduledPrintWarmup();
  }
  step2PreviewCache.clear();
  printDocCache.clear();
  printWarmSeq += 1;
  if (typeof printWarmState !== 'undefined') {
    printWarmState.isWarmed = false;
  }
  activePrintPromise = null;
  if (typeof activePrintKey !== 'undefined') {
    activePrintKey = '';
  }
}

function getApiBaseUrl() {
  const raw = (window.APP_CONFIG && window.APP_CONFIG.API_BASE_URL) || 'http://127.0.0.1:8787';
  return raw.replace(/\/+$/, '');
}

function getAssetBaseUrl() {
  return (window.APP_CONFIG && typeof window.APP_CONFIG.ASSET_BASE_URL === 'string')
    ? window.APP_CONFIG.ASSET_BASE_URL
    : '';
}

const API_REQUEST_TIMEOUT_MS = 25000;
const SERVICE_TROUBLE_MESSAGE = "We're having trouble loading your hunt. Please try again in a few minutes.";

async function apiRequest(path, options = {}) {
  const url = `${getApiBaseUrl()}${path}`;
  const method = (options.method || 'GET').toUpperCase();
  const headers = { ...(options.headers || {}) };
  if (options.body !== undefined || (method !== 'GET' && method !== 'HEAD')) {
    if (!headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
  }

  const { timeoutMs: customTimeout, signal: callerSignal, ...restOptions } = options;
  const timeoutMs = typeof customTimeout === 'number' ? customTimeout : API_REQUEST_TIMEOUT_MS;
  const controller = (typeof AbortController !== 'undefined' && timeoutMs > 0) ? new AbortController() : null;
  let timedOut = false;
  let timeoutId = null;
  let onCallerAbort = null;

  if (controller) {
    if (callerSignal) {
      if (callerSignal.aborted) {
        controller.abort();
      } else if (typeof callerSignal.addEventListener === 'function') {
        onCallerAbort = () => controller.abort();
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  try {
    const fetchOpts = { ...restOptions, method, headers };
    if (controller) {
      fetchOpts.signal = controller.signal;
    } else if (callerSignal) {
      fetchOpts.signal = callerSignal;
    }
    const res = await fetch(url, fetchOpts);
    if (!res.ok) {
      let message = `API error (${res.status})`;
      try {
        const errBody = await res.json();
        if (errBody && errBody.error) message = errBody.error;
      } catch {}
      throw new Error(message);
    }
    return await res.json();
  } catch (err) {
    if (timedOut || (err && err.name === 'AbortError')) {
      const timeoutErr = new Error('Connection took too long. Your internet connection seems slow.');
      timeoutErr.isTimeout = true;
      throw timeoutErr;
    }
    throw err;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (callerSignal && onCallerAbort && typeof callerSignal.removeEventListener === 'function') {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }
}

function applyThemeFonts(themeId) {
  const isBaskerville = (themeId === 2 || themeId === 4);
  const headingFont = isBaskerville ? "var(--font-baskerville)" : "var(--font-franklin)";
  document.documentElement.style.setProperty("--clue-heading-font", headingFont);
  document.documentElement.style.setProperty("--clue-content-font", "var(--font-roboto)");
  const previewPaper = document.getElementById("clue-preview-card-paper");
  if (previewPaper) {
    previewPaper.classList.remove("theme-font-baskerville", "theme-font-franklin");
    previewPaper.classList.add(isBaskerville ? "theme-font-baskerville" : "theme-font-franklin");
  }
}

function selectTheme(themeId) {
  AppState.selectedTheme = themeId;
  applyThemeFonts(themeId);
  preloadThemeAssets(themeId);

  for (let i = 1; i <= 4; i++) {
    const chip = document.getElementById(`step3-theme-chip-${i}`);
    if (chip) chip.classList.toggle('active', i === themeId);
  }

  const labels = {
    1: 'Spring Pastel (Theme 1)',
    2: 'Watercolor Eggs (Theme 2)',
    3: 'Pastel Stripes (Theme 3)',
    4: 'Easter Variety Collection (Theme 4)'
  };
  const shortNames = {
    1: 'Design 1: Spring Pastel',
    2: 'Design 2: Watercolor Eggs',
    3: 'Design 3: Pastel Stripes',
    4: 'Design 4: Easter Variety'
  };

  const label = document.getElementById('selected-theme-label');
  if (label) label.textContent = labels[themeId] || labels[1];
  const step3Label = document.getElementById('step3-theme-name-tag');
  if (step3Label) step3Label.textContent = shortNames[themeId] || shortNames[1];
  const stageThemeBadge = document.getElementById('stage-theme-name');
  if (stageThemeBadge) stageThemeBadge.textContent = shortNames[themeId] || shortNames[1];

  if (currentActiveStep === 2) {
    if (livePreviewDebounceTimer) {
      clearTimeout(livePreviewDebounceTimer);
      livePreviewDebounceTimer = null;
    }
    renderCurrentCluePreview();
  }
  invalidatePrintWarmup({ debounceMs: 350 });
  saveLocalHuntState();
}

let mappingToastTimer = null;
function showMappingToast(message, duration = 3200) {
  const toast = document.getElementById('mapping-toast');
  const text = document.getElementById('mapping-toast-text');
  if (!toast || !text) return;
  text.textContent = message;
  toast.style.display = 'flex';
  void toast.offsetWidth;
  toast.classList.add('visible');

  if (mappingToastTimer) clearTimeout(mappingToastTimer);
  mappingToastTimer = setTimeout(() => {
    hideMappingToast();
  }, duration);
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
    if (!toast.classList.contains('visible')) {
      toast.style.display = 'none';
    }
  }, 300);
}

function getActiveHuntClues() {
  if (!Array.isArray(huntClues) || huntClues.length === 0) return [];
  const step2El = document.getElementById('panel-step-2');
  const step3El = document.getElementById('panel-step-3');
  const inStep2Or3 = currentActiveStep >= 2 ||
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
    return "Only English letters (A–Z) and spaces are allowed. Numbers and other characters were removed.";
  }
  return hasDigits
    ? "Numbers are not allowed in hiding spots. Use English letters (A–Z) only."
    : "Only English letters (A–Z) and spaces are allowed in hiding spots.";
}

function canonicalizeNonStaticLocations() {
  let changed = false;
  if (!Array.isArray(huntClues)) return changed;
  huntClues.forEach(c => {
    if (c && !c.isStatic) {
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
  const cleaned = (str || '').toUpperCase().replace(/[^A-Z]/g, '');
  return new Set(cleaned.split('')).size;
}

function limitToMaxUniqueLetters(str, maxUnique) {
  if (!str) return '';
  const seen = new Set();
  let result = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (/[a-zA-Z]/.test(ch)) {
      const up = ch.toUpperCase();
      if (!seen.has(up)) {
        if (seen.size >= maxUnique) break;
        seen.add(up);
      }
    }
    result += ch;
  }
  return result;
}

function hasConsecutiveDuplicateLetters(str) {
  const cleaned = (str || '').toUpperCase().replace(/[^A-Z]/g, '');
  return /([A-Z])\1/.test(cleaned);
}

function hasAnyDuplicateLetter(str) {
  const cleaned = (str || '').toUpperCase().replace(/[^A-Z]/g, '');
  return getUniqueLetterCount(cleaned) < cleaned.length;
}

function stripConsecutiveDuplicateLetters(str) {
  if (!str) return '';
  let result = '';
  let prevLetter = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (/[a-zA-Z]/.test(ch)) {
      const up = ch.toUpperCase();
      if (up === prevLetter) continue;
      prevLetter = up;
    }
    result += ch;
  }
  return result;
}

function limitToMaxLetters(str, maxLetters) {
  if (!str) return '';
  let count = 0;
  let result = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (/[a-zA-Z]/.test(ch)) {
      if (count >= maxLetters) break;
      count++;
    }
    result += ch;
  }
  return result;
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

function getCachedMaxCapForSpot(slotIndex) {
  if (typeof slotIndex !== 'number' || !huntClues[slotIndex] || huntClues[slotIndex].disabled) {
    return 15;
  }
  return huntClues[slotIndex].maxCap || huntClues[slotIndex].maxLen || 15;
}

function mergeBackendCluesPreservingFocused(backendClues, focusedIndex = -1) {
  if (!Array.isArray(backendClues)) return;
  const activeEl = document.activeElement;
  backendClues.forEach((srv, i) => {
    if (!huntClues[i]) {
      huntClues[i] = { ...srv };
      return;
    }
    const isFocusedStep1 = (i === focusedIndex) || (activeEl && activeEl.id === `spot-input-${i}`);
    const isFocusedStep2 = activeEl && activeEl.id === 'preview-clue-input';
    if (!isFocusedStep1 && !isFocusedStep2) {
      huntClues[i].location = srv.location;
    }
    huntClues[i].maxLen = srv.maxLen;
    huntClues[i].maxCap = srv.maxCap;
    huntClues[i].isStatic = srv.isStatic;
    huntClues[i].noConsecutiveRepeats = !!srv.noConsecutiveRepeats;
    huntClues[i].maxUniqueLetters = Number(srv.maxUniqueLetters) || (srv.noConsecutiveRepeats ? 9 : 0);
    huntClues[i].lockedRef = typeof srv.lockedRef === 'string' ? srv.lockedRef : '';
    huntClues[i].placeholder = srv.placeholder;
  });
}

function canWordUseSlot(word, slot) {
  if (slot.maxLen < word.len) return false;
  if (slot.noRepeat && word.hasDouble) return false;
  if (slot.noAnyDup && word.hasAnyDup) return false;
  if (slot.maxUniqueLen && word.uniqueLen > slot.maxUniqueLen) return false;
  return true;
}

function isFeasibleMapping(words, pool, skipPoolIdx = -1) {
  const activePool = (skipPoolIdx >= 0 && skipPoolIdx < pool.length)
    ? pool.slice(0, skipPoolIdx).concat(pool.slice(skipPoolIdx + 1))
    : pool;
  if (words.length > activePool.length) return false;
  if (words.length === 0) return true;

  const matchSlot = new Array(activePool.length).fill(-1);
  function tryAssign(wIdx, visited) {
    const w = words[wIdx];
    for (let sIdx = 0; sIdx < activePool.length; sIdx++) {
      if (visited[sIdx] || !canWordUseSlot(w, activePool[sIdx])) continue;
      visited[sIdx] = 1;
      if (matchSlot[sIdx] === -1 || tryAssign(matchSlot[sIdx], visited)) {
        matchSlot[sIdx] = wIdx;
        return true;
      }
    }
    return false;
  }
  for (let wIdx = 0; wIdx < words.length; wIdx++) {
    if (!tryAssign(wIdx, new Uint8Array(activePool.length))) {
      return false;
    }
  }
  return true;
}

function buildLocalDynamicPool() {
  const rawPool = Array.isArray(backendSlotLimits && backendSlotLimits.dynamicPool)
    ? backendSlotLimits.dynamicPool
    : [];
  const remNoRepeat = Array.isArray(backendSlotLimits && backendSlotLimits.noRepeatCaps)
    ? [...backendSlotLimits.noRepeatCaps]
    : [];
  const remNoAnyDup = Array.isArray(backendSlotLimits && backendSlotLimits.noAnyDupCaps)
    ? [...backendSlotLimits.noAnyDupCaps]
    : [6];
  const remMaxUnique = Array.isArray(backendSlotLimits && backendSlotLimits.maxUniqueCaps)
    ? backendSlotLimits.maxUniqueCaps.map(x => ({ ...x }))
    : null;

  return rawPool.map((cap, idx) => {
    const nrIdx = remNoRepeat.indexOf(cap);
    const noRepeat = nrIdx !== -1;
    if (noRepeat) remNoRepeat.splice(nrIdx, 1);

    const muIdx = remMaxUnique
      ? remMaxUnique.findIndex(x => x.maxLen === cap)
      : -1;
    const maxUniqueLen = muIdx !== -1
      ? (remMaxUnique.splice(muIdx, 1)[0].maxUniqueLen || 9)
      : (noRepeat ? 9 : 0);

    let noAnyDup = false;
    if (!noRepeat) {
      const nadIdx = remNoAnyDup.indexOf(cap);
      if (nadIdx !== -1) {
        noAnyDup = true;
        remNoAnyDup.splice(nadIdx, 1);
      }
    }

    return { id: idx, maxLen: cap, noRepeat, maxUniqueLen, noAnyDup };
  });
}

function findMatchingStaticRule(availStatic, upperLoc) {
  if (!upperLoc || !Array.isArray(availStatic)) return -1;
  return availStatic.findIndex(rule => Array.isArray(rule.keys) && rule.keys.includes(upperLoc));
}

function getLocalMaxCapForSpot(slotIndex, testValue) {
  if (typeof slotIndex !== 'number' || !huntClues[slotIndex] || huntClues[slotIndex].disabled) {
    return 15;
  }
  if (IS_ALL32_CATALOG) {
    return huntClues[slotIndex].maxLen || 15;
  }
  if (!backendSlotLimits) return getCachedMaxCapForSpot(slotIndex);

  const locToCheck = typeof testValue === 'string' ? testValue : (huntClues[slotIndex].location || '');
  const cleanLoc = locToCheck.trim().toUpperCase();
  const staticRule = (backendSlotLimits.staticRules || []).find(r => r.keys && r.keys.includes(cleanLoc));
  if (staticRule) return staticRule.maxLen;

  const candHasDouble = hasConsecutiveDuplicateLetters(locToCheck);
  const candHasAnyDup = hasAnyDuplicateLetter(locToCheck);
  const candUniqueLen = getUniqueLetterCount(locToCheck);
  const activeClues = huntClues.filter(c => !c.disabled);
  const otherWords = [];
  activeClues.forEach(other => {
    if (huntClues.indexOf(other) === slotIndex) return;
    const loc = (other.location || '').trim();
    if (!loc) return;
    const up = loc.toUpperCase();
    if ((backendSlotLimits.staticRules || []).some(r => r.keys && r.keys.includes(up))) return;
    const ll = getLetterCount(loc);
    if (ll > 0) {
      otherWords.push({
        len: ll,
        hasDouble: hasConsecutiveDuplicateLetters(loc),
        hasAnyDup: hasAnyDuplicateLetter(loc),
        uniqueLen: getUniqueLetterCount(loc)
      });
    }
  });

  const sortedPool = buildLocalDynamicPool().sort((a, b) =>
    b.maxLen - a.maxLen ||
    ((a.noRepeat || a.noAnyDup || a.maxUniqueLen) ? 1 : 0) - ((b.noRepeat || b.noAnyDup || b.maxUniqueLen) ? 1 : 0)
  );
  for (let i = 0; i < sortedPool.length; i++) {
    const cand = sortedPool[i];
    if (cand.noRepeat && candHasDouble) continue;
    if (cand.noAnyDup && candHasAnyDup) continue;
    if (cand.maxUniqueLen && candUniqueLen > cand.maxUniqueLen) continue;
    if (isFeasibleMapping(otherWords, sortedPool, i)) {
      return cand.maxLen;
    }
  }
  for (let i = 0; i < sortedPool.length; i++) {
    if (isFeasibleMapping(otherWords, sortedPool, i)) {
      return sortedPool[i].maxLen;
    }
  }
  return 15;
}

/**
 * Mirrors backend capacity & static-slot matching locally in Step 1 using
 * only the plain limit numbers/keywords returned by /api/init (0 API calls).
 */
function recomputeLocalStep1Capacities(focusedIndex = -1) {
  if (!Array.isArray(huntClues) || !huntClues.length) return;
  if (IS_ALL32_CATALOG) {
    huntClues.forEach((c, slotIndex) => {
      c.maxCap = c.maxLen || 15;
      if (slotIndex !== focusedIndex && !c.isStatic && getLetterCount(c.location) > c.maxCap) {
        c.location = limitToMaxLetters(c.location, c.maxCap);
      }
    });
    return;
  }
  if (!backendSlotLimits) return;

  const activeClues = huntClues.filter(c => !c.disabled);
  if (!activeClues.length) return;

  const availDynamic = buildLocalDynamicPool().sort((a, b) =>
    a.maxLen - b.maxLen ||
    ((b.noRepeat || b.noAnyDup || b.maxUniqueLen) ? 1 : 0) - ((a.noRepeat || a.noAnyDup || a.maxUniqueLen) ? 1 : 0)
  );
  const availStatic = (backendSlotLimits.staticRules || []).map(r => ({
    keys: r.keys || [],
    maxLen: r.maxLen || 15
  }));
  const assigned = new Map();

  // Pass 1: exact static location match
  activeClues.forEach(c => {
    const cleanLoc = (c.location || '').trim().toUpperCase();
    if (!cleanLoc) return;
    const sIdx = findMatchingStaticRule(availStatic, cleanLoc);
    if (sIdx !== -1) {
      assigned.set(c, { maxLen: availStatic[sIdx].maxLen, isStatic: true, noRepeat: false, maxUniqueLen: 0, noAnyDup: false });
      c.isStatic = true;
      availStatic.splice(sIdx, 1);
    } else {
      c.isStatic = false;
    }
  });

  // Pass 2: assign remaining dynamic slots shortest -> longest, respecting Puzzle 20 & 21 constraints
  const wordsInfo = [];
  activeClues.forEach(c => {
    if (assigned.has(c)) return;
    const wlen = getLetterCount(c.location);
    if (wlen > 0) {
      wordsInfo.push({
        clue: c,
        len: wlen,
        hasDouble: hasConsecutiveDuplicateLetters(c.location),
        hasAnyDup: hasAnyDuplicateLetter(c.location),
        uniqueLen: getUniqueLetterCount(c.location),
        origIndex: huntClues.indexOf(c)
      });
    }
  });
  const constraintScore = (w) => (w.hasAnyDup ? 4 : 0) + (w.hasDouble ? 2 : 0) + (w.uniqueLen > 9 ? 1 : 0);
  wordsInfo.sort((a, b) => a.len - b.len || constraintScore(b) - constraintScore(a) || a.origIndex - b.origIndex);

  wordsInfo.forEach((item, wIdx) => {
    if (!availDynamic.length) return;
    const restWords = wordsInfo.slice(wIdx + 1);
    let chosenIdx = -1;
    for (let i = 0; i < availDynamic.length; i++) {
      const p = availDynamic[i];
      if (!canWordUseSlot(item, p)) continue;
      if (isFeasibleMapping(restWords, availDynamic, i)) {
        chosenIdx = i;
        break;
      }
    }
    if (chosenIdx === -1) {
      for (let i = 0; i < availDynamic.length; i++) {
        if (canWordUseSlot(item, availDynamic[i])) {
          chosenIdx = i;
          break;
        }
      }
    }
    if (chosenIdx === -1) {
      for (let i = 0; i < availDynamic.length; i++) {
        if (availDynamic[i].maxLen >= item.len) {
          chosenIdx = i;
          break;
        }
      }
    }
    if (chosenIdx === -1) {
      for (let i = availDynamic.length - 1; i >= 0; i--) {
        const p = availDynamic[i];
        if (!(item.hasDouble && p.noRepeat) && !(item.hasAnyDup && p.noAnyDup) && !(p.maxUniqueLen && item.uniqueLen > p.maxUniqueLen)) {
          chosenIdx = i;
          break;
        }
      }
      if (chosenIdx === -1) chosenIdx = availDynamic.length - 1;
    }
    const chosen = availDynamic[chosenIdx];
    assigned.set(item.clue, {
      maxLen: chosen.maxLen,
      isStatic: false,
      noRepeat: !!chosen.noRepeat,
      maxUniqueLen: chosen.maxUniqueLen || 0,
      noAnyDup: !!chosen.noAnyDup
    });
    availDynamic.splice(chosenIdx, 1);
  });

  // Pass 3: empty slots take remaining dynamic (or static fallback)
  activeClues.forEach(c => {
    if (assigned.has(c)) return;
    if (availDynamic.length > 0) {
      const p = availDynamic.shift();
      assigned.set(c, { maxLen: p.maxLen, isStatic: false, noRepeat: !!p.noRepeat, maxUniqueLen: p.maxUniqueLen || 0, noAnyDup: !!p.noAnyDup });
    } else if (availStatic.length > 0) {
      const sp = availStatic.shift();
      assigned.set(c, { maxLen: sp.maxLen, isStatic: true, noRepeat: false, maxUniqueLen: 0, noAnyDup: false });
    }
  });

  activeClues.forEach(c => {
    const info = assigned.get(c);
    if (info) {
      c.maxLen = info.maxLen;
      c.isStatic = !!info.isStatic;
      if (currentActiveStep < 2) {
        c.noConsecutiveRepeats = !!info.noRepeat;
        c.maxUniqueLetters = info.maxUniqueLen || 0;
      }
    }
  });

  // Compute remaining maxCap for each slot matching backend getMaxAvailableCapacityForSpot
  huntClues.forEach((c, slotIndex) => {
    c.maxCap = getLocalMaxCapForSpot(slotIndex);
    if (slotIndex !== focusedIndex && !c.isStatic && getLetterCount(c.location) > c.maxCap) {
      c.location = limitToMaxLetters(c.location, c.maxCap);
    }
  });
}

async function syncMappingWithBackend(focusedIndex = -1) {
  if (backendSlotLimits) {
    recomputeLocalStep1Capacities(focusedIndex);
    updateSpotsListDOMInPlace(focusedIndex);
    syncHidingSpots();
    return;
  }
  const reqId = ++mappingRequestSeq;
  try {
    const data = await apiRequest('/api/map-and-preview', {
      method: 'POST',
      body: JSON.stringify({
        clues: huntClues,
        inStep2Or3: currentActiveStep >= 2,
        includePreview: false,
        catalogMode: IS_ALL32_CATALOG ? 'all32' : 'dynamic',
        themeId: AppState.selectedTheme,
        assetBaseUrl: getAssetBaseUrl()
      })
    });
    if (reqId !== mappingRequestSeq) return;
    mergeBackendCluesPreservingFocused(data.clues, focusedIndex);
    updateSpotsListDOMInPlace(focusedIndex);
    syncHidingSpots();
  } catch (err) {
    console.warn('Backend mapping sync warning:', err);
  }
}

function scheduleMappingSync(focusedIndex = -1, delayMs = 220) {
  if (backendSlotLimits) {
    recomputeLocalStep1Capacities(focusedIndex);
    updateSpotsListDOMInPlace(focusedIndex);
    return;
  }
  if (mappingDebounceTimer) clearTimeout(mappingDebounceTimer);
  mappingDebounceTimer = setTimeout(() => {
    syncMappingWithBackend(focusedIndex);
  }, delayMs);
}

function formatSpotBadgeHtml(numOrDash, isActive) {
  if (!isActive && numOrDash === '—') {
    return '<span class="spot-badge-prefix">Clue </span>—';
  }
  return `<span class="spot-badge-prefix">Clue #</span>${numOrDash}`;
}

function updateSpotsListDOMInPlace(focusedIndex = -1) {
  let slotNumber = 0;
  huntClues.forEach((item, i) => {
    const card = document.getElementById(`spot-card-${i}`);
    const badge = document.getElementById(`spot-badge-${i}`);
    const input = document.getElementById(`spot-input-${i}`);
    if (!card) return;

    const isNotExplicitlyDisabled = !item.disabled;
    const hasText = getLetterCount(item.location) > 0;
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

    const maxCap = isNotExplicitlyDisabled ? getCachedMaxCapForSpot(i) : (item.maxLen || 15);
    if (input) {
      input.maxLength = maxCap + 8;
      if (i !== focusedIndex) {
        input.placeholder = item.placeholder || `Location #${i + 1}`;
      }
    }
  });
}

function syncHidingSpots() {
  const active = getActiveHuntClues();
  hidingSpots = active.map(c => c.location);
  const count = active.length;
  const countEl = document.getElementById('spots-count');
  if (countEl) countEl.textContent = count;
  const subCount = document.getElementById('subheading-spots-count');
  if (subCount) {
    subCount.textContent = (count === huntClues.length) ? `${count}` : `${count} of ${huntClues.length}`;
  }
  const plural = document.getElementById('spots-plural');
  if (plural) plural.textContent = count === 1 ? '' : 's';
  updateStep3SheetCounts();
  invalidatePrintWarmup();
  saveLocalHuntState();
}

async function resetDefaultSpots() {
  if (!confirm('Reset back to the default clues and hiding spots?')) return;
  try {
    const data = await apiRequest(IS_ALL32_CATALOG ? '/api/init?catalog=all32' : '/api/init');
    huntClues = Array.isArray(data.clues) ? data.clues : [];
    if (data.slotLimits) backendSlotLimits = data.slotLimits;
    invalidateAllContentCaches();
    syncHidingSpots();
    renderSpotsList();
    currentPreviewClue = 1;
    updateStep3SheetCounts();
    if (currentActiveStep === 2) {
      renderCurrentCluePreview();
    }
  } catch (err) {
    console.error('Could not reset the hunt', err);
    showMappingToast(SERVICE_TROUBLE_MESSAGE);
  }
}

function clearAllSpots() {
  if (!confirm('Clear all hiding spots to start blank?')) return;
  huntClues.forEach((item, i) => {
    item.location = '';
    item.placeholder = `Location #${i + 1}`;
    item.selectedForHunt = false;
  });
  clearLockedStep2Mappings();
  invalidateAllContentCaches();
  recomputeLocalStep1Capacities(-1);
  syncHidingSpots();
  renderSpotsList();
  currentPreviewClue = 1;
  updateStep3SheetCounts();
  scheduleMappingSync(-1, 50);
  if (currentActiveStep === 2) {
    renderCurrentCluePreview();
  }
  const firstInput = document.getElementById('spot-input-0');
  if (firstInput) firstInput.focus();
}

function getMaxLocationLength(clueNum) {
  const active = getActiveHuntClues();
  const item = (active && active[clueNum - 1]) || huntClues[clueNum - 1];
  return item ? (item.maxLen || 15) : 15;
}

const limitNoticeTimers = new Map();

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

  if (limitNoticeTimers.has(badge)) {
    clearTimeout(limitNoticeTimers.get(badge));
  }

  const timer = setTimeout(() => {
    badge.classList.remove('visible');
    if (input) input.classList.remove('input-at-max');
    limitNoticeTimers.delete(badge);
  }, duration);

  limitNoticeTimers.set(badge, timer);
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
    if (typeof arg4 === 'number') {
      slotIndex = arg4;
    } else {
      isStep2 = true;
    }
  }

  if (!e.key || e.ctrlKey || e.metaKey || e.altKey) {
    return;
  }

  // Allow only ASCII English letters (A-Z / a-z) and spaces in printable characters
  if (e.key.length === 1 && !/^[a-zA-Z ]$/.test(e.key)) {
    e.preventDefault();
    if (isStep2 && badgeEl) {
      showLimitNoticeTemporarily(badgeEl, e.target, 'Letters A–Z only', 1500, true);
    }
    showMappingToast(getInvalidLocationMessage(e.key));
    return;
  }

  if (e.key.length !== 1 || e.key === ' ') {
    return;
  }

  const currentVal = e.target.value || '';
  const selStart = e.target.selectionStart || 0;
  const selEnd = e.target.selectionEnd || 0;
  const nextVal = currentVal.substring(0, selStart) + e.key + currentVal.substring(selEnd);
  const maxCap = isStep2 ? maxLen : ((typeof slotIndex === 'number') ? getLocalMaxCapForSpot(slotIndex, nextVal) : maxLen);

  const selectedText = currentVal.substring(selStart, selEnd);
  const selectedLetters = getLetterCount(selectedText);
  const currentLetters = getLetterCount(currentVal);
  const lettersAfterKey = currentLetters - selectedLetters + 1;

  if (lettersAfterKey > maxCap) {
    e.preventDefault();
    if (badgeEl) {
      showLimitNoticeTemporarily(badgeEl, e.target, maxCap, 1800, true);
    }
    if (!isStep2) {
      if (maxCap < 15) {
        showMappingToast(`All longer clue slots are in use. Maximum length available is ${maxCap} letters.`);
      } else {
        showMappingToast("Maximum clue length is 15 letters.");
      }
    }
    return;
  }

  if (isStep2) {
    const activeClues = getActiveHuntClues();
    const activeItem = activeClues[currentPreviewClue - 1] || huntClues[currentPreviewClue - 1];
    if (activeItem && (activeItem.noConsecutiveRepeats || activeItem.maxUniqueLetters)) {
      if (hasConsecutiveDuplicateLetters(nextVal)) {
        e.preventDefault();
        if (badgeEl) {
          showLimitNoticeTemporarily(badgeEl, e.target, 'Double letters not allowed', 1800, true);
        }
        return;
      }
      const maxUnique = activeItem.maxUniqueLetters || 9;
      if (getUniqueLetterCount(nextVal) > maxUnique) {
        e.preventDefault();
        if (badgeEl) {
          showLimitNoticeTemporarily(badgeEl, e.target, `Max ${maxUnique} unique letters`, 1800, true);
        }
        return;
      }
    }
  }
}

function renderSpotsList() {
  const list = document.getElementById('spots-list');
  const count = document.getElementById('spots-count');
  const plural = document.getElementById('spots-plural');
  const activeClues = getActiveHuntClues();
  if (count) count.textContent = activeClues.length;
  if (plural) plural.textContent = activeClues.length === 1 ? '' : 's';

  if (!list) return;

  if (!huntClues.length) {
    list.innerHTML = `<div style="padding: 20px; color: #64748b;">Loading your hunt...</div>`;
    return;
  }

  let slotNumber = 0;
  list.innerHTML = huntClues.map((item, i) => {
    const isDisabled = !!item.disabled;
    const maxCap = getCachedMaxCapForSpot(i);
    const hasText = getLetterCount(item.location) > 0;
    const isActiveInHunt = !isDisabled && hasText;

    if (isActiveInHunt) slotNumber++;
    const clueBadgeHtml = isActiveInHunt
      ? formatSpotBadgeHtml(slotNumber, true)
      : (isDisabled ? formatSpotBadgeHtml(i + 1, false) : formatSpotBadgeHtml('—', false));

    let cardClass = '';
    if (isDisabled) cardClass = 'is-disabled';
    else if (!hasText) cardClass = 'is-dimmed';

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
            maxlength="${maxCap + 8}"
            placeholder="${escapeHtml(item.placeholder || `Location #${i + 1}`)}"
            value="${escapeHtml(item.location)}"
            ${isDisabled ? 'readonly' : ''}
            ${isDisabled ? '' : `oninput="updateSpot(${i}, this.value)" onkeydown="handleLocationKeydown(event, ${maxCap}, ${i})" onblur="finalizeSpotInput(${i})"`}
          >
        </div>
        <div class="spot-actions">
          <button
            type="button"
            class="spot-btn spot-btn-up"
            title="Move Up"
            onclick="moveSpot(${i}, -1)"
            ${(isDisabled || i === 0) ? 'disabled' : ''}
          >▲</button>
          <button
            type="button"
            class="spot-btn spot-btn-down"
            title="Move Down"
            onclick="moveSpot(${i}, 1)"
            ${(isDisabled || i === huntClues.length - 1) ? 'disabled' : ''}
          >▼</button>
          <button
            type="button"
            class="spot-btn spot-btn-delete"
            title="Clear location"
            onclick="clearSpotLocation(${i})"
            ${isDisabled ? 'disabled' : ''}
          >✕</button>
        </div>
      </div>
    `;
  }).join('');
}

function clearSpotLocation(index) {
  if (!huntClues[index]) return;
  huntClues[index].location = '';
  clearLockedStep2Mappings();
  invalidateAllContentCaches();
  recomputeLocalStep1Capacities(-1);
  syncHidingSpots();
  renderSpotsList();
  scheduleMappingSync(-1, 50);
  const el = document.getElementById(`spot-input-${index}`);
  if (el) el.focus();
}

function toggleClueDisabled(index) {
  clearSpotLocation(index);
}

function updateStep1ColumnWidth() {
  if (!IS_ALL32_CATALOG && (!huntClues || huntClues.length <= 24)) return;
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
  if (h > 100) {
    list.style.height = `${h}px`;
  }
}

function scrollStep1Clues(direction) {
  const viewport = document.getElementById('spots-scroll-viewport');
  if (!viewport) return;
  const w = viewport.clientWidth;
  const gap = Math.max(8, Math.min(14, window.innerWidth * 0.012));
  const colStep = ((w - (2 * gap)) / 3) + gap;
  if (typeof viewport.scrollBy === 'function') {
    viewport.scrollBy({ left: direction * colStep, behavior: 'smooth' });
  }
  setTimeout(updateStep1ScrollArrows, 150);
  setTimeout(updateStep1ScrollArrows, 350);
  setTimeout(updateStep1ScrollArrows, 550);
}

function updateStep1ScrollArrows() {
  if (!IS_ALL32_CATALOG && (!huntClues || huntClues.length <= 24)) return;
  const viewport = document.getElementById('spots-scroll-viewport');
  const leftBtn = document.getElementById('step1-scroll-left');
  const rightBtn = document.getElementById('step1-scroll-right');
  if (!viewport || !leftBtn || !rightBtn) return;

  const maxScroll = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
  const scrollLeft = viewport.scrollLeft || 0;

  if (scrollLeft <= 5) {
    leftBtn.classList.add('is-hidden');
  } else {
    leftBtn.classList.remove('is-hidden');
  }

  if (scrollLeft >= maxScroll - 5 || maxScroll <= 5) {
    rightBtn.classList.add('is-hidden');
  } else {
    rightBtn.classList.remove('is-hidden');
  }
}

function updateSpot(index, value) {
  const item = huntClues[index];
  if (!item) return;

  const input = document.getElementById(`spot-input-${index}`);
  const rawValue = value || '';
  value = sanitizeLocationInput(rawValue);
  const blockedInvalid = (value !== rawValue);
  if (input && blockedInvalid) {
    input.value = value;
  }

  const maxCap = getLocalMaxCapForSpot(index, value);

  let wasTruncated = false;
  const letters = getLetterCount(value);
  if (letters > maxCap) {
    value = limitToMaxLetters(value, maxCap);
    if (input) input.value = value;
    wasTruncated = true;
  }

  item.location = value;
  clearLockedStep2Mappings();
  invalidateAllContentCaches();
  recomputeLocalStep1Capacities(index);
  updateSpotsListDOMInPlace(index);
  syncHidingSpots();

  if (blockedInvalid && typeof showMappingToast === 'function') {
    showMappingToast(getInvalidLocationMessage(rawValue));
  } else if (wasTruncated) {
    if (maxCap < 15) {
      showMappingToast(`All longer clue slots are in use. Maximum length available is ${maxCap} letters.`);
    } else {
      showMappingToast("Maximum clue length is 15 letters.");
    }
  }

  scheduleMappingSync(index, 220);

  if (currentActiveStep === 2) {
    scheduleLivePreviewRender(550);
  }
}

function finalizeSpotInput(index) {
  const item = huntClues[index];
  if (!item || item.isStatic || item.disabled) return;
  const cleaned = normalizeLocationCanonical(item.location);
  if (cleaned !== item.location) {
    updateSpot(index, cleaned);
    const input = document.getElementById(`spot-input-${index}`);
    if (input) input.value = cleaned;
  }
}

function moveSpot(index, delta) {
  if (huntClues[index] && huntClues[index].disabled) return;
  const target = index + delta;
  if (target < 0 || target >= huntClues.length || (huntClues[target] && huntClues[target].disabled)) return;
  const item = huntClues.splice(index, 1)[0];
  huntClues.splice(target, 0, item);
  clearLockedStep2Mappings();
  invalidateAllContentCaches();
  recomputeLocalStep1Capacities(-1);
  syncHidingSpots();
  renderSpotsList();
  scheduleMappingSync(-1, 50);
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

let draggedIndex = null;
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
  clearLockedStep2Mappings();
  invalidateAllContentCaches();
  recomputeLocalStep1Capacities(-1);
  syncHidingSpots();
  renderSpotsList();
  scheduleMappingSync(-1, 50);
}

let touchDragState = null;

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
      clearLockedStep2Mappings();
      invalidateAllContentCaches();
      recomputeLocalStep1Capacities(-1);
      syncHidingSpots();
      renderSpotsList();
      scheduleMappingSync(-1, 50);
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
  document.querySelectorAll('.step-panel').forEach(p => p.style.display = 'none');
  const panel = document.getElementById(`panel-step-${stepNum}`);
  if (panel) panel.style.display = '';
  if (stepNum !== 2 && typeof cancelStep2PreviewLoad === 'function') {
    cancelStep2PreviewLoad();
  }
  if (stepNum !== 3 && typeof cancelStep3PrintOverlay === 'function') {
    cancelStep3PrintOverlay();
  }

  if (stepNum === 1) {
    clearLockedStep2Mappings();
    recomputeLocalStep1Capacities(-1);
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
    if (typeof warmupPrintDocument === 'function') {
      warmupPrintDocument('game');
    }
  }

  document.querySelectorAll('.step-item').forEach((el, i) => {
    const num = i + 1;
    el.classList.remove('active', 'completed');
    if (num < stepNum) el.classList.add('completed');
    else if (num === stepNum) el.classList.add('active');
  });
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

const STEP2_CHUNK_SIZE = 6;
const STEP3_FIRST_CLUE_CHUNK = 4; // 2 intro sheets + 4 clues = 6 cards max
const STEP3_CLUE_CHUNK_SIZE = 6;  // 6 cards max per request, always even for 2-up landscape pairing

function getStep2CacheKey(themeId = AppState.selectedTheme, mode = cluePreviewMode) {
  return `${themeId || 1}:${mode || 'game'}`;
}

function storeStep2BatchPreviews(themeId, mode, previews) {
  if (!Array.isArray(previews)) return;
  const key = getStep2CacheKey(themeId, mode);
  const map = step2PreviewCache.get(key) || new Map();
  previews.forEach(item => {
    if (item && typeof item.clueNum === 'number') {
      map.set(item.clueNum, item);
    }
  });
  step2PreviewCache.set(key, map);
}

function getCachedStep2Preview(themeId, mode, clueNum) {
  const map = step2PreviewCache.get(getStep2CacheKey(themeId, mode));
  return map ? (map.get(clueNum) || null) : null;
}

async function fetchStep2Chunk(targetTheme, targetMode, targetClueNum) {
  const chunkStart = Math.floor(Math.max(0, targetClueNum - 1) / STEP2_CHUNK_SIZE) * STEP2_CHUNK_SIZE;
  const data = await apiRequest('/api/map-and-preview', {
    method: 'POST',
    body: JSON.stringify({
      clues: huntClues,
      inStep2Or3: true,
      lockStep2Mapping: true,
      catalogMode: IS_ALL32_CATALOG ? 'all32' : 'dynamic',
      includeBatchPreview: true,
      batchStart: chunkStart,
      batchLimit: STEP2_CHUNK_SIZE,
      previewClueNum: targetClueNum,
      themeId: targetTheme,
      mode: targetMode,
      assetBaseUrl: getAssetBaseUrl()
    })
  });
  return data;
}

function getDuplicateSpotNames(clues) {
  const seen = new Map();
  const duplicates = [];
  const dupKeys = new Set();
  for (const c of clues) {
    const raw = String((c && c.location) || '').replace(/\s+/g, ' ').trim();
    if (!raw) continue;
    const key = raw.toLowerCase();
    if (seen.has(key)) {
      if (!dupKeys.has(key)) {
        dupKeys.add(key);
        duplicates.push(seen.get(key));
      }
    } else {
      seen.set(key, raw);
    }
  }
  return duplicates;
}

async function proceedToStep2() {
  if (canonicalizeNonStaticLocations()) {
    invalidateAllContentCaches();
    recomputeLocalStep1Capacities(-1);
  }
  const validClues = huntClues.filter(c => {
    if (c.disabled) return false;
    if (c.isStatic) return c.staticChecked !== false;
    return getLetterCount(c.location) > 0;
  });

  if (validClues.length === 0) {
    alert('Please enter at least one hiding spot location!');
    const firstInput = document.getElementById('spot-input-0');
    if (firstInput) firstInput.focus();
    return;
  }

  const duplicateSpots = getDuplicateSpotNames(validClues);
  if (duplicateSpots.length > 0) {
    const proceed = confirm(
      `Duplicate hiding spot${duplicateSpots.length > 1 ? 's' : ''} found: ${duplicateSpots.join(', ')}.\n\nPlayers may find multiple clues at the same spot and skip a step. Click Cancel to edit, or OK to continue anyway.`
    );
    if (!proceed) return;
  }

  huntClues.forEach(c => {
    c.selectedForHunt = validClues.includes(c);
  });
  saveLocalHuntState();

  if (currentPreviewClue > validClues.length) {
    currentPreviewClue = 1;
  }

  if (mappingDebounceTimer) {
    clearTimeout(mappingDebounceTimer);
    mappingDebounceTimer = null;
  }

  const targetTheme = AppState.selectedTheme || 1;
  const targetMode = cluePreviewMode || 'game';
  if (!getCachedStep2Preview(targetTheme, targetMode, currentPreviewClue)) {
    try {
      const data = await fetchStep2Chunk(targetTheme, targetMode, currentPreviewClue);
      mergeBackendCluesPreservingFocused(data.clues, -1);
      storeStep2BatchPreviews(targetTheme, targetMode, data.previews);
    } catch (err) {
      console.error('Could not load the preview', err);
      showMappingToast(SERVICE_TROUBLE_MESSAGE);
    }
  }

  navigateToStep(2);
}

function goBackToStep1() {
  navigateToStep(1);
}

function proceedToStep3() {
  if (canonicalizeNonStaticLocations()) {
    invalidateAllContentCaches();
  }
  if (typeof currentActiveStep !== 'undefined' && currentActiveStep === 2) {
    const currentActive = getActiveHuntClues();
    const emptyIdx = currentActive.findIndex(c => !c.isStatic && getLetterCount(c.location) === 0);
    if (emptyIdx !== -1) {
      const clueNum = emptyIdx + 1;
      alert(`Please enter an answer for Clue ${clueNum} before proceeding to download.`);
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
    if (c.isStatic) return c.staticChecked !== false;
    return getLetterCount(c.location) > 0;
  });
  if (validClues.length === 0) {
    alert('Please enter at least one hiding spot location!');
    navigateToStep(1);
    const firstInput = document.getElementById('spot-input-0');
    if (firstInput) firstInput.focus();
    return;
  }

  huntClues.forEach(c => {
    c.selectedForHunt = validClues.includes(c);
  });
  saveLocalHuntState();

  const activeClues = getActiveHuntClues();
  const emptyIdx = activeClues.findIndex(c => !c.isStatic && getLetterCount(c.location) === 0);
  if (emptyIdx !== -1) {
    const clueNum = emptyIdx + 1;
    alert(`Please enter an answer for Clue ${clueNum} before proceeding to download.`);
    navigateToStep(2);
    switchCluePreview(clueNum);
    const input = document.getElementById('preview-clue-input');
    if (input) {
      input.focus();
      input.select();
    }
    return;
  }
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

function switchCluePreview(clueNum) {
  if (livePreviewDebounceTimer) {
    clearTimeout(livePreviewDebounceTimer);
    livePreviewDebounceTimer = null;
  }
  const total = getTotalCluesCount();
  if (clueNum < 1) clueNum = 1;
  if (clueNum > total) clueNum = total;
  currentPreviewClue = clueNum;

  const titleEl = document.getElementById('clue-stepper-title');
  if (titleEl) {
    titleEl.textContent = `Clue ${clueNum} of ${total}`;
  }

  const idx = clueNum - 1;
  const activeClues = getActiveHuntClues();
  const item = activeClues[idx];
  const isStatic = !!(item && item.isStatic);

  const label = document.getElementById('preview-clue-label');
  const input = document.getElementById('preview-clue-input');
  const locVal = (item && typeof item.location === 'string') ? item.location : '';
  const placeholderVal = item
    ? (item.placeholder ? item.placeholder.replace('e.g. ', '') : `Location #${clueNum}`)
    : `Location #${clueNum}`;

  const maxLen = item ? (item.maxLen || 15) : 15;
  if (input) {
    input.maxLength = maxLen + 8;
    input.value = locVal;
    input.placeholder = placeholderVal;
    input.disabled = isStatic;
    if (isStatic) {
      input.classList.add('is-static-locked');
      input.title = "Go back to hiding spots step to edit";
    } else {
      input.classList.remove('is-static-locked');
      input.title = "";
    }
  }
  if (label) {
    label.textContent = isStatic ? `Answer #${clueNum} (Go back to hiding spots step to edit):` : `Answer #${clueNum}:`;
  }
  hideLimitNotice(document.getElementById('preview-clue-limit-badge'), input);

  const charBadge = document.getElementById('preview-clue-char-count');
  if (charBadge) {
    const letters = getLetterCount(locVal);
    charBadge.textContent = `${letters} / ${maxLen} letters`;
    charBadge.classList.toggle('warning', letters >= maxLen && letters > 0);
  }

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
    const availMobileW = Math.max(180, Math.floor(rawW));
    finalScale = Math.min(availMobileW / baseCardW, 1.0);
  } else {
    const matEl = mat || stage;
    const rect = matEl.getBoundingClientRect();
    const availH = Math.max(260, window.innerHeight - rect.top - 44);
    const innerAvailH = Math.max(240, availH - 32);
    const heightScale = innerAvailH / baseCardH;

    const availW = Math.max(300, (matEl.clientWidth || stage.clientWidth) - 40);
    const widthScale = availW / baseCardW;

    finalScale = Math.max(0.55, Math.min(widthScale, heightScale, 1.45));
  }

  paper.style.transform = `scale(${finalScale.toFixed(4)})`;
  paper.style.transformOrigin = 'top left';
  paper.style.zoom = '1';

  if (wrap) {
    wrap.style.width = `${(baseCardW * finalScale).toFixed(1)}px`;
    wrap.style.height = `${(baseCardH * finalScale).toFixed(1)}px`;
  }
}

let appResizeRafId = null;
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
window.addEventListener('orientationchange', () => {
  setTimeout(handleAppResize, 150);
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (typeof closeHowToModal === 'function') closeHowToModal();
    if (typeof cancelStep3PrintOverlay === 'function') cancelStep3PrintOverlay();
  }
  const step2 = document.getElementById('panel-step-2');
  if (step2 && step2.style.display !== 'none') {
    if (document.activeElement && (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA')) {
      return;
    }
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      navigateCluePreview(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      navigateCluePreview(1);
    }
  }
});

function setCluePreviewMode(mode) {
  if (livePreviewDebounceTimer) {
    clearTimeout(livePreviewDebounceTimer);
    livePreviewDebounceTimer = null;
  }
  cluePreviewMode = mode;
  const btnGame = document.getElementById('btn-mode-game');
  const btnAns = document.getElementById('btn-mode-answer');
  if (btnGame) btnGame.classList.toggle('active', mode === 'game');
  if (btnAns) btnAns.classList.toggle('active', mode === 'answer');
  renderCurrentCluePreview();
}

function handleLiveSpotInput(val) {
  const input = document.getElementById('preview-clue-input');
  const rawVal = val || '';
  val = sanitizeLocationInput(rawVal);
  const blockedInvalid = (val !== rawVal);
  if (input && blockedInvalid) {
    input.value = val;
  }

  const idx = currentPreviewClue - 1;
  const activeClues = getActiveHuntClues();
  const item = activeClues[idx] || huntClues[idx];
  if (item && item.isStatic) return;

  const maxLen = item ? (item.maxLen || 15) : 15;
  let blockedDuplicate = false;
  let blockedUnique = false;
  const maxUnique = (item && Number(item.maxUniqueLetters)) || ((item && item.noConsecutiveRepeats) ? 9 : 0);
  if (item && item.noConsecutiveRepeats && hasConsecutiveDuplicateLetters(val)) {
    val = stripConsecutiveDuplicateLetters(val);
    if (input) input.value = val;
    blockedDuplicate = true;
  }
  if (maxUnique > 0 && getUniqueLetterCount(val) > maxUnique) {
    val = limitToMaxUniqueLetters(val, maxUnique);
    if (input) input.value = val;
    blockedUnique = true;
  }
  let wasTruncated = false;
  const letters = getLetterCount(val);
  if (letters > maxLen) {
    val = limitToMaxLetters(val, maxLen);
    if (input) input.value = val;
    wasTruncated = true;
  }

  if (item) {
    item.location = val;
    const huntIdx = huntClues.indexOf(item);
    if (huntIdx !== -1) {
      const step1Input = document.getElementById(`spot-input-${huntIdx}`);
      if (step1Input) step1Input.value = val;
    }
  }
  invalidateAllContentCaches();
  syncHidingSpots();
  updatePreviewLimitNotice(val, maxLen, wasTruncated, blockedDuplicate, blockedUnique, blockedInvalid, maxUnique);
  if (blockedInvalid) {
    showMappingToast(getInvalidLocationMessage(rawVal));
  }

  const charBadge = document.getElementById('preview-clue-char-count');
  if (charBadge) {
    const curLetters = getLetterCount(val);
    charBadge.textContent = `${curLetters} / ${maxLen} letters`;
    charBadge.classList.toggle('warning', curLetters >= maxLen);
  }
  scheduleLivePreviewRender(550);
}

function finalizeLiveSpotInput() {
  const idx = currentPreviewClue - 1;
  const activeClues = getActiveHuntClues();
  const item = activeClues[idx] || huntClues[idx];
  if (!item || item.isStatic) return;
  const cleaned = normalizeLocationCanonical(item.location);
  if (cleaned !== item.location) {
    const input = document.getElementById('preview-clue-input');
    if (input) input.value = cleaned;
    handleLiveSpotInput(cleaned);
  }
}

function updatePreviewLimitNotice(val, maxLen, wasTruncated = false, blockedDuplicate = false, blockedUnique = false, blockedInvalid = false, maxUnique = 9) {
  const badge = document.getElementById('preview-clue-limit-badge');
  const input = document.getElementById('preview-clue-input');
  if (!badge) return;
  if (blockedInvalid) {
    showLimitNoticeTemporarily(badge, input, 'Letters A–Z only', 1500, true);
  } else if (wasTruncated) {
    showLimitNoticeTemporarily(badge, input, maxLen, 1800);
  } else if (blockedDuplicate) {
    showLimitNoticeTemporarily(badge, input, 'Double letters not allowed', 1800, true);
  } else if (blockedUnique) {
    showLimitNoticeTemporarily(badge, input, `Max ${maxUnique || 9} unique letters`, 1800, true);
  } else if (val && getLetterCount(val) < maxLen) {
    hideLimitNotice(badge, input);
  }
}

function scheduleLivePreviewRender(delayMs = 550) {
  if (livePreviewDebounceTimer) clearTimeout(livePreviewDebounceTimer);
  livePreviewDebounceTimer = setTimeout(() => {
    livePreviewDebounceTimer = null;
    renderCurrentCluePreview();
  }, delayMs);
}

async function renderCurrentCluePreview() {
  const borderContainer = document.getElementById('clue-preview-border-container');
  const root = document.getElementById('clue-preview-content-root');
  if (!root) return;

  const targetTheme = AppState.selectedTheme || 1;
  const targetMode = cluePreviewMode || 'game';
  const targetClueNum = currentPreviewClue;
  const activeCluesBefore = getActiveHuntClues();
  const currentItem = activeCluesBefore[targetClueNum - 1] || huntClues[targetClueNum - 1];
  const locText = (currentItem && typeof currentItem.location === 'string') ? currentItem.location.trim() : '';

  if (currentItem && !currentItem.isStatic && getLetterCount(locText) === 0) {
    previewRequestSeq++;
    cancelStep2PreviewLoad();
    root.innerHTML = `
      <div class="clue-card-content" style="display:flex; flex-direction:column; align-items:center; justify-content:center; height:100%; padding:40px 28px; text-align:center; box-sizing:border-box;">
        <div style="font-size:2.4rem; margin-bottom:12px;">✏️</div>
        <div style="font-family:var(--font-title); font-size:1.25rem; font-weight:800; color:#1e293b; margin-bottom:8px;">
          No Hiding Spot Entered for Clue #${targetClueNum}
        </div>
        <div style="font-family:'Roboto', sans-serif; font-size:0.95rem; color:#475569; line-height:1.45; max-width:300px;">
          Enter a location using English letters (A–Z) and spaces to generate this clue card.
        </div>
      </div>
    `;
    return;
  }

  const cached = !livePreviewDebounceTimer
    ? getCachedStep2Preview(targetTheme, targetMode, targetClueNum)
    : null;

  if (cached) {
    const activeClues = getActiveHuntClues();
    const activeItem = activeClues[targetClueNum - 1];
    if (activeItem && typeof cached.noConsecutiveRepeats === 'boolean') {
      activeItem.noConsecutiveRepeats = cached.noConsecutiveRepeats;
    }
    if (activeItem && typeof cached.maxUniqueLetters === 'number') {
      activeItem.maxUniqueLetters = cached.maxUniqueLetters;
    }
    if (borderContainer) {
      borderContainer.innerHTML = cached.borderHtml || '';
    }
    root.innerHTML = cached.cardHtml || '';
    startStep2PreviewImageCheck();
    return;
  }

  const reqId = ++previewRequestSeq;
  try {
    const data = await fetchStep2Chunk(targetTheme, targetMode, targetClueNum);
    if (reqId !== previewRequestSeq) return;

    mergeBackendCluesPreservingFocused(data.clues, -1);
    storeStep2BatchPreviews(targetTheme, targetMode, data.previews);

    const rendered = (Array.isArray(data.previews)
      ? data.previews.find(p => p.clueNum === targetClueNum)
      : null) || data.preview;

    if (rendered) {
      const activeClues = getActiveHuntClues();
      const activeItem = activeClues[targetClueNum - 1];
      if (activeItem && typeof rendered.noConsecutiveRepeats === 'boolean') {
        activeItem.noConsecutiveRepeats = rendered.noConsecutiveRepeats;
      }
      if (activeItem && typeof rendered.maxUniqueLetters === 'number') {
        activeItem.maxUniqueLetters = rendered.maxUniqueLetters;
      }
      if (borderContainer) {
        borderContainer.innerHTML = rendered.borderHtml || '';
      }
      root.innerHTML = rendered.cardHtml || '';
      startStep2PreviewImageCheck();
    }
  } catch (err) {
    if (reqId !== previewRequestSeq) return;
    cancelStep2PreviewLoad();
    root.innerHTML = `
      <div role="alert" style="display:flex; flex-direction:column; gap:16px; align-items:center; justify-content:center; height:100%; padding:32px; text-align:center; color:#475569; font-family:Roboto, sans-serif;">
        <span>${SERVICE_TROUBLE_MESSAGE}</span>
        <button type="button" class="loading-overlay-btn primary" onclick="renderCurrentCluePreview()">Try again</button>
      </div>
    `;
  }
}

const IMAGE_LOAD_TIMEOUT_MS = 25000;
const STEP2_OVERLAY_DELAY_MS = 150;
const OVERLAY_SLOW_DELAY_MS = 5000;
const OVERLAY_SLOW_SUBTEXT = 'Graphics are taking a little longer to load due to slow internet. Please wait, or close this popup and they will continue loading in the background.';
const OVERLAY_TIMEOUT_SUBTEXT = 'Loading paused on a slow connection. Tap Try Again to resume, or close this popup to keep loading in the background.';

function getOverlayEls(prefix) {
  return {
    overlay: document.getElementById(prefix === 'step2' ? 'step2-preview-overlay' : 'step3-print-overlay'),
    titleEl: document.getElementById(`${prefix}-overlay-title`),
    pctEl: document.getElementById(`${prefix}-overlay-pct`),
    fillEl: document.getElementById(`${prefix}-overlay-fill`),
    trackEl: document.getElementById(`${prefix}-overlay-track`),
    countEl: document.getElementById(`${prefix}-overlay-count`),
    subEl: document.getElementById(`${prefix}-overlay-sub`),
    actionsEl: document.getElementById(`${prefix}-overlay-actions`)
  };
}

function setOverlayProgressDisplay(prefix, pct, readyCount, totalCount, fallbackCountLabel = '') {
  const { pctEl, fillEl, trackEl, countEl } = getOverlayEls(prefix);
  if (pctEl) {
    pctEl.textContent = `${pct}%`;
    pctEl.style.display = '';
  }
  if (fillEl) fillEl.style.width = `${pct}%`;
  if (trackEl) trackEl.style.display = '';
  if (countEl) {
    if (totalCount > 0) {
      countEl.textContent = `${readyCount} of ${totalCount} graphics loaded`;
      countEl.style.display = '';
    } else if (fallbackCountLabel) {
      countEl.textContent = fallbackCountLabel;
      countEl.style.display = '';
    } else {
      countEl.style.display = 'none';
    }
  }
}

function resetOverlayLoadingState(prefix, closeHandlerName, fallbackCountLabel = '') {
  const { titleEl, subEl, actionsEl } = getOverlayEls(prefix);
  if (titleEl) titleEl.textContent = 'Loading graphics...';
  setOverlayProgressDisplay(prefix, 0, 0, 0, fallbackCountLabel);
  if (subEl) subEl.style.display = 'none';
  if (actionsEl) {
    actionsEl.innerHTML = `<button type="button" class="loading-overlay-btn" onclick="${closeHandlerName}()">Close</button>`;
    actionsEl.style.display = 'flex';
  }
}

function setOverlaySlowNotice(prefix) {
  const { subEl } = getOverlayEls(prefix);
  if (subEl) {
    subEl.textContent = OVERLAY_SLOW_SUBTEXT;
    subEl.style.display = '';
  }
}

function setOverlayPausedState(prefix, actionsHtml, customSubtext) {
  const { titleEl, subEl, actionsEl, overlay } = getOverlayEls(prefix);
  if (titleEl) titleEl.textContent = 'Waiting on slow connection';
  if (subEl) {
    subEl.textContent = customSubtext || OVERLAY_TIMEOUT_SUBTEXT;
    subEl.style.display = '';
  }
  if (actionsEl) {
    actionsEl.innerHTML = actionsHtml;
    actionsEl.style.display = 'flex';
  }
  if (overlay) overlay.style.display = 'flex';
}

const svgImageLoadCache = new Map();
const FONT_READY_TIMEOUT_MS = 4000;

function stripRetryParam(rawUrl) {
  return String(rawUrl || '').replace(/([?&])retry=\d+$/, '').replace(/[?&]$/, '');
}

function getSvgImageHref(svgImgEl) {
  if (!svgImgEl) return '';
  const direct = (typeof svgImgEl.getAttribute === 'function')
    ? (svgImgEl.getAttribute('href') || svgImgEl.getAttribute('xlink:href') || '')
    : '';
  if (direct) return direct;
  if (svgImgEl.href && typeof svgImgEl.href.baseVal === 'string') return svgImgEl.href.baseVal;
  return '';
}

function getContainerSvgImages(containerEl) {
  if (!containerEl || typeof containerEl.querySelectorAll !== 'function') return [];
  const list = containerEl.querySelectorAll('image');
  return list ? Array.from(list) : [];
}

function ensureSvgImagePreload(rawUrl, forceRetry = false) {
  const cleanUrl = stripRetryParam(rawUrl);
  if (!cleanUrl || /^data:/i.test(cleanUrl)) return null;

  const existing = svgImageLoadCache.get(cleanUrl);
  if (existing && (!forceRetry || existing.state === 'ready')) {
    return existing;
  }

  if (typeof Image !== 'function') {
    const fallback = { state: 'ready', img: null, url: cleanUrl };
    svgImageLoadCache.set(cleanUrl, fallback);
    return fallback;
  }

  const fetchUrl = forceRetry
    ? `${cleanUrl}${cleanUrl.includes('?') ? '&' : '?'}retry=${Date.now()}`
    : cleanUrl;
  const loader = new Image();
  const entry = { state: 'pending', img: loader, url: fetchUrl };
  svgImageLoadCache.set(cleanUrl, entry);

  const settle = (ok) => {
    if (svgImageLoadCache.get(cleanUrl) !== entry) return;
    entry.state = ok ? 'ready' : 'error';
  };
  if (typeof loader.addEventListener === 'function') {
    loader.addEventListener('load', () => settle(loader.naturalWidth > 0), { once: true });
    loader.addEventListener('error', () => settle(false), { once: true });
  } else {
    loader.onload = () => settle(loader.naturalWidth > 0);
    loader.onerror = () => settle(false);
  }
  loader.src = fetchUrl;
  if (loader.complete) {
    settle(loader.naturalWidth > 0);
  }
  return entry;
}

function areFontsReadyNow() {
  if (typeof document === 'undefined' || !document.fonts) return true;
  return document.fonts.status === 'loaded';
}

async function waitForFontsReady(timeoutMs = FONT_READY_TIMEOUT_MS) {
  if (typeof document === 'undefined' || !document.fonts || !document.fonts.ready) return true;
  if (document.fonts.status === 'loaded') return true;
  let timer = null;
  let failedOrTimedOut = false;
  try {
    failedOrTimedOut = await Promise.race([
      document.fonts.ready.then(() => document.fonts.status !== 'loaded').catch(() => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(true), timeoutMs); })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return !failedOrTimedOut && document.fonts.status === 'loaded';
}

function areContainerImagesReady(containerEl) {
  if (!containerEl) return true;
  const imgs = Array.from(containerEl.querySelectorAll('img'));
  if (!imgs.every(img => img.complete && img.naturalWidth > 0)) return false;

  const svgImgs = getContainerSvgImages(containerEl);
  for (const svgImg of svgImgs) {
    const cleanUrl = stripRetryParam(getSvgImageHref(svgImg));
    if (!cleanUrl || /^data:/i.test(cleanUrl)) continue;
    const cached = svgImageLoadCache.get(cleanUrl);
    if (!cached || cached.state !== 'ready') return false;
  }
  return true;
}

function cancelImageLoadRun(runState) {
  if (!runState) return;
  runState.runId += 1;
  if (runState.revealTimer) {
    clearTimeout(runState.revealTimer);
    runState.revealTimer = null;
  }
  if (runState.slowTimer) {
    clearTimeout(runState.slowTimer);
    runState.slowTimer = null;
  }
  if (runState.fallbackTimer) {
    clearTimeout(runState.fallbackTimer);
    runState.fallbackTimer = null;
  }
  if (runState.beforePrintHandler && typeof window !== 'undefined' && window.removeEventListener) {
    window.removeEventListener('beforeprint', runState.beforePrintHandler);
    runState.beforePrintHandler = null;
  }
  if (Array.isArray(runState.timers) && runState.timers.length) {
    runState.timers.forEach(t => clearTimeout(t));
    runState.timers.length = 0;
  }
}

function trackContainerImages(containerEl, runState, { forceRetryBroken = false, timeoutMs = IMAGE_LOAD_TIMEOUT_MS, onUpdate } = {}) {
  cancelImageLoadRun(runState);
  const myRunId = runState.runId;
  const imgs = containerEl ? Array.from(containerEl.querySelectorAll('img')) : [];
  const svgImgs = getContainerSvgImages(containerEl);

  if (imgs.length === 0 && svgImgs.length === 0) {
    if (onUpdate) onUpdate({ status: 'ready', pct: 100, readyCount: 0, totalCount: 0, timedOut: false, runId: myRunId });
    return myRunId;
  }

  const urlEntries = new Map();
  imgs.forEach(img => {
    const rawSrc = img.getAttribute('src') || img.src || '';
    const cleanUrl = stripRetryParam(rawSrc);
    if (!cleanUrl) return;
    if (forceRetryBroken && img.naturalWidth === 0) {
      const sep = cleanUrl.includes('?') ? '&' : '?';
      img.setAttribute('src', `${cleanUrl}${sep}retry=${Date.now()}`);
    }
    if (!urlEntries.has(cleanUrl)) {
      urlEntries.set(cleanUrl, { state: 'pending', els: [] });
    }
    urlEntries.get(cleanUrl).els.push(img);
  });

  svgImgs.forEach(svgImg => {
    const rawHref = getSvgImageHref(svgImg);
    const cleanUrl = stripRetryParam(rawHref);
    if (!cleanUrl || /^data:/i.test(cleanUrl)) return;
    const cached = svgImageLoadCache.get(cleanUrl);
    const shouldRetry = forceRetryBroken && (!cached || cached.state !== 'ready');
    const preloaded = ensureSvgImagePreload(cleanUrl, shouldRetry);
    if (shouldRetry && preloaded && preloaded.url && typeof svgImg.setAttribute === 'function') {
      svgImg.setAttribute('href', preloaded.url);
    }
    if (!urlEntries.has(cleanUrl)) {
      urlEntries.set(cleanUrl, { state: 'pending', els: [] });
    }
    if (preloaded && preloaded.img) {
      const entryEls = urlEntries.get(cleanUrl).els;
      if (!entryEls.includes(preloaded.img)) entryEls.push(preloaded.img);
    } else if (preloaded && preloaded.state === 'ready') {
      urlEntries.get(cleanUrl).state = 'ready';
    }
  });

  const entries = Array.from(urlEntries.values());
  if (entries.length === 0) {
    if (onUpdate) onUpdate({ status: 'ready', pct: 100, readyCount: 0, totalCount: 0, timedOut: false, runId: myRunId });
    return myRunId;
  }

  const sync = () => {
    if (myRunId !== runState.runId) return;
    let readyCount = 0;
    let errCount = 0;
    let timedOutCount = 0;
    for (const entry of entries) {
      if (entry.state === 'ready') readyCount++;
      else if (entry.state === 'error') errCount++;
      else if (entry.state === 'timedout') { errCount++; timedOutCount++; }
    }
    const pct = Math.min(100, Math.round((readyCount / entries.length) * 100));
    if (readyCount + errCount >= entries.length) {
      if (Array.isArray(runState.timers)) {
        runState.timers.forEach(t => clearTimeout(t));
        runState.timers.length = 0;
      }
      if (onUpdate) onUpdate({ status: errCount > 0 ? 'error' : 'ready', pct, readyCount, totalCount: entries.length, timedOut: timedOutCount > 0, runId: myRunId });
    } else {
      if (onUpdate) onUpdate({ status: 'loading', pct, readyCount, totalCount: entries.length, timedOut: false, runId: myRunId });
    }
  };

  const evaluateEntry = (entry) => {
    if (myRunId !== runState.runId || entry.state !== 'pending') return;
    if (!entry.els.every(el => el.complete)) return;
    if (entry.els.some(el => el.naturalWidth === 0)) {
      entry.state = 'error';
    } else {
      entry.state = 'ready';
      entry.els.forEach(el => {
        if (el.decode) el.decode().catch(() => {});
      });
    }
    sync();
  };

  entries.forEach(entry => {
    if (entry.els.every(el => el.complete)) {
      evaluateEntry(entry);
      return;
    }
    entry.els.filter(el => !el.complete).forEach(el => {
      const onLoad = () => {
        if (myRunId !== runState.runId) return;
        evaluateEntry(entry);
      };
      const onError = () => {
        if (myRunId !== runState.runId || entry.state !== 'pending') return;
        entry.state = 'error';
        sync();
      };
      if (typeof el.addEventListener === 'function') {
        el.addEventListener('load', onLoad, { once: true });
        el.addEventListener('error', onError, { once: true });
      }
    });

    const timer = setTimeout(() => {
      if (myRunId !== runState.runId || entry.state !== 'pending') return;
      const ok = entry.els.every(el => el.complete && el.naturalWidth > 0);
      entry.state = ok ? 'ready' : 'timedout';
      sync();
    }, timeoutMs);
    runState.timers.push(timer);
  });

  sync();
  return myRunId;
}

const Step2LoadState = {
  runId: 0,
  timers: [],
  revealTimer: null,
  slowTimer: null
};

function hideStep2PreviewOverlay() {
  const { overlay, subEl, countEl } = getOverlayEls('step2');
  if (overlay) overlay.style.display = 'none';
  if (subEl) subEl.style.display = 'none';
  if (countEl) countEl.style.display = 'none';
}

function cancelStep2PreviewLoad() {
  cancelImageLoadRun(Step2LoadState);
  hideStep2PreviewOverlay();
  setPreloadPausedForStep2(false);
}

function startStep2PreviewImageCheck(forceRetryBroken = false) {
  const paper = document.getElementById('clue-preview-card-paper');
  if (!paper || (areContainerImagesReady(paper) && !forceRetryBroken)) {
    cancelStep2PreviewLoad();
    return;
  }

  let settled = false;
  resetOverlayLoadingState('step2', 'cancelStep2PreviewLoad', 'Preparing graphics...');
  setPreloadPausedForStep2(true);

  const myRunId = trackContainerImages(paper, Step2LoadState, {
    forceRetryBroken,
    onUpdate: ({ status, pct, readyCount, totalCount, runId }) => {
      if (runId !== Step2LoadState.runId) return;
      setOverlayProgressDisplay('step2', pct, readyCount, totalCount, 'Preparing graphics...');

      if (status === 'ready') {
        settled = true;
        setPreloadPausedForStep2(false);
        if (Step2LoadState.revealTimer) { clearTimeout(Step2LoadState.revealTimer); Step2LoadState.revealTimer = null; }
        if (Step2LoadState.slowTimer) { clearTimeout(Step2LoadState.slowTimer); Step2LoadState.slowTimer = null; }
        hideStep2PreviewOverlay();
      } else if (status === 'error') {
        settled = true;
        setPreloadPausedForStep2(false);
        if (Step2LoadState.revealTimer) { clearTimeout(Step2LoadState.revealTimer); Step2LoadState.revealTimer = null; }
        if (Step2LoadState.slowTimer) { clearTimeout(Step2LoadState.slowTimer); Step2LoadState.slowTimer = null; }
        setOverlayPausedState('step2', `
          <button type="button" class="loading-overlay-btn primary" onclick="retryStep2PreviewImages()">Try Again</button>
          <button type="button" class="loading-overlay-btn" onclick="cancelStep2PreviewLoad()">Close</button>
        `);
      }
    }
  });

  if (!settled && myRunId === Step2LoadState.runId) {
    const { overlay } = getOverlayEls('step2');
    if (forceRetryBroken && overlay) {
      overlay.style.display = 'flex';
    } else {
      Step2LoadState.revealTimer = setTimeout(() => {
        if (myRunId !== Step2LoadState.runId || settled) return;
        if (overlay) overlay.style.display = 'flex';
      }, STEP2_OVERLAY_DELAY_MS);
    }
    Step2LoadState.slowTimer = setTimeout(() => {
      if (myRunId !== Step2LoadState.runId || settled) return;
      setOverlaySlowNotice('step2');
    }, OVERLAY_SLOW_DELAY_MS);
  }
}

function retryStep2PreviewImages() {
  startStep2PreviewImageCheck(true);
}

function selectPrintLayout(layout) {
  PrintState.layout = layout;
  const portCard = document.getElementById('layout-card-portrait');
  const landCard = document.getElementById('layout-card-landscape');
  const portInd = document.getElementById('layout-indicator-portrait');
  const landInd = document.getElementById('layout-indicator-landscape');

  if (portCard) portCard.classList.toggle('selected', layout === 'portrait');
  if (landCard) landCard.classList.toggle('selected', layout === 'landscape');
  if (portInd) portInd.textContent = (layout === 'portrait') ? '✓ Selected' : 'Select';
  if (landInd) landInd.textContent = (layout === 'landscape') ? '✓ Selected' : 'Select';
  updatePrintPageStyle();
  if (typeof invalidatePrintWarmup === 'function') {
    invalidatePrintWarmup({ debounceMs: 350 });
  }
  saveLocalHuntState();
}

function updatePrintPageStyle() {
  let styleEl = document.getElementById('dynamic-print-page');
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = 'dynamic-print-page';
    document.head.appendChild(styleEl);
  }
  const orientation = PrintState.layout || 'portrait';
  styleEl.textContent = `@page { size: a4 ${orientation}; margin: 0mm; }`;
}

function getPrintContentSignature(activeClues) {
  return (activeClues || []).map(c => `${c.puzzleId}:${c.location || ''}`).join('|');
}

let printWarmState = {
  isWarmed: false,
  mode: null,
  layout: null,
  theme: null,
  cluesCount: 0,
  signature: ''
};
let activePrintKey = '';

const Step3PrintState = {
  runId: 0,
  timers: [],
  slowTimer: null,
  fallbackTimer: null,
  beforePrintHandler: null,
  isOverlayOpen: false,
  isPrinting: false,
  activeMode: 'game'
};

function clearScheduledPrintWarmup() {
  if (printWarmDebounceTimer) {
    clearTimeout(printWarmDebounceTimer);
    printWarmDebounceTimer = null;
  }
}

function schedulePrintWarmup(targetMode = 'game', delayMs = 350) {
  clearScheduledPrintWarmup();
  printWarmDebounceTimer = setTimeout(() => {
    printWarmDebounceTimer = null;
    const step3 = document.getElementById('panel-step-3');
    if (step3 && step3.style.display !== 'none') {
      warmupPrintDocument(targetMode);
    }
  }, delayMs);
}

function invalidatePrintWarmup(options = {}) {
  const debounceMs = Number(options && options.debounceMs) || 0;
  clearScheduledPrintWarmup();
  printWarmSeq += 1;
  printWarmState.isWarmed = false;
  activePrintPromise = null;
  activePrintKey = '';
  const step3 = document.getElementById('panel-step-3');
  if (step3 && step3.style.display !== 'none') {
    if (debounceMs > 0) {
      schedulePrintWarmup(printWarmState.mode || 'game', debounceMs);
    } else {
      warmupPrintDocument(printWarmState.mode || 'game');
    }
  } else {
    const root = document.getElementById('print-sheet-root');
    if (root) root.innerHTML = '';
  }
}

function applyCachedPrintDocument(targetMode, printCacheKey, activeClues, signature) {
  const cachedDoc = printDocCache.get(printCacheKey);
  if (!cachedDoc) return false;
  const currentLayout = PrintState.layout || 'portrait';
  const currentTheme = AppState.selectedTheme;
  const root = document.getElementById('print-sheet-root');
  if (root) {
    currentPrintRootVersion += 1;
    clearSafariPrintPrep();
    root.className = cachedDoc.rootClassName || `print-root layout-${currentLayout} paper-a4`;
    root.innerHTML = cachedDoc.html || '';
    const imgs = root.querySelectorAll('img');
    imgs.forEach(img => {
      if (img.decode && !img.complete) {
        img.decode().catch(() => {});
      }
    });
    getContainerSvgImages(root).forEach(svgImg => {
      ensureSvgImagePreload(getSvgImageHref(svgImg), false);
    });
  }
  printWarmState = {
    isWarmed: true,
    mode: targetMode,
    layout: currentLayout,
    theme: currentTheme,
    cluesCount: activeClues.length,
    signature
  };
  return true;
}

async function warmupPrintDocument(targetMode = 'game') {
  clearScheduledPrintWarmup();
  const activeClues = getActiveHuntClues();
  const currentTheme = AppState.selectedTheme;
  const currentLayout = PrintState.layout || 'portrait';
  const signature = getPrintContentSignature(activeClues);

  if (printWarmState.isWarmed &&
      printWarmState.mode === targetMode &&
      printWarmState.layout === currentLayout &&
      printWarmState.theme === currentTheme &&
      printWarmState.cluesCount === activeClues.length &&
      printWarmState.signature === signature) {
    return true;
  }

  updatePrintPageStyle();

  const printCacheKey = `${targetMode}:${currentLayout}:a4:${currentTheme}:${activeClues.length}:${signature}`;
  if (applyCachedPrintDocument(targetMode, printCacheKey, activeClues, signature)) {
    return true;
  }

  if (activePrintPromise && activePrintKey === printCacheKey) {
    try {
      await activePrintPromise;
    } catch {}
    return !!(
      printWarmState.isWarmed &&
      printWarmState.mode === targetMode &&
      printWarmState.layout === currentLayout &&
      printWarmState.theme === currentTheme &&
      printWarmState.cluesCount === activeClues.length &&
      printWarmState.signature === signature
    );
  }

  const mySeq = ++printWarmSeq;
  const requestTask = (async () => {
    const totalClues = activeClues.length;
    const chunks = [];
    chunks.push({
      clueStart: 0,
      clueCount: Math.min(STEP3_FIRST_CLUE_CHUNK, totalClues),
      includeIntro: true
    });
    for (let start = STEP3_FIRST_CLUE_CHUNK; start < totalClues; start += STEP3_CLUE_CHUNK_SIZE) {
      chunks.push({
        clueStart: start,
        clueCount: Math.min(STEP3_CLUE_CHUNK_SIZE, totalClues - start),
        includeIntro: false
      });
    }

    const chunkResponses = await Promise.all(chunks.map(chunk =>
      apiRequest('/api/render-print', {
        method: 'POST',
        body: JSON.stringify({
          clues: huntClues,
          inStep2Or3: true,
          lockStep2Mapping: true,
          catalogMode: IS_ALL32_CATALOG ? 'all32' : 'dynamic',
          themeId: currentTheme,
          layout: currentLayout,
          paperSize: 'a4',
          mode: targetMode,
          assetBaseUrl: getAssetBaseUrl(),
          clueStart: chunk.clueStart,
          clueCount: chunk.clueCount,
          includeIntro: chunk.includeIntro
        })
      })
    ));

    if (mySeq !== printWarmSeq) {
      return false;
    }

    const firstResp = chunkResponses[0] || {};
    const rootClassName = firstResp.rootClassName || `print-root layout-${currentLayout} paper-a4`;
    const html = chunkResponses.map(r => r.html || '').join('');
    printDocCache.set(printCacheKey, { rootClassName, html });

    const root = document.getElementById('print-sheet-root');
    if (root) {
      currentPrintRootVersion += 1;
      clearSafariPrintPrep();
      root.className = rootClassName;
      root.innerHTML = html;
      const imgs = root.querySelectorAll('img');
      imgs.forEach(img => {
        if (img.decode && !img.complete) {
          img.decode().catch(() => {});
        }
      });
      getContainerSvgImages(root).forEach(svgImg => {
        ensureSvgImagePreload(getSvgImageHref(svgImg), false);
      });
    }

    printWarmState = {
      isWarmed: true,
      mode: targetMode,
      layout: currentLayout,
      theme: currentTheme,
      cluesCount: activeClues.length,
      signature
    };
    return true;
  })();

  activePrintPromise = requestTask;
  activePrintKey = printCacheKey;
  try {
    return await requestTask;
  } catch (err) {
    console.warn('Print warmup warning:', err);
    return false;
  } finally {
    if (activePrintPromise === requestTask) {
      activePrintPromise = null;
      activePrintKey = '';
    }
  }
}

const _preloadedThemeSet = new Set();
const _preloadedAssetUrls = new Set();

function addSharedDesign1PreloadUrls(urls, base = '') {
  urls.push(`${base}assets/graphics/clue16/clue16_design1.png`);
  for (let i = 1; i <= 9; i++) urls.push(`${base}assets/graphics/clue21/design1/${i}.png`);
  for (let i = 1; i <= 5; i++) {
    urls.push(`${base}assets/graphics/clue23/design1/Lock ${i}.png`);
    urls.push(`${base}assets/graphics/clue23/design1/Key ${i}.png`);
  }
  ['Cake.png', 'Hairband.png', 'Sofa.png', 'Television.png', 'Tree.png', 'basket.png'].forEach(f => {
    urls.push(`${base}assets/graphics/clue26/design1/${f}`);
  });
}

function addSharedDesign2PreloadUrls(urls, base = '') {
  urls.push(`${base}assets/theme 2/eggs/egg2.png`);
  urls.push(`${base}assets/graphics/clue19/clue19_design2.png`);
  urls.push(`${base}assets/graphics/clue27/design2.png`);
  urls.push(`${base}assets/graphics/clue32/design2.png`);
  for (let i = 1; i <= 20; i++) urls.push(`${base}assets/theme 2/eggs/E${i}.png`);
  for (let i = 38; i <= 49; i++) urls.push(`${base}assets/theme 2/eggs/${i}.png`);
  for (let i = 1; i <= 5; i++) urls.push(`${base}assets/graphics/clue15/design2/${i}.png`);
  for (let i = 1; i <= 6; i++) urls.push(`${base}assets/graphics/clue20/design2/${i}.png`);
  urls.push(`${base}assets/graphics/clue20/design2/egg.png`);
  for (let i = 2; i <= 9; i++) urls.push(`${base}assets/graphics/clue21/design2/${i}.png`);
  for (let i = 1; i <= 5; i++) {
    urls.push(`${base}assets/graphics/clue23/design2/Lock ${i}.png`);
    urls.push(`${base}assets/graphics/clue23/design2/Key ${i}.png`);
  }
  ['24.png', 'Cake.png', 'Hairband.png', 'Sofa.png', 'Television.png', 'Tree.png', 'basket.png'].forEach(f => {
    urls.push(`${base}assets/graphics/clue26/design2/${f}`);
  });
}

const PRELOAD_CONCURRENCY = 6;
let _preloadQueueRunId = 0;
let _activePreloadThemeId = null;
let _preloadInFlight = 0;
let _activePreloadPump = null;
let _isStep2CardLoading = false;

function setPreloadPausedForStep2(paused) {
  _isStep2CardLoading = !!paused;
  if (!_isStep2CardLoading && typeof _activePreloadPump === 'function') {
    _activePreloadPump();
  }
}

function isDeferredPreloadUrl(url) {
  const s = String(url || '').toLowerCase();
  return s.includes('/happyeaster/')
    || s.includes('/clue16/')
    || s.includes('/clue27/')
    || s.includes('/clue28/')
    || s.includes('/clue32/')
    || s.includes('/clue20/')
    || s.includes('/theme 4/border ');
}

function preloadThemeAssets(themeId = (typeof AppState !== 'undefined' && AppState.selectedTheme) ? AppState.selectedTheme : 1) {
  if (_preloadedThemeSet.has(themeId)) return;
  if (_activePreloadThemeId === themeId) return;

  const prefix = (typeof getAssetBaseUrl === 'function') ? getAssetBaseUrl() : '';
  const base = prefix ? (prefix.endsWith('/') ? prefix : `${prefix}/`) : '';
  const urls = [];

  urls.push(`${base}assets/graphics/clue7.svg`);
  urls.push(`${base}assets/graphics/clue18.png`);
  urls.push(`${base}assets/graphics/clue28/18.png`);
  urls.push(`${base}assets/graphics/clue28/19.png`);
  for (let i = 1; i <= 14; i++) urls.push(`${base}assets/graphics/clue22/${i}.png`);

  if (themeId === 1) {
    addSharedDesign1PreloadUrls(urls, base);
    urls.push(`${base}assets/graphics/clue19/clue19_design1.png`);
    urls.push(`${base}assets/graphics/clue27/design1.png`);
    urls.push(`${base}assets/graphics/clue32/design1.png`);
    urls.push(`${base}assets/graphics/happyeaster/design1/butterfly1.png`);
    urls.push(`${base}assets/graphics/happyeaster/design1/butterfly2.png`);
    for (let i = 1; i <= 3; i++) urls.push(`${base}assets/theme 1/border/Border ${i}.png`);
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 20, 21, 22, 24, 25, 26].forEach(i => {
      urls.push(`${base}assets/graphics/theme1/${i}.png`);
    });
    for (let i = 1; i <= 5; i++) urls.push(`${base}assets/graphics/clue15/design1/${i}.png`);
    for (let i = 1; i <= 6; i++) urls.push(`${base}assets/graphics/clue11/design1/${i}.png`);
    for (let i = 1; i <= 6; i++) urls.push(`${base}assets/graphics/clue20/design1/${i}.png`);
    urls.push(`${base}assets/graphics/clue20/design1/egg.png`);
    ['6.png', '10.png', '24.png'].forEach(f => urls.push(`${base}assets/graphics/clue26/design1/${f}`));
  } else if (themeId === 2) {
    addSharedDesign2PreloadUrls(urls, base);
    urls.push(`${base}assets/graphics/clue16/clue16_design2.png`);
    urls.push(`${base}assets/graphics/clue21/design2/1.png`);
    ['6.png', '10.png'].forEach(f => urls.push(`${base}assets/graphics/clue26/design2/${f}`));
  } else if (themeId === 3) {
    addSharedDesign1PreloadUrls(urls, base);
    urls.push(`${base}assets/theme 3/border.png`);
    urls.push(`${base}assets/graphics/clue27/design3.png`);
    urls.push(`${base}assets/graphics/clue32/design3.png`);
    urls.push(`${base}assets/graphics/happyeaster/design3/butterfly1.png`);
    urls.push(`${base}assets/graphics/happyeaster/design3/butterfly2.png`);
    for (let i = 1; i <= 20; i++) urls.push(`${base}assets/graphics/theme3/${i}.png`);
    for (let i = 1; i <= 5; i++) urls.push(`${base}assets/graphics/clue10/design3/${i}.png`);
    for (let i = 1; i <= 6; i++) urls.push(`${base}assets/graphics/clue11/design3/${i}.png`);
    for (let i = 1; i <= 5; i++) urls.push(`${base}assets/graphics/clue15/design3/${i}.png`);
    urls.push(`${base}assets/graphics/clue19/clue19_design3.png`);
    for (let i = 1; i <= 6; i++) urls.push(`${base}assets/graphics/clue20/design3/${i}.png`);
    urls.push(`${base}assets/graphics/clue20/design3/egg.png`);
    ['6a.png', '10a.png', '24a.png'].forEach(f => urls.push(`${base}assets/graphics/clue26/design1/${f}`));
  } else if (themeId === 4) {
    addSharedDesign2PreloadUrls(urls, base);
    urls.push(`${base}assets/graphics/clue16/clue16_design4.png`);
    urls.push(`${base}assets/graphics/clue21/design2/1a.png`);
    ['6a.png', '10a.png'].forEach(f => urls.push(`${base}assets/graphics/clue26/design2/${f}`));
    for (let i = 1; i <= 12; i++) urls.push(`${base}assets/theme 4/border ${i}.png`);
  }

  const normalUrls = [];
  const deferredUrls = [];
  const seenInBatch = new Set();
  urls.forEach(url => {
    if (_preloadedAssetUrls.has(url) || seenInBatch.has(url)) return;
    seenInBatch.add(url);
    if (isDeferredPreloadUrl(url)) deferredUrls.push(url);
    else normalUrls.push(url);
  });
  const pendingUrls = normalUrls.concat(deferredUrls);

  if (pendingUrls.length === 0) {
    _preloadedThemeSet.add(themeId);
    return;
  }

  const myQueueId = ++_preloadQueueRunId;
  _activePreloadThemeId = themeId;
  let nextIdx = 0;

  const pump = () => {
    if (myQueueId !== _preloadQueueRunId || _isStep2CardLoading) return;
    while (!_isStep2CardLoading && _preloadInFlight < PRELOAD_CONCURRENCY && nextIdx < pendingUrls.length) {
      const url = pendingUrls[nextIdx++];
      if (_preloadedAssetUrls.has(url)) continue;
      _preloadedAssetUrls.add(url);
      _preloadInFlight++;

      const img = new Image();
      img.decoding = 'async';
      try { img.fetchPriority = 'low'; } catch (_) {}

      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        _preloadInFlight = Math.max(0, _preloadInFlight - 1);
        if (typeof _activePreloadPump === 'function') _activePreloadPump();
      };

      if (typeof img.addEventListener === 'function') {
        img.addEventListener('load', done, { once: true });
        img.addEventListener('error', done, { once: true });
      } else {
        img.onload = done;
        img.onerror = done;
      }

      img.src = url;
      if (img.decode) img.decode().catch(() => {});
      if (img.complete) done();
    }

    if (nextIdx >= pendingUrls.length && myQueueId === _preloadQueueRunId) {
      _preloadedThemeSet.add(themeId);
      _activePreloadThemeId = null;
      _activePreloadPump = null;
    }
  };

  _activePreloadPump = pump;
  pump();
}

const preloadAllThemeAssets = preloadThemeAssets;

if (typeof window !== 'undefined') {
  const idleRunner = window.requestIdleCallback || ((cb) => setTimeout(cb, 600));
  idleRunner(() => {
    if (typeof updatePrintPageStyle === 'function') {
      updatePrintPageStyle();
    }
    preloadThemeAssets(AppState.selectedTheme || 1);
  });
}

function setStep3ButtonsLocked(locked) {
  const btnAns = document.getElementById('btn-download-answer');
  const btnGame = document.getElementById('btn-download-print');
  if (btnAns) btnAns.disabled = !!locked;
  if (btnGame) btnGame.disabled = !!locked;
}

function cancelStep3PrintOverlay() {
  cancelImageLoadRun(Step3PrintState);
  Step3PrintState.isOverlayOpen = false;
  const overlay = document.getElementById('step3-print-overlay');
  if (overlay) overlay.style.display = 'none';
  if (!Step3PrintState.isPrinting) {
    clearSafariPrintPrep();
    setStep3ButtonsLocked(false);
  }
}

function executePrintNow(mode) {
  const originalTitle = document.title;
  const isAnswer = (mode === 'answer');
  Step3PrintState.isPrinting = true;
  setStep3ButtonsLocked(true);
  try {
    const modeLabel = isAnswer ? 'Answers' : 'Clues';
    const designLabel = `Design${AppState.selectedTheme || 1}`;
    document.title = `Easter-${modeLabel}-${designLabel}-A4`;
    window.print();
  } catch (err) {
    console.error('Print preparation error:', err);
  } finally {
    document.title = originalTitle;
    Step3PrintState.isPrinting = false;
    if (!Step3PrintState.isOverlayOpen) {
      clearSafariPrintPrep();
      setStep3ButtonsLocked(false);
    }
  }
}

function finishStep3OverlayAndPrint(myRunId) {
  if (myRunId !== Step3PrintState.runId) return;
  let didOpenPrint = false;
  const onBeforePrint = () => {
    didOpenPrint = true;
    if (myRunId === Step3PrintState.runId) {
      cancelStep3PrintOverlay();
    }
  };
  Step3PrintState.beforePrintHandler = onBeforePrint;
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('beforeprint', onBeforePrint, { once: true });
  }

  executePrintNow(Step3PrintState.activeMode);
  if (didOpenPrint) {
    cancelStep3PrintOverlay();
    return;
  }

  Step3PrintState.fallbackTimer = setTimeout(() => {
    if (myRunId !== Step3PrintState.runId) return;
    if (Step3PrintState.beforePrintHandler && typeof window !== 'undefined' && window.removeEventListener) {
      window.removeEventListener('beforeprint', Step3PrintState.beforePrintHandler);
      Step3PrintState.beforePrintHandler = null;
    }
    if (didOpenPrint) {
      cancelStep3PrintOverlay();
      return;
    }
    const { titleEl, pctEl, fillEl, trackEl, countEl, subEl, actionsEl } = getOverlayEls('step3');
    if (titleEl) titleEl.textContent = 'Graphics ready';
    if (pctEl) pctEl.textContent = '100%';
    if (fillEl) fillEl.style.width = '100%';
    if (trackEl) trackEl.style.display = 'none';
    if (countEl) countEl.style.display = 'none';
    if (subEl) subEl.style.display = 'none';
    if (actionsEl) {
      actionsEl.innerHTML = `
        <button type="button" class="loading-overlay-btn primary" onclick="completeManualPrintFromOverlay()">Tap to Print</button>
        <button type="button" class="loading-overlay-btn" onclick="cancelStep3PrintOverlay()">Close</button>
      `;
    }
  }, 400);
}

function completeManualPrintFromOverlay() {
  const mode = Step3PrintState.activeMode;
  cancelStep3PrintOverlay();
  executePrintNow(mode);
}

function openStep3PrintLoadingOverlay(forceRetryBroken = false) {
  const root = document.getElementById('print-sheet-root');
  const { overlay } = getOverlayEls('step3');

  Step3PrintState.isOverlayOpen = true;
  setStep3ButtonsLocked(true);
  resetOverlayLoadingState('step3', 'cancelStep3PrintOverlay', 'Preparing graphics...');
  if (overlay) overlay.style.display = 'flex';

  let completed = false;
  const myRunId = trackContainerImages(root, Step3PrintState, {
    forceRetryBroken,
    onUpdate: ({ status, pct, readyCount, totalCount, runId }) => {
      if (runId !== Step3PrintState.runId) return;
      setOverlayProgressDisplay('step3', pct, readyCount, totalCount, 'Preparing graphics...');

      if (status === 'ready' && !completed) {
        completed = true;
        if (Step3PrintState.slowTimer) { clearTimeout(Step3PrintState.slowTimer); Step3PrintState.slowTimer = null; }
        const needFonts = !areFontsReadyNow();
        const needSafariPaint = isSafariBrowser && !areSafariPrintBitmapsReady(root);
        if (!needFonts && !needSafariPaint) {
          finishStep3OverlayAndPrint(runId);
        } else {
          const { titleEl } = getOverlayEls('step3');
          if (titleEl) titleEl.textContent = needFonts ? 'Loading fonts...' : 'Preparing print preview...';
          const targetVer = currentPrintRootVersion;
          Promise.all([
            needFonts ? waitForFontsReady() : Promise.resolve(true),
            needSafariPaint ? waitForSafariPrintPaint(root, targetVer) : Promise.resolve(true)
          ]).then(([fontsOk, safariOk]) => {
            if (runId !== Step3PrintState.runId || !Step3PrintState.isOverlayOpen) return;
            if (!fontsOk || !safariOk) {
              const subText = (!fontsOk && !safariOk)
                ? 'Fonts and some print graphics are still finishing loading. Tap Try Again, or Continue Anyway to print now.'
                : (!fontsOk
                  ? 'Fonts are still loading on a slow connection. Tap Try Again, or Continue Anyway to print now.'
                  : 'Some print graphics could not finish preparing in Safari. Tap Try Again, or Continue Anyway to print now.');
              setOverlayPausedState('step3', `
                <button type="button" class="loading-overlay-btn primary" onclick="retryStep3PrintOverlay()">Try Again</button>
                <button type="button" class="loading-overlay-btn" onclick="continueAnywayPrintOverlay()">Continue Anyway</button>
                <button type="button" class="loading-overlay-btn" onclick="cancelStep3PrintOverlay()">Close</button>
              `, subText);
              return;
            }
            finishStep3OverlayAndPrint(runId);
          });
        }
      } else if (status === 'error' && !completed) {
        completed = true;
        if (Step3PrintState.slowTimer) { clearTimeout(Step3PrintState.slowTimer); Step3PrintState.slowTimer = null; }
        setOverlayPausedState('step3', `
          <button type="button" class="loading-overlay-btn primary" onclick="retryStep3PrintOverlay()">Try Again</button>
          <button type="button" class="loading-overlay-btn" onclick="continueAnywayPrintOverlay()">Continue Anyway</button>
          <button type="button" class="loading-overlay-btn" onclick="cancelStep3PrintOverlay()">Close</button>
        `);
      }
    }
  });

  if (!completed && myRunId === Step3PrintState.runId) {
    Step3PrintState.slowTimer = setTimeout(() => {
      if (myRunId !== Step3PrintState.runId || completed) return;
      setOverlaySlowNotice('step3');
    }, OVERLAY_SLOW_DELAY_MS);
  }
}

async function prepareAndTrackStep3Print(mode, forceRetryBroken = false) {
  const activeClues = getActiveHuntClues();
  const signature = getPrintContentSignature(activeClues);
  const currentTheme = AppState.selectedTheme;
  const currentLayout = PrintState.layout || 'portrait';
  const printCacheKey = `${mode}:${currentLayout}:a4:${currentTheme}:${activeClues.length}:${signature}`;

  const isWarm = (
    printWarmState.isWarmed &&
    printWarmState.mode === mode &&
    printWarmState.layout === currentLayout &&
    printWarmState.theme === currentTheme &&
    printWarmState.cluesCount === activeClues.length &&
    printWarmState.signature === signature
  );

  Step3PrintState.activeMode = mode;
  updatePrintPageStyle();

  if (isWarm || applyCachedPrintDocument(mode, printCacheKey, activeClues, signature)) {
    const root = document.getElementById('print-sheet-root');
    if (areContainerImagesReady(root) && areFontsReadyNow() && areSafariPrintBitmapsReady(root) && !forceRetryBroken) {
      executePrintNow(mode);
    } else {
      openStep3PrintLoadingOverlay(forceRetryBroken);
    }
    return;
  }

  cancelImageLoadRun(Step3PrintState);
  const myRunId = Step3PrintState.runId;
  Step3PrintState.isOverlayOpen = true;
  setStep3ButtonsLocked(true);

  const { overlay, pctEl, fillEl } = getOverlayEls('step3');
  resetOverlayLoadingState('step3', 'cancelStep3PrintOverlay', 'Connecting to server...');
  if (overlay) overlay.style.display = 'flex';

  Step3PrintState.slowTimer = setTimeout(() => {
    if (myRunId !== Step3PrintState.runId || !Step3PrintState.isOverlayOpen) return;
    setOverlaySlowNotice('step3');
  }, OVERLAY_SLOW_DELAY_MS);

  const ok = await warmupPrintDocument(mode);
  if (Step3PrintState.slowTimer && myRunId === Step3PrintState.runId) {
    clearTimeout(Step3PrintState.slowTimer);
    Step3PrintState.slowTimer = null;
  }
  if (myRunId !== Step3PrintState.runId || !Step3PrintState.isOverlayOpen) return;

  if (!ok || !printWarmState.isWarmed || printWarmState.mode !== mode) {
    setOverlayPausedState('step3', `
      <button type="button" class="loading-overlay-btn primary" onclick="retryStep3PrintOverlay()">Try Again</button>
      <button type="button" class="loading-overlay-btn" onclick="cancelStep3PrintOverlay()">Close</button>
    `);
    return;
  }

  const root = document.getElementById('print-sheet-root');
  if (areContainerImagesReady(root) && areFontsReadyNow() && areSafariPrintBitmapsReady(root)) {
    if (pctEl) pctEl.textContent = '100%';
    if (fillEl) fillEl.style.width = '100%';
    finishStep3OverlayAndPrint(myRunId);
  } else {
    openStep3PrintLoadingOverlay(false);
  }
}

function retryStep3PrintOverlay() {
  prepareAndTrackStep3Print(Step3PrintState.activeMode || 'game', true);
}

function continueAnywayPrintOverlay() {
  completeManualPrintFromOverlay();
}

function triggerDownloadAndPrint(mode = 'game') {
  if (Step3PrintState.isPrinting || Step3PrintState.isOverlayOpen) return;

  try {
    canonicalizeNonStaticLocations();
    const activeClues = getActiveHuntClues();
    if (!activeClues || activeClues.length === 0) {
      alert('Please enter at least one hiding spot location before downloading.');
      navigateToStep(1);
      return;
    }
    const emptyIdx = activeClues.findIndex(c => !c.isStatic && getLetterCount(c.location) === 0);
    if (emptyIdx !== -1) {
      const clueNum = emptyIdx + 1;
      alert(`Please enter an answer for Clue ${clueNum} before downloading.`);
      navigateToStep(2);
      switchCluePreview(clueNum);
      return;
    }

    prepareAndTrackStep3Print(mode, false);
  } catch (err) {
    console.error('Print preparation error:', err);
    setStep3ButtonsLocked(false);
  }
}

function startHuntCreator() {
  const menuPage = document.getElementById('main-menu-page');
  const appLayout = document.getElementById('app-layout');
  if (menuPage) menuPage.style.display = 'none';
  if (appLayout) {
    appLayout.style.display = 'flex';
    updateStep1ColumnWidth();
    setTimeout(updateStep1ColumnWidth, 40);
    setTimeout(updateStep1ColumnWidth, 120);
    setTimeout(updateStep1ScrollArrows, 80);
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function returnToMainMenu() {
  if (typeof cancelStep2PreviewLoad === 'function') cancelStep2PreviewLoad();
  if (typeof cancelStep3PrintOverlay === 'function') cancelStep3PrintOverlay();
  const menuPage = document.getElementById('main-menu-page');
  const appLayout = document.getElementById('app-layout');
  const menuContent = document.getElementById('main-menu-content');
  if (appLayout) appLayout.style.display = 'none';
  if (menuContent) menuContent.style.display = 'flex';
  if (menuPage) menuPage.style.display = 'flex';
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function initializeHuntApp() {
  const saved = loadLocalHuntState();
  isRestoringSavedState = true;
  const restoredTheme = (saved && Number(saved.selectedTheme) >= 1 && Number(saved.selectedTheme) <= 4)
    ? Number(saved.selectedTheme)
    : (AppState.selectedTheme || 1);
  selectTheme(restoredTheme);
  if (saved && (saved.layout === 'portrait' || saved.layout === 'landscape')) {
    selectPrintLayout(saved.layout);
  }
  isRestoringSavedState = false;
  navigateToStep(1);

  try {
    const data = await apiRequest(IS_ALL32_CATALOG ? '/api/init?catalog=all32' : '/api/init');
    const defaultClues = Array.isArray(data.clues) ? data.clues : [];
    if (data.slotLimits) backendSlotLimits = data.slotLimits;

    isRestoringSavedState = true;
    if (saved && Array.isArray(saved.clues) && saved.clues.length === defaultClues.length && defaultClues.length > 0) {
      huntClues = defaultClues.map((item, idx) => {
        const s = saved.clues[idx];
        if (s && typeof s === 'object') {
          const cleanLoc = typeof s.location === 'string'
            ? normalizeLocationCanonical(s.location)
            : (item.location || '');
          const merged = {
            ...item,
            location: cleanLoc,
            placeholder: (typeof s.placeholder === 'string' && s.placeholder) ? s.placeholder : item.placeholder,
            disabled: !!s.disabled,
            staticChecked: s.staticChecked !== false
          };
          merged.selectedForHunt = (typeof s.selectedForHunt === 'boolean')
            ? (s.selectedForHunt && (merged.isStatic ? merged.staticChecked !== false : getLetterCount(merged.location) > 0))
            : (!merged.disabled && (merged.isStatic ? merged.staticChecked !== false : getLetterCount(merged.location) > 0));
          return merged;
        }
        return {
          ...item,
          selectedForHunt: !item.disabled && (item.isStatic ? item.staticChecked !== false : getLetterCount(item.location) > 0)
        };
      });
      clearLockedStep2Mappings();
      recomputeLocalStep1Capacities(-1);
    } else {
      huntClues = defaultClues;
    }

    invalidateAllContentCaches();
    syncHidingSpots();
    renderSpotsList();
    if ((IS_ALL32_CATALOG || huntClues.length > 24) && document.body && document.body.classList) {
      document.body.classList.add('is-all32-catalog');
    }
    setTimeout(updateStep1ColumnWidth, 30);
    setTimeout(updateStep1ScrollArrows, 80);
    isRestoringSavedState = false;
  } catch (err) {
    isRestoringSavedState = false;
    const list = document.getElementById('spots-list');
    if (list) {
      list.innerHTML = `
        <div role="alert" style="grid-column: 1 / -1; height: max-content; padding: 20px; background: #fff7ed; border: 1px solid #fed7aa; border-radius: 12px; color: #9a3412;">
          <p style="margin: 0 0 14px;">${SERVICE_TROUBLE_MESSAGE}</p>
          <button type="button" class="loading-overlay-btn primary" onclick="initializeHuntApp()">Try again</button>
        </div>
      `;
    }
    console.error('Could not load the hunt', err);
  }
}

window.addEventListener('DOMContentLoaded', () => {
  if (IS_ALL32_CATALOG && document.body && document.body.classList) {
    document.body.classList.add('is-all32-catalog');
  }
  updatePrintPageStyle();
  initializeHuntApp();

  const spotsViewport = document.getElementById('spots-scroll-viewport');
  if (spotsViewport) {
    spotsViewport.addEventListener('scroll', updateStep1ScrollArrows, { passive: true });
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        updateStep1ColumnWidth();
        updateStep1ScrollArrows();
      });
      ro.observe(spotsViewport);
    }
  }
  updateStep1ColumnWidth();
  setTimeout(updateStep1ColumnWidth, 30);
  setTimeout(updateStep1ColumnWidth, 100);
  setTimeout(updateStep1ScrollArrows, 80);

  document.querySelectorAll('.step-item').forEach((el, i) => {
    el.style.cursor = 'pointer';
    el.addEventListener('click', () => {
      const targetStep = i + 1;
      if (targetStep === 1) navigateToStep(1);
      else if (targetStep === 2) proceedToStep2();
      else if (targetStep === 3) proceedToStep3();
    });
  });
});


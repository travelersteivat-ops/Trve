/* HanziCraft Cloud Sync v2.1 — Firebase Firestore (20 vocab_chunks + meta/sync) & Google Drive
 * Drop-in untuk flashcard-mandarin-v14.12.01.F.html (https://travelersteivat-ops.github.io/Trv/)
 *
 * Fitur Utama:
 * 1. Tombol Sinkron di Header + Panel Lengkap di Tab Data (injeksi otomatis, tidak perlu edit besar index.html).
 * 2. Arsitektur 20 bucket (users/{uid}/vocab_chunks/chunk_00..chunk_19) + meta/sync real-time.
 * 3. Intersep Storage.prototype.setItem agar tambah/edit/review kartu otomatis terdeteksi & di-push.
 * 4. Smart Merge (union by hanzi, hormati tombstone hapus, gabung SM-2 & riwayat heatmap, rahasiakan Gemini API Key).
 * 5. Cek ulang otomatis saat kembali ke aplikasi (visibilitychange/focus/online) untuk HP Android.
 * 6. Opsi Sinkron Google Drive: (a) Instan via Ekspor/Impor JSON picker Android, (b) OAuth Drive API (hanzicraft-sync.json).
 * 7. Diagnostik koneksi lengkap untuk mendeteksi error Rules, App Check, Auth, atau ukuran dokumen.
 */
(function () {
  'use strict';

  if (window.__HC_SYNC_V2_LOADED__) return;
  window.__HC_SYNC_V2_LOADED__ = true;

  // =========================================================================
  // KONFIGURASI DEFAULT (Opsional: isi di sini, ATAU tempel langsung di UI!)
  // =========================================================================
  const DEFAULT_FIREBASE_CONFIG = window.HANZICRAFT_FIREBASE_CONFIG || {
    apiKey: "AIzaSyBDkED9VbF-kp0_wdEDURO8KztGQgcCUeo",
    authDomain: "hanziflashcard-6c3a3.firebaseapp.com",
    projectId: "hanziflashcard-6c3a3",
    storageBucket: "hanziflashcard-6c3a3.firebasestorage.app",
    messagingSenderId: "1451327541",
    appId: "1:1451327541:web:29d72c7a3e46e92e7a717c",
    measurementId: "G-SQ5EL9LJ39"
  };

  const STORAGE_KEY = 'hanzicraft_mandarin_v14_12';
  const META_KEY = 'hanzicraft_mandarin_v14_12_meta';
  const NUM_BUCKETS = 20;
  const FIREBASE_SDK_VER = '10.14.1';
  const DRIVE_FILE_NAME = 'hanzicraft-sync.json';
  const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const MAX_TOMBSTONES = 300;
  const MAX_META_BYTES = 350000;

  // Internal sync storage keys (prefix hc_sync_ supaya tidak memicu push balik)
  const K_CFG = 'hc_sync_fb_config_v2';
  const K_OPTS = 'hc_sync_opts_v2';
  const K_DEV = 'hc_sync_device_id_v2';
  const K_STATE = 'hc_sync_state_v2';
  const K_HASHES = 'hc_sync_hashes_v2';
  const K_LOGS = 'hc_sync_logs_v2';
  const K_GDRIVE_CLIENT = 'hc_sync_gdrive_client_v2';

  const origSetItem = Storage.prototype.setItem;
  const origGetItem = Storage.prototype.getItem;

  // Safe localStorage wrapper yang tidak memicu hook auto-push
  function rawGet(k) {
    try { return origGetItem.call(localStorage, k); } catch (e) { return null; }
  }
  function rawSet(k, v) {
    try { origSetItem.call(localStorage, k, v); return true; } catch (e) { return false; }
  }
  function safeJsonParse(str, fallback) {
    if (!str) return fallback;
    try { return JSON.parse(str); } catch (e) { return fallback; }
  }

  // Device ID unik per perangkat (HP / Tablet)
  let deviceId = rawGet(K_DEV);
  if (!deviceId) {
    deviceId = 'dev-' + Math.random().toString(36).slice(2, 10) + '-' + Date.now().toString(36).slice(-4);
    rawSet(K_DEV, deviceId);
  }

  let opts = Object.assign({
    autoPush: true,
    autoPull: true,
    autoReload: true,
    pushDebounceMs: 1800
  }, safeJsonParse(rawGet(K_OPTS), {}));

  let syncState = Object.assign({
    lastAppliedRev: 0,
    lastPushAt: 0,
    lastPullAt: 0,
    dirtyBuckets: [],
    modMap: {},
    sm2ModMap: {},
    deleted: {}
  }, safeJsonParse(rawGet(K_STATE), {}));

  let lastCardHashes = safeJsonParse(rawGet(K_HASHES), {});
  let logs = safeJsonParse(rawGet(K_LOGS), []);
  if (!Array.isArray(logs)) logs = [];

  let fbApp = null;
  let fbAuth = null;
  let fbDb = null;
  let currentUser = null;
  let unsubMeta = null;
  let sdkLoadedPromise = null;
  let gsiLoadedPromise = null;
  let gdriveToken = '';
  let gdriveTokenExp = 0;

  let isInternalWrite = false;
  let isSyncing = false;
  let pendingReloadCount = 0;
  let pushTimer = null;
  let currentStatus = 'idle'; // idle | synced | syncing | pending | error | offline
  let currentStatusText = 'Belum terhubung';

  // =========================================================================
  // UTILITAS UMUM & HASHING
  // =========================================================================
  function escHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  function addLog(msg, level) {
    const t = new Date();
    const hh = String(t.getHours()).padStart(2, '0');
    const mm = String(t.getMinutes()).padStart(2, '0');
    const ss = String(t.getSeconds()).padStart(2, '0');
    logs.unshift({ ts: hh + ':' + mm + ':' + ss, msg: String(msg), level: level || 'info' });
    if (logs.length > 40) logs = logs.slice(0, 40);
    rawSet(K_LOGS, JSON.stringify(logs));
    renderLogs();
  }

  function saveOpts() {
    rawSet(K_OPTS, JSON.stringify(opts));
  }

  function saveSyncState() {
    // Pangkas tombstone lama agar dokumen meta/sync tetap ringan
    const delEntries = Object.entries(syncState.deleted || {});
    if (delEntries.length > MAX_TOMBSTONES) {
      delEntries.sort(function (a, b) { return b[1] - a[1]; });
      const trimmed = {};
      delEntries.slice(0, MAX_TOMBSTONES).forEach(function (pair) { trimmed[pair[0]] = pair[1]; });
      syncState.deleted = trimmed;
    }
    rawSet(K_STATE, JSON.stringify(syncState));
  }

  function fmtTime(ts) {
    if (!ts) return '—';
    try {
      const d = new Date(ts);
      return d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short' }) + ' ' +
        String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    } catch (e) {
      return '—';
    }
  }

  // FNV-1a 32-bit hash deterministik untuk nama Hanzi
  function hashStr(str) {
    const s = String(str || '');
    let h = 2166136261 >>> 0;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
  }

  function normHanzi(item) {
    return String((item && (item.hanzi || item.h)) || '').trim();
  }

  function bucketOf(hanzi) {
    return hashStr(String(hanzi || '').trim()) % NUM_BUCKETS;
  }

  function bucketId(idx) {
    return 'chunk_' + String(idx).padStart(2, '0');
  }

  function cardContentHash(card) {
    if (!card || typeof card !== 'object') return '';
    // Pisahkan konten teks dari nilai internal _mod/_sm2Mod agar perbandingan stabil
    const keys = [
      'no', 'hanzi', 'pinyin', 'meaning', 'pos', 'category', 'level', 'tags',
      'synonyms', 'extSynonyms', 'collocations', 'customSyl', 'tip', 'example',
      'mnemonic', 'note', 'star', 'isCustom', 'interval', 'reps', 'ease', 'due', 'lapses'
    ];
    const parts = keys.map(function (k) {
      const v = card[k];
      return v === undefined ? '' : JSON.stringify(v);
    });
    return hashStr(parts.join('|')).toString(36);
  }

  function cardSm2Hash(card) {
    return [card.reps || 0, card.interval || 0, Number(card.ease || 2.5).toFixed(3), card.due || 0, card.lapses || 0].join(':');
  }

  function getLocalVocab() {
    const arr = safeJsonParse(rawGet(STORAGE_KEY), []);
    return Array.isArray(arr) ? arr : [];
  }

  function getLocalMeta() {
    const obj = safeJsonParse(rawGet(META_KEY), {});
    return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
  }

  function sanitizeMetaForCloud(metaObj) {
    const clean = {};
    Object.keys(metaObj || {}).forEach(function (k) {
      // Jangan pernah unggah API key / token / password ke cloud
      if (/apikey|geminikey|secret|password|token|authkey/i.test(k)) return;
      clean[k] = metaObj[k];
    });
    try {
      const raw = JSON.stringify(clean);
      if (raw.length > MAX_META_BYTES && Array.isArray(clean.customReadings)) {
        clean.customReadings = clean.customReadings.slice(-10);
      }
      if (JSON.stringify(clean).length > MAX_META_BYTES) {
        delete clean.customReadings;
      }
    } catch (e) {}
    return clean;
  }

  function sanitizeCardForCloud(card, hz) {
    const out = Object.assign({}, card);
    Object.keys(out).forEach(function (k) {
      if (out[k] === undefined) delete out[k];
    });
    out.hanzi = hz;
    out._mod = syncState.modMap[hz] || out._mod || 0;
    out._sm2Mod = syncState.sm2ModMap[hz] || out._sm2Mod || 0;
    return out;
  }

  function loadFbConfig() {
    const saved = safeJsonParse(rawGet(K_CFG), null);
    if (saved && saved.apiKey && saved.projectId && saved.appId) return saved;
    if (DEFAULT_FIREBASE_CONFIG && DEFAULT_FIREBASE_CONFIG.apiKey && DEFAULT_FIREBASE_CONFIG.projectId) {
      return Object.assign({}, DEFAULT_FIREBASE_CONFIG);
    }
    return saved || Object.assign({}, DEFAULT_FIREBASE_CONFIG);
  }

  function isFbConfigComplete(cfg) {
    return !!(cfg && cfg.apiKey && cfg.projectId && cfg.appId);
  }

  // Parser fleksibel: menerima JSON valid ATAU salinan JS "const firebaseConfig = { apiKey: '...' };"
  function parseConfigInput(rawText) {
    const txt = String(rawText || '').trim();
    if (!txt) return null;
    try {
      const direct = JSON.parse(txt);
      if (direct && typeof direct === 'object') return direct;
    } catch (e) {}

    const fields = ['apiKey', 'authDomain', 'projectId', 'storageBucket', 'messagingSenderId', 'appId', 'measurementId'];
    const parsed = {};
    fields.forEach(function (field) {
      const re = new RegExp('["\']?' + field + '["\']?\\s*:\\s*["\']([^"\']+)["\']');
      const m = txt.match(re);
      if (m && m[1]) parsed[field] = m[1].trim();
    });
    if (parsed.apiKey && parsed.projectId) return parsed;
    return null;
  }

  function explainFbError(err) {
    const code = (err && err.code) || '';
    const msg = (err && err.message) || String(err || 'Error tidak diketahui');
    if (code === 'permission-denied' || /insufficient permissions/i.test(msg)) {
      return 'Izin Firestore ditolak (permission-denied). Pastikan sudah login di kedua perangkat dengan akun yang sama dan sudah Publish file firestore.rules di Firebase Console.';
    }
    if (code === 'unauthenticated' || /app check/i.test(msg)) {
      return 'Ditolak autentikasi / App Check. Pastikan Email/Password aktif di Authentication dan App Check Firestore TIDAK berstatus Enforced dulu.';
    }
    if (code === 'failed-precondition') {
      return 'Firestore belum siap (failed-precondition). Cek apakah database Firestore sudah dibuat (Standard edition / mode produksi).';
    }
    if (code === 'unavailable' || /offline|network/i.test(msg)) {
      return 'Tidak dapat terhubung ke server Firestore (offline / jaringan lambat). Coba tekan Diagnostik atau Sinkron lagi saat sinyal stabil.';
    }
    if (code === 'auth/email-already-in-use') {
      return 'Email sudah terdaftar. Tekan tombol "Masuk" untuk login.';
    }
    if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') {
      return 'Email atau kata sandi salah. Periksa kembali atau tekan Daftar jika akun belum dibuat.';
    }
    if (code === 'auth/operation-not-allowed') {
      return 'Login Email/Password belum diaktifkan di Firebase Console > Authentication > Sign-in method.';
    }
    if (code === 'auth/weak-password') {
      return 'Kata sandi minimal 6 karakter.';
    }
    if (code === 'auth/invalid-api-key' || /api key not valid/i.test(msg)) {
      return 'API Key Firebase tidak valid. Salin ulang objek firebaseConfig dari Firebase Console > Project settings.';
    }
    if (code === 'resource-exhausted' || /exceeds the maximum allowed size/i.test(msg)) {
      return 'Ukuran dokumen melewati batas 1 MiB atau kuota Firestore harian habis.';
    }
    return (code ? code + ': ' : '') + msg;
  }

  // =========================================================================
  // SMART MERGE (VOCAB + META)
  // =========================================================================
  function isRichValue(v) {
    if (Array.isArray(v)) return v.length > 0;
    return v !== undefined && v !== null && String(v).trim() !== '';
  }

  function mergeVocabArrays(localArr, cloudArr, deletedMap) {
    const del = deletedMap || {};
    const localMap = new Map();
    const cloudMap = new Map();
    const allKeys = new Set();

    (localArr || []).forEach(function (c) {
      const hz = normHanzi(c);
      if (!hz) return;
      localMap.set(hz, c);
      allKeys.add(hz);
    });
    (cloudArr || []).forEach(function (c) {
      const hz = normHanzi(c);
      if (!hz) return;
      cloudMap.set(hz, c);
      allKeys.add(hz);
    });

    const merged = [];
    let addedFromCloud = 0;
    let updatedFromCloud = 0;
    let deletedFromCloud = 0;
    let localOnlyCount = 0;
    const changedDirtyBuckets = new Set();

    allKeys.forEach(function (hz) {
      const lCard = localMap.get(hz);
      const cCard = cloudMap.get(hz);
      const lMod = lCard ? (syncState.modMap[hz] || lCard._mod || 0) : 0;
      const cMod = cCard ? (cCard._mod || 0) : 0;
      const delTs = del[hz] || 0;

      // Hormati tombstone jika waktu hapus lebih baru dari modifikasi lokal & cloud
      if (delTs > 0 && delTs > Math.max(lMod, cMod)) {
        if (lCard) deletedFromCloud++;
        return;
      }

      if (!lCard && cCard) {
        const clean = Object.assign({}, cCard);
        syncState.modMap[hz] = cMod;
        syncState.sm2ModMap[hz] = cCard._sm2Mod || 0;
        merged.push(clean);
        addedFromCloud++;
        return;
      }

      if (lCard && !cCard) {
        merged.push(lCard);
        localOnlyCount++;
        changedDirtyBuckets.add(bucketOf(hz));
        return;
      }

      // Kedua perangkat punya kartu yang sama -> gabung cerdas
      const lSm2Mod = syncState.sm2ModMap[hz] || lCard._sm2Mod || 0;
      const cSm2Mod = cCard._sm2Mod || 0;

      const cloudTextNewer = cMod > lMod;
      const winner = cloudTextNewer ? cCard : lCard;
      const loser = cloudTextNewer ? lCard : cCard;
      const result = Object.assign({}, loser, winner);

      // Jangan timpa field kaya (contoh, mnemonic, kolokasi, tip, note) dengan string kosong
      const protectFields = ['pinyin', 'meaning', 'pos', 'example', 'mnemonic', 'tip', 'note', 'customSyl', 'collocations', 'synonyms', 'extSynonyms', 'tags'];
      protectFields.forEach(function (f) {
        if (!isRichValue(winner[f]) && isRichValue(loser[f])) {
          result[f] = loser[f];
        }
      });

      // Gabung tag tanpa duplikat jika salah satunya punya tambahan
      if (Array.isArray(winner.tags) || Array.isArray(loser.tags)) {
        const tSet = new Set([].concat(winner.tags || [], loser.tags || []).filter(Boolean));
        result.tags = Array.from(tSet);
      }

      // Resolusi progres SM-2
      let useCloudSm2 = false;
      if (cSm2Mod > lSm2Mod) {
        useCloudSm2 = true;
      } else if (cSm2Mod === lSm2Mod) {
        const cScore = (cCard.reps || 0) * 10000 + (cCard.interval || 0) * 100 + (cCard.lapses || 0);
        const lScore = (lCard.reps || 0) * 10000 + (lCard.interval || 0) * 100 + (lCard.lapses || 0);
        if (cScore > lScore || (cScore === lScore && (cCard.due || 0) > (lCard.due || 0))) {
          useCloudSm2 = true;
        }
      }
      const sm2Src = useCloudSm2 ? cCard : lCard;
      result.reps = sm2Src.reps || 0;
      result.interval = sm2Src.interval || 0;
      result.ease = sm2Src.ease || 2.5;
      result.due = sm2Src.due || 0;
      result.lapses = sm2Src.lapses || 0;
      result.star = !!(winner.star || (cloudTextNewer ? false : lCard.star));

      const beforeH = cardContentHash(lCard);
      const afterH = cardContentHash(result);
      if (beforeH !== afterH) {
        updatedFromCloud++;
      }
      const cloudBeforeH = cardContentHash(cCard);
      if (cloudBeforeH !== afterH) {
        changedDirtyBuckets.add(bucketOf(hz));
      }

      syncState.modMap[hz] = Math.max(lMod, cMod);
      syncState.sm2ModMap[hz] = Math.max(lSm2Mod, cSm2Mod);
      result._mod = syncState.modMap[hz];
      result._sm2Mod = syncState.sm2ModMap[hz];
      merged.push(result);
    });

    // Urutkan berdasarkan nomor kartu agar konsisten
    merged.sort(function (a, b) {
      return (Number(a.no) || 999999) - (Number(b.no) || 999999);
    });

    return {
      merged: merged,
      addedFromCloud: addedFromCloud,
      updatedFromCloud: updatedFromCloud,
      deletedFromCloud: deletedFromCloud,
      localOnlyCount: localOnlyCount,
      dirtyToPush: Array.from(changedDirtyBuckets)
    };
  }

  function mergeMetaObjects(localMeta, cloudMeta, cloudIsNewer) {
    const base = cloudIsNewer
      ? Object.assign({}, localMeta, cloudMeta)
      : Object.assign({}, cloudMeta, localMeta);

    // Pastikan history heatmap 12 minggu digabung tanpa hilang hari apa pun
    const hist = {};
    const lHist = (localMeta && localMeta.history) || {};
    const cHist = (cloudMeta && cloudMeta.history) || {};
    const allDays = new Set(Object.keys(lHist).concat(Object.keys(cHist)));
    allDays.forEach(function (day) {
      const a = lHist[day] || {};
      const b = cHist[day] || {};
      hist[day] = {
        rev: Math.max(a.rev || 0, b.rev || 0),
        newC: Math.max(a.newC || 0, b.newC || 0),
        qOk: Math.max(a.qOk || 0, b.qOk || 0),
        qTot: Math.max(a.qTot || 0, b.qTot || 0)
      };
    });
    base.history = hist;

    // Gabung readDone
    base.readDone = Array.from(new Set([].concat(localMeta.readDone || [], cloudMeta.readDone || [])));

    // Gabung customReadings (berdasarkan id)
    const rMap = new Map();
    [].concat(localMeta.customReadings || [], cloudMeta.customReadings || []).forEach(function (r) {
      if (r && r.id) rMap.set(r.id, r);
    });
    base.customReadings = Array.from(rMap.values());

    // Gabung customSentences (berdasarkan teks penuh)
    const sMap = new Map();
    [].concat(localMeta.customSentences || [], cloudMeta.customSentences || []).forEach(function (s) {
      if (s && s.full) sMap.set(s.full, s);
    });
    base.customSentences = Array.from(sMap.values());

    // Streak & kuis total ambil yang lebih tinggi
    base.streak = Math.max(localMeta.streak || 0, cloudMeta.streak || 0);
    base.quizTotal = Math.max(localMeta.quizTotal || 0, cloudMeta.quizTotal || 0);
    base.quizCorrect = Math.max(localMeta.quizCorrect || 0, cloudMeta.quizCorrect || 0);
    if ((cloudMeta.lastDay || '') > (localMeta.lastDay || '')) {
      base.lastDay = cloudMeta.lastDay;
      base.reviewedToday = cloudMeta.reviewedToday || 0;
      base.newToday = cloudMeta.newToday || 0;
    } else if ((cloudMeta.lastDay || '') === (localMeta.lastDay || '')) {
      base.reviewedToday = Math.max(localMeta.reviewedToday || 0, cloudMeta.reviewedToday || 0);
      base.newToday = Math.max(localMeta.newToday || 0, cloudMeta.newToday || 0);
    }

    return base;
  }

  function rebuildHashes(vocabArr) {
    const map = {};
    (vocabArr || []).forEach(function (c) {
      const hz = normHanzi(c);
      if (!hz) return;
      map[hz] = cardContentHash(c);
    });
    lastCardHashes = map;
    rawSet(K_HASHES, JSON.stringify(lastCardHashes));
  }

  function applyLocalData(vocabArr, metaObj, reasonCount) {
    isInternalWrite = true;
    try {
      rawSet(STORAGE_KEY, JSON.stringify(vocabArr));
      if (metaObj) rawSet(META_KEY, JSON.stringify(metaObj));
      rebuildHashes(vocabArr);
    } finally {
      isInternalWrite = false;
    }
    if (reasonCount > 0) {
      pendingReloadCount += reasonCount;
      showReloadBanner(pendingReloadCount);
      if (opts.autoReload && canSafeAutoReload()) {
        setTimeout(function () {
          if (pendingReloadCount > 0 && canSafeAutoReload()) {
            window.location.reload();
          }
        }, 1800);
      }
    }
  }

  function canSafeAutoReload() {
    if (document.querySelector('.modal-bg.open, .ai-drawer.open, #hcSyncModalBg.open')) return false;
    const ae = document.activeElement;
    if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT')) return false;
    return true;
  }

  // =========================================================================
  // INTERSEP LOCALSTORAGE (AUTO-DETECT TAMBAH / EDIT / HAPUS / REVIEW)
  // =========================================================================
  function handleLocalVocabWrite(rawJson) {
    const arr = safeJsonParse(rawJson, null);
    if (!Array.isArray(arr)) return;
    const now = Date.now();
    const newHashes = {};
    const dirtySet = new Set(syncState.dirtyBuckets || []);
    let changedCount = 0;

    arr.forEach(function (card) {
      const hz = normHanzi(card);
      if (!hz) return;
      const h = cardContentHash(card);
      newHashes[hz] = h;
      if (lastCardHashes[hz] !== h) {
        changedCount++;
        dirtySet.add(bucketOf(hz));
        syncState.modMap[hz] = now;
        // Jika SM-2 ikut berubah, catat _sm2Mod
        if (lastCardHashes[hz] !== undefined) {
          syncState.sm2ModMap[hz] = now;
        } else if ((card.reps || 0) > 0 || (card.lapses || 0) > 0) {
          syncState.sm2ModMap[hz] = now;
        }
        if (syncState.deleted && syncState.deleted[hz]) {
          delete syncState.deleted[hz];
        }
      }
    });

    // Deteksi kartu yang dihapus
    Object.keys(lastCardHashes).forEach(function (oldHz) {
      if (!newHashes[oldHz]) {
        changedCount++;
        dirtySet.add(bucketOf(oldHz));
        if (!syncState.deleted) syncState.deleted = {};
        syncState.deleted[oldHz] = now;
      }
    });

    lastCardHashes = newHashes;
    rawSet(K_HASHES, JSON.stringify(lastCardHashes));

    if (changedCount > 0) {
      syncState.dirtyBuckets = Array.from(dirtySet);
      saveSyncState();
      if (currentUser && opts.autoPush) {
        setStatus('pending', changedCount + ' perubahan menunggu push...');
        schedulePush();
      }
    }
  }

  Storage.prototype.setItem = function (key, value) {
    origSetItem.call(this, key, value);
    if (isInternalWrite || this !== localStorage) return;
    if (key === STORAGE_KEY) {
      try { handleLocalVocabWrite(value); } catch (e) {}
    } else if (key === META_KEY) {
      if (currentUser && opts.autoPush) schedulePush();
    }
  };

  function schedulePush() {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(function () {
      if (currentUser && opts.autoPush && !isSyncing) {
        pushToCloud(false);
      }
    }, opts.pushDebounceMs || 1800);
  }

  // =========================================================================
  // LOADER SDK FIREBASE & GOOGLE IDENTITY SERVICES
  // =========================================================================
  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      const existing = document.querySelector('script[src="' + src + '"]');
      if (existing) {
        if (existing.dataset.loaded === '1') return resolve();
        existing.addEventListener('load', resolve, { once: true });
        existing.addEventListener('error', reject, { once: true });
        return;
      }
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.crossOrigin = 'anonymous';
      s.onload = function () { s.dataset.loaded = '1'; resolve(); };
      s.onerror = function () { reject(new Error('Gagal memuat script: ' + src)); };
      document.head.appendChild(s);
    });
  }

  function ensureFirebaseSdk() {
    if (window.firebase && window.firebase.auth && window.firebase.firestore) {
      return Promise.resolve(window.firebase);
    }
    if (sdkLoadedPromise) return sdkLoadedPromise;
    const base = 'https://www.gstatic.com/firebasejs/' + FIREBASE_SDK_VER + '/';
    sdkLoadedPromise = loadScript(base + 'firebase-app-compat.js')
      .then(function () {
        return Promise.all([
          loadScript(base + 'firebase-auth-compat.js'),
          loadScript(base + 'firebase-firestore-compat.js')
        ]);
      })
      .then(function () {
        return window.firebase;
      })
      .catch(function (err) {
        sdkLoadedPromise = null;
        throw err;
      });
    return sdkLoadedPromise;
  }

  function ensureGsiSdk() {
    if (window.google && window.google.accounts && window.google.accounts.oauth2) {
      return Promise.resolve();
    }
    if (gsiLoadedPromise) return gsiLoadedPromise;
    gsiLoadedPromise = loadScript('https://accounts.google.com/gsi/client').catch(function (err) {
      gsiLoadedPromise = null;
      throw err;
    });
    return gsiLoadedPromise;
  }

  async function initFirebase() {
    const cfg = loadFbConfig();
    if (!isFbConfigComplete(cfg)) {
      setStatus('idle', 'Tempel firebaseConfig dulu');
      return false;
    }
    try {
      setStatus('syncing', 'Menyiapkan Firebase...');
      const fb = await ensureFirebaseSdk();
      if (!fb.apps.length) {
        fbApp = fb.initializeApp(cfg);
      } else {
        fbApp = fb.app();
      }
      fbAuth = fb.auth();
      fbDb = fb.firestore();
      try {
        fbDb.settings({ ignoreUndefinedProperties: true, experimentalAutoDetectLongPolling: true });
      } catch (e) {}
      try {
        await fbAuth.setPersistence(fb.auth.Auth.Persistence.LOCAL);
      } catch (e) {}

      if (!fbAuth.__hcBound) {
        fbAuth.__hcBound = true;
        fbAuth.onAuthStateChanged(function (user) {
          currentUser = user || null;
          stopMetaListener();
          renderAuthInfo();
          if (currentUser) {
            addLog('Masuk sebagai ' + (currentUser.email || currentUser.uid), 'ok');
            setStatus('syncing', 'Memeriksa data cloud...');
            startMetaListener();
            syncNow(true);
          } else {
            setStatus('idle', 'Belum login');
          }
        });
      }
      return true;
    } catch (err) {
      const em = explainFbError(err);
      setStatus('error', 'Gagal inisialisasi Firebase');
      addLog('Init Firebase gagal: ' + em, 'err');
      return false;
    }
  }

  // =========================================================================
  // FIRESTORE 20-BUCKET SYNC ENGINE
  // =========================================================================
  function getUserRefs() {
    if (!fbDb || !currentUser) return null;
    const uDoc = fbDb.collection('users').doc(currentUser.uid);
    return {
      metaRef: uDoc.collection('meta').doc('sync'),
      chunksCol: uDoc.collection('vocab_chunks')
    };
  }

  function groupIntoBuckets(vocabArr) {
    const buckets = [];
    for (let i = 0; i < NUM_BUCKETS; i++) buckets.push([]);
    (vocabArr || []).forEach(function (card) {
      const hz = normHanzi(card);
      if (!hz) return;
      const b = bucketOf(hz);
      buckets[b].push(sanitizeCardForCloud(card, hz));
    });
    return buckets;
  }

  async function writeBucketsBatched(chunksCol, bucketIndices, buckets, nowTs) {
    const BATCH_SIZE = 5;
    for (let start = 0; start < bucketIndices.length; start += BATCH_SIZE) {
      const slice = bucketIndices.slice(start, start + BATCH_SIZE);
      const batch = fbDb.batch();
      slice.forEach(function (idx) {
        const ref = chunksCol.doc(bucketId(idx));
        const items = buckets[idx] || [];
        batch.set(ref, {
          items: items,
          count: items.length,
          bucketIndex: idx,
          updatedAt: nowTs,
          deviceId: deviceId
        });
      });
      await batch.commit();
    }
  }

  async function tryReadLegacyVocabChunks(chunksCol) {
    const recovered = [];
    try {
      const snap = await chunksCol.get();
      if (!snap || snap.empty) return recovered;
      snap.forEach(function (docSnap) {
        const id = docSnap.id || '';
        const data = docSnap.data() || {};
        if (/^b\d{2}$/.test(id) && Array.isArray(data.items)) {
          data.items.forEach(function (entry) {
            const card = entry && (entry.d || entry.card || entry);
            if (card && typeof card === 'object' && normHanzi(card)) {
              if (entry.m && !card._mod) card._mod = Number(entry.m) || 0;
              recovered.push(card);
            }
          });
        } else if (/^bucket_\d+$/.test(id) && data.items && typeof data.items === 'object') {
          const vals = Array.isArray(data.items) ? data.items : Object.values(data.items);
          vals.forEach(function (entry) {
            const card = entry && (entry.card || entry.d || entry);
            if (card && typeof card === 'object' && normHanzi(card)) {
              if (entry.ts && !card._mod) card._mod = Number(entry.ts) || 0;
              recovered.push(card);
            }
          });
        }
      });
    } catch (e) {}
    return recovered;
  }

  async function fetchCloudBuckets(chunksCol, bucketIndices) {
    const promises = bucketIndices.map(function (idx) {
      return chunksCol.doc(bucketId(idx)).get().then(function (snap) {
        return { idx: idx, data: snap.exists ? snap.data() : null };
      });
    });
    const results = await Promise.all(promises);
    const items = [];
    results.forEach(function (r) {
      if (r.data && Array.isArray(r.data.items)) {
        r.data.items.forEach(function (c) { items.push(c); });
      }
    });
    return items;
  }

  async function pushToCloud(forceAll) {
    if (!currentUser || !fbDb) {
      addLog('Login Firebase dulu sebelum push.', 'warn');
      return false;
    }
    if (isSyncing) return false;
    isSyncing = true;
    try {
      const refs = getUserRefs();
      const vocab = getLocalVocab();
      const metaObj = sanitizeMetaForCloud(getLocalMeta());
      const nowTs = Date.now();

      // Cek apakah meta/sync sudah ada
      const metaSnap = await refs.metaRef.get();
      const prevMeta = metaSnap.exists ? metaSnap.data() : null;
      const isFirstPush = !prevMeta;

      let targetBuckets = [];
      if (forceAll || isFirstPush) {
        for (let i = 0; i < NUM_BUCKETS; i++) targetBuckets.push(i);
      } else {
        targetBuckets = Array.from(new Set(syncState.dirtyBuckets || [])).filter(function (n) {
          return Number.isInteger(n) && n >= 0 && n < NUM_BUCKETS;
        });
      }

      const buckets = groupIntoBuckets(vocab);
      setStatus('syncing', targetBuckets.length ? ('Mengunggah ' + targetBuckets.length + ' bucket...') : 'Menyimpan meta...');

      if (targetBuckets.length > 0) {
        await writeBucketsBatched(refs.chunksCol, targetBuckets, buckets, nowTs);
      }

      const newRev = ((prevMeta && Number(prevMeta.rev)) || 0) + 1;
      const mergedDeleted = Object.assign({}, (prevMeta && prevMeta.deleted) || {}, syncState.deleted || {});
      const delEntries = Object.entries(mergedDeleted);
      const prunedDeleted = {};
      delEntries.sort(function (a, b) { return b[1] - a[1]; }).slice(0, MAX_TOMBSTONES).forEach(function (p) {
        prunedDeleted[p[0]] = p[1];
      });

      await refs.metaRef.set({
        rev: newRev,
        updatedAt: window.firebase.firestore.FieldValue.serverTimestamp(),
        clientUpdatedAt: nowTs,
        deviceId: deviceId,
        dirtyBuckets: targetBuckets,
        totalCards: vocab.length,
        metaPayload: metaObj,
        deleted: prunedDeleted
      });

      syncState.lastAppliedRev = newRev;
      syncState.lastPushAt = nowTs;
      syncState.dirtyBuckets = [];
      syncState.deleted = prunedDeleted;
      saveSyncState();
      rebuildHashes(vocab);

      setStatus('synced', 'Tersinkron · ' + vocab.length + ' kata');
      addLog('Push berhasil (' + (targetBuckets.length || 0) + ' bucket, rev #' + newRev + ', ' + vocab.length + ' kata).', 'ok');
      renderSyncMetrics();
      return true;
    } catch (err) {
      const em = explainFbError(err);
      setStatus('error', 'Push gagal');
      addLog('Push gagal: ' + em, 'err');
      return false;
    } finally {
      isSyncing = false;
    }
  }

  async function pullFromCloud(optsPull) {
    const forceAll = !!(optsPull && optsPull.forceAll);
    const silentIfSame = !!(optsPull && optsPull.silentIfSame);
    if (!currentUser || !fbDb) {
      addLog('Login Firebase dulu sebelum pull.', 'warn');
      return { ok: false };
    }
    if (isSyncing) return { ok: false };
    isSyncing = true;
    try {
      const refs = getUserRefs();
      setStatus('syncing', 'Memeriksa pembaruan cloud...');
      const metaSnap = await refs.metaRef.get();
      if (!metaSnap.exists) {
        const legacyCards = await tryReadLegacyVocabChunks(refs.chunksCol);
        if (legacyCards.length > 0) {
          const localNow = getLocalVocab();
          const legMerge = mergeVocabArrays(localNow, legacyCards, syncState.deleted || {});
          applyLocalData(legMerge.merged, getLocalMeta(), legMerge.addedFromCloud + legMerge.updatedFromCloud);
          addLog('Migrasi otomatis ' + legacyCards.length + ' kartu dari format bucket lama (+' + legMerge.addedFromCloud + ' baru).', 'ok');
        } else {
          addLog('Cloud masih kosong — mengunggah data perangkat ini sebagai titik awal.', 'info');
        }
        isSyncing = false;
        const pushed = await pushToCloud(true);
        return { ok: pushed, initialized: true, migratedLegacy: legacyCards.length };
      }

      const cMeta = metaSnap.data() || {};
      const cloudRev = Number(cMeta.rev) || 0;
      const isFromSelf = cMeta.deviceId === deviceId;

      if (!forceAll && silentIfSame && cloudRev <= (syncState.lastAppliedRev || 0)) {
        const localLen = getLocalVocab().length;
        setStatus('synced', 'Tersinkron · ' + localLen + ' kata');
        return { ok: true, skipped: true };
      }

      // Putuskan bucket mana yang diambil
      let bucketsToFetch = [];
      const needAll = forceAll || (syncState.lastAppliedRev || 0) === 0 || (cloudRev - (syncState.lastAppliedRev || 0)) > 1 || !Array.isArray(cMeta.dirtyBuckets) || !cMeta.dirtyBuckets.length;
      if (needAll) {
        for (let i = 0; i < NUM_BUCKETS; i++) bucketsToFetch.push(i);
      } else {
        bucketsToFetch = Array.from(new Set(cMeta.dirtyBuckets)).filter(function (n) {
          return Number.isInteger(n) && n >= 0 && n < NUM_BUCKETS;
        });
      }

      setStatus('syncing', 'Mengunduh ' + bucketsToFetch.length + ' bucket...');
      const cloudItems = await fetchCloudBuckets(refs.chunksCol, bucketsToFetch);
      const localVocab = getLocalVocab();
      const mergedDeleted = Object.assign({}, syncState.deleted || {}, cMeta.deleted || {});

      // Jika hanya mengambil sebagian bucket, bandingkan lokal di bucket itu saja agar kartu bucket lain tetap utuh!
      let mergeRes;
      if (!needAll) {
        const fetchedSet = new Set(bucketsToFetch);
        const localInFetched = [];
        const localUntouched = [];
        localVocab.forEach(function (card) {
          const hz = normHanzi(card);
          if (hz && fetchedSet.has(bucketOf(hz))) localInFetched.push(card);
          else localUntouched.push(card);
        });
        mergeRes = mergeVocabArrays(localInFetched, cloudItems, mergedDeleted);
        const fullMerged = localUntouched.concat(mergeRes.merged);
        fullMerged.sort(function (a, b) { return (Number(a.no) || 999999) - (Number(b.no) || 999999); });
        mergeRes.merged = fullMerged;
      } else {
        mergeRes = mergeVocabArrays(localVocab, cloudItems, mergedDeleted);
      }

      const localMeta = getLocalMeta();
      const cloudAppMeta = (cMeta.metaPayload && typeof cMeta.metaPayload === 'object') ? cMeta.metaPayload : {};
      const cloudIsNewer = (Number(cMeta.clientUpdatedAt) || 0) >= (syncState.lastPushAt || 0);
      const mergedMeta = mergeMetaObjects(localMeta, cloudAppMeta, cloudIsNewer);

      syncState.lastAppliedRev = cloudRev;
      syncState.lastPullAt = Date.now();
      syncState.deleted = mergedDeleted;
      // Gabungkan bucket lokal yang belum ter-push dengan perbedaan yang terdeteksi
      const dirtyUnion = new Set([].concat(syncState.dirtyBuckets || [], mergeRes.dirtyToPush || []));
      syncState.dirtyBuckets = Array.from(dirtyUnion);
      saveSyncState();

      const totalChanges = mergeRes.addedFromCloud + mergeRes.updatedFromCloud + mergeRes.deletedFromCloud;
      applyLocalData(mergeRes.merged, mergedMeta, isFromSelf ? 0 : totalChanges);

      addLog(
        'Pull rev #' + cloudRev + ': +' + mergeRes.addedFromCloud + ' baru, ~' + mergeRes.updatedFromCloud +
        ' diperbarui, -' + mergeRes.deletedFromCloud + ' dihapus (total ' + mergeRes.merged.length + ' kata).',
        totalChanges > 0 ? 'ok' : 'info'
      );
      setStatus('synced', 'Tersinkron · ' + mergeRes.merged.length + ' kata');
      renderSyncMetrics();

      return { ok: true, mergeRes: mergeRes, rev: cloudRev };
    } catch (err) {
      const em = explainFbError(err);
      setStatus('error', 'Pull gagal');
      addLog('Pull gagal: ' + em, 'err');
      return { ok: false, error: em };
    } finally {
      isSyncing = false;
    }
  }

  async function syncNow(isAuto) {
    if (!currentUser || !fbDb) {
      if (!isAuto) openSyncModal();
      return;
    }
    const pullRes = await pullFromCloud({ forceAll: !isAuto && (syncState.lastAppliedRev || 0) === 0, silentIfSame: !!isAuto });
    if (pullRes.initialized) return;
    if (pullRes.ok && (syncState.dirtyBuckets || []).length > 0) {
      await pushToCloud(false);
    }
  }

  function startMetaListener() {
    stopMetaListener();
    const refs = getUserRefs();
    if (!refs) return;
    unsubMeta = refs.metaRef.onSnapshot(
      { includeMetadataChanges: false },
      function (snap) {
        if (!snap.exists) return;
        const d = snap.data() || {};
        const rev = Number(d.rev) || 0;
        if (d.deviceId === deviceId) return;
        if (rev > (syncState.lastAppliedRev || 0) && opts.autoPull && !isSyncing) {
          addLog('Deteksi update real-time rev #' + rev + ' dari perangkat lain.', 'info');
          pullFromCloud({ forceAll: false, silentIfSame: true });
        }
      },
      function (err) {
        const em = explainFbError(err);
        setStatus('error', 'Listener terputus');
        addLog('Listener error: ' + em, 'err');
      }
    );
  }

  function stopMetaListener() {
    if (unsubMeta) {
      try { unsubMeta(); } catch (e) {}
      unsubMeta = null;
    }
  }

  async function runDiagnostics() {
    const outEl = document.getElementById('hcSyncDiagOut');
    if (outEl) {
      outEl.style.display = 'block';
      outEl.textContent = 'Menjalankan pemeriksaan...';
    }
    const lines = [];
    const cfg = loadFbConfig();
    lines.push('• Origin: ' + window.location.origin + window.location.pathname);
    lines.push('• Device ID: ' + deviceId);
    lines.push('• Online: ' + (navigator.onLine ? 'Ya' : 'Tidak'));
    lines.push('• Kartu Lokal: ' + getLocalVocab().length + ' (rev lokal #' + (syncState.lastAppliedRev || 0) + ')');
    lines.push('• Bucket Kotor Menunggu Push: ' + (syncState.dirtyBuckets || []).length);
    lines.push('• Config Firebase: ' + (isFbConfigComplete(cfg) ? ('OK (' + cfg.projectId + ')') : 'BELUM LENGKAP'));

    if (!isFbConfigComplete(cfg)) {
      lines.push('→ Lengkapi apiKey, projectId, dan appId terlebih dahulu.');
    } else if (!fbAuth || !currentUser) {
      lines.push('• Auth: BELUM LOGIN');
      lines.push('→ Silakan daftar/masuk dengan Email & Password yang sama di HP & Tablet.');
    } else {
      lines.push('• Auth UID: ' + currentUser.uid + ' (' + (currentUser.email || '-') + ')');
      try {
        const refs = getUserRefs();
        const mSnap = await refs.metaRef.get();
        if (mSnap.exists) {
          const md = mSnap.data() || {};
          lines.push('• Firestore Baca: OK (rev cloud #' + (md.rev || 0) + ', totalCards: ' + (md.totalCards || 0) + ', dari: ' + (md.deviceId || '-') + ')');
        } else {
          lines.push('• Firestore Baca: OK (dokumen meta/sync belum ada — tekan Push Semua)');
        }
        try {
          const cSnap = await refs.chunksCol.get();
          let v2Cnt = 0, legCnt = 0;
          if (cSnap && !cSnap.empty) {
            cSnap.forEach(function (d) {
              if (/^chunk_\d{2}$/.test(d.id)) v2Cnt++;
              else if (/^(b\d{2}|bucket_\d+)$/.test(d.id)) legCnt++;
            });
          }
          lines.push('• Bucket Firestore: ' + v2Cnt + ' chunk v2' + (legCnt ? (', ' + legCnt + ' bucket lama terdeteksi (otomatis dimigrasi saat Pull)') : ''));
        } catch (e) {}
        // Test tulis ringan di meta/diag
        const diagRef = fbDb.collection('users').doc(currentUser.uid).collection('meta').doc('diag');
        await diagRef.set({ pingAt: Date.now(), deviceId: deviceId });
        lines.push('• Firestore Tulis: OK (Rules mengizinkan baca/tulis user ini!)');
      } catch (err) {
        lines.push('• Firestore ERROR: ' + explainFbError(err));
      }
    }

    const txt = lines.join('\n');
    if (outEl) outEl.textContent = txt;
    addLog('Diagnostik selesai dijalankan.', 'info');
  }

  // =========================================================================
  // GOOGLE DRIVE SYNC (MODE INSTAN PICKER + MODE OAUTH API v3)
  // =========================================================================
  function exportBackupObject() {
    return {
      format: 'hanzicraft-backup-v2',
      exportedAt: Date.now(),
      deviceId: deviceId,
      vocab: getLocalVocab(),
      meta: sanitizeMetaForCloud(getLocalMeta()),
      syncMeta: {
        modMap: syncState.modMap || {},
        sm2ModMap: syncState.sm2ModMap || {},
        deleted: syncState.deleted || {}
      }
    };
  }

  function downloadJsonForDrive() {
    const payload = exportBackupObject();
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    const d = new Date();
    const dateTag = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'hanzicraft-drive-sync-' + dateTag + '.json';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    addLog('File backup JSON diunduh — simpan ke Google Drive.', 'ok');
  }

  function importAndMergeJsonData(parsedObj, sourceLabel) {
    let incomingVocab = [];
    let incomingMeta = {};
    let incomingDeleted = {};
    let incomingMod = {};

    if (Array.isArray(parsedObj)) {
      incomingVocab = parsedObj;
    } else if (parsedObj && typeof parsedObj === 'object') {
      incomingVocab = Array.isArray(parsedObj.vocab) ? parsedObj.vocab : (Array.isArray(parsedObj.data) ? parsedObj.data : []);
      incomingMeta = (parsedObj.meta && typeof parsedObj.meta === 'object') ? parsedObj.meta : {};
      if (parsedObj.syncMeta && typeof parsedObj.syncMeta === 'object') {
        incomingDeleted = parsedObj.syncMeta.deleted || {};
        incomingMod = parsedObj.syncMeta.modMap || {};
      }
    }

    if (!incomingVocab.length) {
      throw new Error('Format file JSON tidak berisi daftar kosakata.');
    }

    // Salin timestamp mod bila ada
    Object.keys(incomingMod).forEach(function (hz) {
      if ((incomingMod[hz] || 0) > (syncState.modMap[hz] || 0)) {
        syncState.modMap[hz] = incomingMod[hz];
      }
    });

    const localVocab = getLocalVocab();
    const mergedDeleted = Object.assign({}, syncState.deleted || {}, incomingDeleted);
    const mergeRes = mergeVocabArrays(localVocab, incomingVocab, mergedDeleted);
    const mergedMeta = mergeMetaObjects(getLocalMeta(), incomingMeta, false);

    syncState.deleted = mergedDeleted;
    if (mergeRes.dirtyToPush && mergeRes.dirtyToPush.length) {
      syncState.dirtyBuckets = Array.from(new Set([].concat(syncState.dirtyBuckets || [], mergeRes.dirtyToPush)));
    }
    saveSyncState();

    const changeCnt = mergeRes.addedFromCloud + mergeRes.updatedFromCloud + mergeRes.deletedFromCloud;
    applyLocalData(mergeRes.merged, mergedMeta, changeCnt);
    addLog(
      sourceLabel + ': +' + mergeRes.addedFromCloud + ' baru, ~' + mergeRes.updatedFromCloud +
      ' diperbarui (total ' + mergeRes.merged.length + ' kata).',
      'ok'
    );
    if (currentUser && mergeRes.dirtyToPush.length && opts.autoPush) {
      schedulePush();
    }
    renderSyncMetrics();
    return mergeRes;
  }

  function requestGdriveToken() {
    return new Promise(async function (resolve, reject) {
      const clientId = (rawGet(K_GDRIVE_CLIENT) || '').trim();
      if (!clientId) {
        return reject(new Error('Masukkan Google OAuth Web Client ID dulu.'));
      }
      if (gdriveToken && Date.now() < gdriveTokenExp - 60000) {
        return resolve(gdriveToken);
      }
      try {
        await ensureGsiSdk();
        const tc = window.google.accounts.oauth2.initTokenClient({
          client_id: clientId,
          scope: DRIVE_SCOPE,
          callback: function (resp) {
            if (resp && resp.access_token) {
              gdriveToken = resp.access_token;
              gdriveTokenExp = Date.now() + ((Number(resp.expires_in) || 3500) * 1000);
              renderGdriveStatus();
              resolve(gdriveToken);
            } else {
              reject(new Error((resp && resp.error) || 'Gagal mendapatkan token Google Drive.'));
            }
          }
        });
        tc.requestAccessToken({ prompt: gdriveToken ? '' : 'consent' });
      } catch (err) {
        reject(err);
      }
    });
  }

  async function findGdriveFileId(token) {
    const q = encodeURIComponent("name='" + DRIVE_FILE_NAME + "' and trashed=false");
    const url = 'https://www.googleapis.com/drive/v3/files?q=' + q + '&spaces=drive&fields=files(id,name,modifiedTime)';
    const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
    if (!res.ok) throw new Error('Drive search error HTTP ' + res.status);
    const data = await res.json();
    return (data.files && data.files.length) ? data.files[0].id : null;
  }

  async function pushToGoogleDrive() {
    try {
      setGdriveBusy(true, 'Menghubungkan Google Drive...');
      const token = await requestGdriveToken();
      const fileId = await findGdriveFileId(token);
      const bodyJson = JSON.stringify(exportBackupObject());
      const metadata = fileId ? { name: DRIVE_FILE_NAME } : { name: DRIVE_FILE_NAME, mimeType: 'application/json' };
      const boundary = 'hc_drive_boundary_' + Date.now();
      const multipart =
        '--' + boundary + '\r\n' +
        'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
        JSON.stringify(metadata) + '\r\n' +
        '--' + boundary + '\r\n' +
        'Content-Type: application/json\r\n\r\n' +
        bodyJson + '\r\n' +
        '--' + boundary + '--';

      const uploadUrl = fileId
        ? ('https://www.googleapis.com/upload/drive/v3/files/' + fileId + '?uploadType=multipart')
        : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart';
      const res = await fetch(uploadUrl, {
        method: fileId ? 'PATCH' : 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'multipart/related; boundary=' + boundary
        },
        body: multipart
      });
      if (!res.ok) throw new Error('Upload Drive gagal HTTP ' + res.status);
      setGdriveBusy(false, 'Tersimpan di Drive (' + DRIVE_FILE_NAME + ')');
      addLog('Google Drive Push berhasil (' + DRIVE_FILE_NAME + ').', 'ok');
    } catch (err) {
      setGdriveBusy(false, 'Gagal: ' + (err.message || err));
      addLog('Google Drive Push gagal: ' + (err.message || err), 'err');
    }
  }

  async function pullFromGoogleDrive() {
    try {
      setGdriveBusy(true, 'Mencari ' + DRIVE_FILE_NAME + ' di Drive...');
      const token = await requestGdriveToken();
      const fileId = await findGdriveFileId(token);
      if (!fileId) {
        setGdriveBusy(false, 'Belum ada ' + DRIVE_FILE_NAME + ' di Drive. Push dulu.');
        return;
      }
      const res = await fetch('https://www.googleapis.com/drive/v3/files/' + fileId + '?alt=media', {
        headers: { Authorization: 'Bearer ' + token }
      });
      if (!res.ok) throw new Error('Download Drive gagal HTTP ' + res.status);
      const data = await res.json();
      const r = importAndMergeJsonData(data, 'Google Drive');
      setGdriveBusy(false, 'Selesai (+' + r.addedFromCloud + ' baru, ~' + r.updatedFromCloud + ' ubah)');
    } catch (err) {
      setGdriveBusy(false, 'Gagal: ' + (err.message || err));
      addLog('Google Drive Pull gagal: ' + (err.message || err), 'err');
    }
  }

  // =========================================================================
  // UI INJECTION (HEADER SYNC BUTTON + MODAL + DATA TAB PANEL)
  // =========================================================================
  const CLOUD_SVG = '<svg class="i" viewBox="0 0 24 24"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>';
  const SYNC_SVG = '<svg class="i i-sm" viewBox="0 0 24 24"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>';
  const DRIVE_SVG = '<svg class="i i-sm" viewBox="0 0 24 24"><path d="M12 3 4 17l3.5 4h9L20 17 12 3z"/><path d="M4 17h16M8.5 9l7.5 8"/></svg>';

  function injectStyles() {
    if (document.getElementById('hcSyncStyles')) return;
    const css = [
      '.hc-sync-hdr-btn { position: relative; }',
      '.hc-sync-dot { position: absolute; top: 5px; right: 5px; width: 8px; height: 8px; border-radius: 50%; background: var(--muted); border: 1.5px solid var(--surface); }',
      '.hc-sync-dot.synced { background: var(--ok); }',
      '.hc-sync-dot.syncing { background: var(--accent); animation: hcSyncPulse 1s infinite ease-in-out; }',
      '.hc-sync-dot.pending { background: var(--warn); }',
      '.hc-sync-dot.error { background: var(--err); }',
      '@keyframes hcSyncPulse { 0%,100%{transform:scale(1);opacity:1} 50%{transform:scale(1.35);opacity:.55} }',
      '.hc-reload-bar { position: fixed; top: calc(var(--header-h, 58px) + 8px); left: 50%; transform: translateX(-50%); z-index: 700; background: var(--accent); color: #fff; padding: 8px 14px; border-radius: 999px; box-shadow: 0 10px 30px rgba(2,132,199,.35); display: none; align-items: center; gap: 10px; font-size: 12.5px; font-weight: 650; max-width: 94vw; }',
      '.hc-reload-bar.show { display: flex; }',
      '.hc-reload-bar button { border: none; background: #fff; color: #0369a1; border-radius: 999px; padding: 4px 10px; font-size: 12px; font-weight: 700; cursor: pointer; font-family: inherit; }',
      '.hc-sync-tabs { display: flex; gap: 4px; padding: 3px; background: var(--bg-subtle); border: 1px solid var(--border); border-radius: 10px; margin-bottom: 12px; }',
      '.hc-sync-tab { flex: 1; border: none; background: transparent; color: var(--muted); font-family: inherit; font-size: 12.5px; font-weight: 650; padding: 7px 10px; border-radius: 8px; cursor: pointer; }',
      '.hc-sync-tab.active { background: var(--surface); color: var(--ink); box-shadow: var(--shadow-xs); }',
      '.hc-sync-stat { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 10px; }',
      '.hc-sync-kpi { background: var(--surface-2); border: 1px solid var(--border); border-radius: 10px; padding: 8px 10px; text-align: center; }',
      '.hc-sync-kpi small { display: block; font-size: 10px; color: var(--muted); text-transform: uppercase; font-weight: 700; }',
      '.hc-sync-kpi b { font-size: 13px; color: var(--ink); }',
      '.hc-sync-log { background: var(--surface-2); border: 1px solid var(--border); border-radius: 10px; padding: 8px 10px; max-height: 150px; overflow-y: auto; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; line-height: 1.45; }',
      '.hc-sync-log .ok { color: var(--ok); }',
      '.hc-sync-log .warn { color: var(--warn); }',
      '.hc-sync-log .err { color: var(--err); }',
      '.hc-sync-diag { display: none; white-space: pre-wrap; background: var(--bg-subtle); border: 1px solid var(--border); border-radius: 10px; padding: 9px 11px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; margin-top: 8px; line-height: 1.45; color: var(--ink-2); }',
      '.hc-sync-row { display: flex; gap: 7px; flex-wrap: wrap; align-items: center; margin-top: 8px; }',
      '.hc-sync-card-shortcut { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }'
    ].join('\n');
    const st = document.createElement('style');
    st.id = 'hcSyncStyles';
    st.textContent = css;
    document.head.appendChild(st);
  }

  function injectHeaderButton() {
    const hdrRight = document.querySelector('header .header-right');
    if (!hdrRight || document.getElementById('hcSyncHeaderBtn')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'hcSyncHeaderBtn';
    btn.className = 'icon-btn hc-sync-hdr-btn';
    btn.title = 'Sinkron Cloud (Firebase & Google Drive)';
    btn.setAttribute('aria-label', 'Sinkron Cloud');
    btn.innerHTML = CLOUD_SVG + '<span class="hc-sync-dot" id="hcSyncHdrDot"></span>';
    btn.onclick = openSyncModal;
    hdrRight.insertBefore(btn, hdrRight.firstChild);
  }

  function injectReloadBanner() {
    if (document.getElementById('hcReloadBanner')) return;
    const bar = document.createElement('div');
    bar.id = 'hcReloadBanner';
    bar.className = 'hc-reload-bar';
    bar.innerHTML = '<span id="hcReloadText">Data baru dari perangkat lain tersedia</span><button type="button" id="btnHcDoReload">Muat Ulang</button><button type="button" id="btnHcHideReload" style="background:transparent;color:#fff;padding:4px 6px;">×</button>';
    document.body.appendChild(bar);
    bar.querySelector('#btnHcDoReload').onclick = function () { window.location.reload(); };
    bar.querySelector('#btnHcHideReload').onclick = function () { pendingReloadCount = 0; bar.classList.remove('show'); };
  }

  function showReloadBanner(cnt) {
    const bar = document.getElementById('hcReloadBanner');
    const txt = document.getElementById('hcReloadText');
    if (!bar || !txt) return;
    txt.textContent = cnt + ' perubahan kosakata baru masuk!';
    bar.classList.add('show');
  }

  function injectSyncModal() {
    if (document.getElementById('hcSyncModalBg')) return;
    const cfg = loadFbConfig();
    const bg = document.createElement('div');
    bg.id = 'hcSyncModalBg';
    bg.className = 'modal-bg';
    bg.setAttribute('role', 'dialog');
    bg.setAttribute('aria-modal', 'true');
    bg.innerHTML = [
      '<div class="modal" style="max-width:520px;">',
      '  <div class="modal-head">',
      '    <h3 style="display:flex;align-items:center;gap:7px;">' + SYNC_SVG + ' Sinkron Cloud & Drive</h3>',
      '    <button class="icon-btn" id="btnHcCloseSync" type="button" aria-label="Tutup"><svg class="i" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg></button>',
      '  </div>',

      '  <div class="hc-sync-stat">',
      '    <div class="hc-sync-kpi"><small>Status</small><b id="hcMStat">' + escHtml(currentStatusText) + '</b></div>',
      '    <div class="hc-sync-kpi"><small>Kartu Lokal</small><b id="hcMLocalCnt">' + getLocalVocab().length + '</b></div>',
      '    <div class="hc-sync-kpi"><small>Device</small><b style="font-size:11px;">' + escHtml(deviceId.slice(0, 12)) + '</b></div>',
      '  </div>',

      '  <div class="hc-sync-tabs">',
      '    <button type="button" class="hc-sync-tab active" data-hctab="fb">Firebase (Real-time)</button>',
      '    <button type="button" class="hc-sync-tab" data-hctab="gd">Google Drive</button>',
      '  </div>',

      '  <!-- TAB FIREBASE -->',
      '  <div id="hcTabFb">',
      '    <div id="hcAuthBox" style="padding:10px 12px;border-radius:12px;background:var(--surface-2);border:1px solid var(--border);margin-bottom:10px;">',
      '      <div id="hcAuthLoggedOut">',
      '        <div class="field"><label for="hcEmail">Email Akun Sync</label><input type="email" id="hcEmail" placeholder="email@contoh.com" autocomplete="email" /></div>',
      '        <div class="field"><label for="hcPass">Kata Sandi (min. 6 karakter)</label><input type="password" id="hcPass" placeholder="Kata sandi" autocomplete="current-password" /></div>',
      '        <div class="hc-sync-row">',
      '          <button type="button" class="btn btn-sm btn-primary" id="btnHcLogin">Masuk</button>',
      '          <button type="button" class="btn btn-sm" id="btnHcRegister">Daftar Akun</button>',
      '          <button type="button" class="btn btn-xs btn-ghost" id="btnHcResetPass">Lupa Sandi?</button>',
      '        </div>',
      '      </div>',
      '      <div id="hcAuthLoggedIn" style="display:none;">',
      '        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">',
      '          <div style="font-size:12.5px;"><strong id="hcUserEmail">—</strong><div style="font-size:11px;color:var(--muted);">UID: <span id="hcUserUid">—</span></div></div>',
      '          <button type="button" class="btn btn-xs btn-danger" id="btnHcLogout">Keluar</button>',
      '        </div>',
      '      </div>',
      '    </div>',

      '    <div class="hc-sync-row" style="margin-bottom:10px;">',
      '      <button type="button" class="btn btn-sm btn-primary" id="btnHcSyncNow">' + SYNC_SVG + ' Sinkron Sekarang</button>',
      '      <button type="button" class="btn btn-sm" id="btnHcPushAll">Push Semua (20 Bucket)</button>',
      '      <button type="button" class="btn btn-sm" id="btnHcPullAll">Pull & Gabung</button>',
      '      <button type="button" class="btn btn-xs" id="btnHcDiag">Diagnostik</button>',
      '    </div>',

      '    <div style="display:flex;gap:14px;flex-wrap:wrap;font-size:12px;color:var(--ink-2);margin-bottom:10px;">',
      '      <label class="toggle-lbl"><input type="checkbox" id="chkHcAutoPush" ' + (opts.autoPush ? 'checked' : '') + '/> Auto-Push</label>',
      '      <label class="toggle-lbl"><input type="checkbox" id="chkHcAutoPull" ' + (opts.autoPull ? 'checked' : '') + '/> Auto-Pull Real-time</label>',
      '      <label class="toggle-lbl"><input type="checkbox" id="chkHcAutoReload" ' + (opts.autoReload ? 'checked' : '') + '/> Auto-Muat Ulang</label>',
      '    </div>',

      '    <details id="hcCfgDetails" ' + (isFbConfigComplete(cfg) ? '' : 'open') + ' style="margin-bottom:10px;">',
      '      <summary style="cursor:pointer;font-size:12.5px;font-weight:700;color:var(--accent-text);margin-bottom:6px;">Konfigurasi Firebase (hanziflashcard-6c3a3)</summary>',
      '      <div class="field-hint" style="margin-bottom:6px;">Tempel seluruh potongan <code>const firebaseConfig = { ... };</code> dari Firebase Console &gt; Project settings &gt; Your apps (Web):</div>',
      '      <textarea id="hcCfgRaw" rows="5" style="width:100%;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;" placeholder=\'{\n  "apiKey": "...",\n  "authDomain": "hanziflashcard-6c3a3.firebaseapp.com",\n  "projectId": "hanziflashcard-6c3a3",\n  "appId": "..."\n}\'>' + (isFbConfigComplete(cfg) ? escHtml(JSON.stringify(cfg, null, 2)) : '') + '</textarea>',
      '      <div class="hc-sync-row">',
      '        <button type="button" class="btn btn-xs btn-primary" id="btnHcSaveCfg">Simpan Config & Hubungkan</button>',
      '        <span id="hcCfgMsg" style="font-size:11.5px;color:var(--muted);"></span>',
      '      </div>',
      '    </details>',

      '    <pre id="hcSyncDiagOut" class="hc-sync-diag"></pre>',
      '  </div>',

      '  <!-- TAB GOOGLE DRIVE -->',
      '  <div id="hcTabGd" style="display:none;">',
      '    <div style="padding:10px 12px;border-radius:12px;background:var(--surface-2);border:1px solid var(--border);margin-bottom:10px;">',
      '      <strong style="font-size:13px;">Mode Cepat (Tanpa Setup)</strong>',
      '      <div class="field-hint" style="margin:3px 0 8px;">Di HP/Tablet Android, simpan & ambil file JSON langsung melalui picker aplikasi Google Drive — tanpa perlu OAuth Client ID.</div>',
      '      <div class="hc-sync-row">',
      '        <button type="button" class="btn btn-sm btn-primary" id="btnHcDriveDl">' + DRIVE_SVG + ' Unduh JSON ke Drive</button>',
      '        <label class="btn btn-sm" style="cursor:pointer;">Impor & Gabung JSON<input type="file" id="hcDriveFileIn" accept=".json" style="display:none;" /></label>',
      '      </div>',
      '    </div>',

      '    <div style="padding:10px 12px;border-radius:12px;background:var(--surface-2);border:1px solid var(--border);">',
      '      <strong style="font-size:13px;">Mode Google Drive API Langsung (Opsional)</strong>',
      '      <div class="field-hint" style="margin:3px 0 7px;">Otomatis membuat & menggabung <code>' + DRIVE_FILE_NAME + '</code> di Drive. Origin di Google Cloud Console: <code>' + escHtml(window.location.origin) + '</code></div>',
      '      <div class="input-group">',
      '        <input type="text" id="hcGdriveClientId" placeholder="xxxx.apps.googleusercontent.com" value="' + escHtml(rawGet(K_GDRIVE_CLIENT) || '') + '" />',
      '        <button type="button" class="mini-act accent" id="btnHcSaveGdriveId">Simpan</button>',
      '      </div>',
      '      <div class="hc-sync-row">',
      '        <button type="button" class="btn btn-sm btn-primary" id="btnHcGdPush">Push ke Drive</button>',
      '        <button type="button" class="btn btn-sm" id="btnHcGdPull">Pull & Gabung dari Drive</button>',
      '      </div>',
      '      <div id="hcGdriveStatus" class="field-hint" style="margin-top:6px;">Siap.</div>',
      '    </div>',
      '  </div>',

      '  <div style="margin-top:12px;">',
      '    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">',
      '      <span style="font-size:11px;font-weight:700;text-transform:uppercase;color:var(--muted);">Log Sinkron</span>',
      '      <button type="button" class="btn btn-xs btn-ghost" id="btnHcClearLog">Bersihkan</button>',
      '    </div>',
      '    <div class="hc-sync-log" id="hcSyncLogBox"></div>',
      '  </div>',
      '</div>'
    ].join('\n');

    document.body.appendChild(bg);
    bindModalEvents(bg);
  }

  function injectDataTabCard() {
    if (document.getElementById('hcDataSyncBox')) return;
    const anchor = document.getElementById('syncStatus');
    const hostBox = anchor ? anchor.closest('.surface-box') : null;
    if (!hostBox) return;

    const card = document.createElement('div');
    card.id = 'hcDataSyncBox';
    card.className = 'surface-box';
    card.innerHTML = [
      '<div class="hc-sync-card-shortcut">',
      '  <div>',
      '    <h3 class="box-title" style="margin-bottom:2px;">' + CLOUD_SVG + ' Sinkron Lintas Perangkat (Firebase & Drive)</h3>',
      '    <p class="box-sub" style="margin-bottom:0;" id="hcDataSyncSub">Status: ' + escHtml(currentStatusText) + ' · 20 bucket real-time + backup Google Drive</p>',
      '  </div>',
      '  <div class="hc-sync-row" style="margin-top:0;">',
      '    <button type="button" class="btn btn-sm btn-primary" id="btnHcDataSyncNow">' + SYNC_SVG + ' Sinkron</button>',
      '    <button type="button" class="btn btn-sm" id="btnHcDataOpenCfg">Pengaturan Cloud & Drive</button>',
      '  </div>',
      '</div>'
    ].join('\n');

    hostBox.parentNode.insertBefore(card, hostBox);
    document.getElementById('btnHcDataSyncNow').onclick = function () { syncNow(false); };
    document.getElementById('btnHcDataOpenCfg').onclick = openSyncModal;
  }

  function bindModalEvents(bg) {
    document.getElementById('btnHcCloseSync').onclick = closeSyncModal;
    bg.addEventListener('click', function (e) { if (e.target === bg) closeSyncModal(); });

    bg.querySelectorAll('[data-hctab]').forEach(function (tabBtn) {
      tabBtn.onclick = function () {
        const t = tabBtn.dataset.hctab;
        bg.querySelectorAll('[data-hctab]').forEach(function (x) { x.classList.toggle('active', x === tabBtn); });
        document.getElementById('hcTabFb').style.display = t === 'fb' ? 'block' : 'none';
        document.getElementById('hcTabGd').style.display = t === 'gd' ? 'block' : 'none';
      };
    });

    document.getElementById('btnHcSaveCfg').onclick = async function () {
      const raw = document.getElementById('hcCfgRaw').value;
      const msgEl = document.getElementById('hcCfgMsg');
      const parsed = parseConfigInput(raw);
      if (!parsed || !parsed.apiKey || !parsed.projectId || !parsed.appId) {
        msgEl.style.color = 'var(--err)';
        msgEl.textContent = 'Pastikan apiKey, projectId, dan appId ada.';
        return;
      }
      rawSet(K_CFG, JSON.stringify(parsed));
      msgEl.style.color = 'var(--ok)';
      msgEl.textContent = 'Tersimpan! Menghubungkan...';
      addLog('Config Firebase disimpan untuk project ' + parsed.projectId + '.', 'ok');
      // Jika sebelumnya sudah terinisialisasi, reload agar instance baru aktif bersih
      if (fbApp && fbApp.options && fbApp.options.projectId !== parsed.projectId) {
        window.location.reload();
        return;
      }
      await initFirebase();
    };

    document.getElementById('btnHcLogin').onclick = async function () {
      const em = document.getElementById('hcEmail').value.trim();
      const pw = document.getElementById('hcPass').value;
      if (!fbAuth) { const ok = await initFirebase(); if (!ok) return; }
      if (!em || !pw) { addLog('Isi email & kata sandi dulu.', 'warn'); return; }
      try {
        await fbAuth.signInWithEmailAndPassword(em, pw);
      } catch (err) {
        addLog('Login gagal: ' + explainFbError(err), 'err');
      }
    };

    document.getElementById('btnHcRegister').onclick = async function () {
      const em = document.getElementById('hcEmail').value.trim();
      const pw = document.getElementById('hcPass').value;
      if (!fbAuth) { const ok = await initFirebase(); if (!ok) return; }
      if (!em || !pw || pw.length < 6) { addLog('Email wajib diisi & sandi min. 6 karakter.', 'warn'); return; }
      try {
        await fbAuth.createUserWithEmailAndPassword(em, pw);
      } catch (err) {
        addLog('Daftar gagal: ' + explainFbError(err), 'err');
      }
    };

    document.getElementById('btnHcResetPass').onclick = async function () {
      const em = document.getElementById('hcEmail').value.trim();
      if (!fbAuth) { const ok = await initFirebase(); if (!ok) return; }
      if (!em) { addLog('Isi alamat email dulu untuk reset sandi.', 'warn'); return; }
      try {
        await fbAuth.sendPasswordResetEmail(em);
        addLog('Email reset sandi dikirim ke ' + em + '.', 'ok');
      } catch (err) {
        addLog('Gagal kirim reset: ' + explainFbError(err), 'err');
      }
    };

    document.getElementById('btnHcLogout').onclick = async function () {
      if (fbAuth) await fbAuth.signOut();
      addLog('Berhasil keluar akun sync.', 'info');
    };

    document.getElementById('btnHcSyncNow').onclick = function () { syncNow(false); };
    document.getElementById('btnHcPushAll').onclick = function () { pushToCloud(true); };
    document.getElementById('btnHcPullAll').onclick = function () { pullFromCloud({ forceAll: true, silentIfSame: false }); };
    document.getElementById('btnHcDiag').onclick = runDiagnostics;

    document.getElementById('chkHcAutoPush').onchange = function (e) { opts.autoPush = !!e.target.checked; saveOpts(); };
    document.getElementById('chkHcAutoPull').onchange = function (e) { opts.autoPull = !!e.target.checked; saveOpts(); };
    document.getElementById('chkHcAutoReload').onchange = function (e) { opts.autoReload = !!e.target.checked; saveOpts(); };

    // Google Drive buttons
    document.getElementById('btnHcDriveDl').onclick = downloadJsonForDrive;
    document.getElementById('hcDriveFileIn').onchange = function (e) {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      const r = new FileReader();
      r.onload = function () {
        try {
          const parsed = JSON.parse(String(r.result || ''));
          importAndMergeJsonData(parsed, 'Impor Drive JSON');
        } catch (err) {
          addLog('Impor JSON gagal: ' + (err.message || err), 'err');
        }
        e.target.value = '';
      };
      r.readAsText(f);
    };
    document.getElementById('btnHcSaveGdriveId').onclick = function () {
      const id = document.getElementById('hcGdriveClientId').value.trim();
      rawSet(K_GDRIVE_CLIENT, id);
      gdriveToken = '';
      setGdriveBusy(false, id ? 'Client ID tersimpan.' : 'Client ID dikosongkan.');
      addLog('Google OAuth Client ID diperbarui.', 'info');
    };
    document.getElementById('btnHcGdPush').onclick = pushToGoogleDrive;
    document.getElementById('btnHcGdPull').onclick = pullFromGoogleDrive;

    document.getElementById('btnHcClearLog').onclick = function () {
      logs = [];
      rawSet(K_LOGS, '[]');
      renderLogs();
    };
  }

  function openSyncModal() {
    injectSyncModal();
    renderAuthInfo();
    renderSyncMetrics();
    renderLogs();
    const bg = document.getElementById('hcSyncModalBg');
    if (bg) bg.classList.add('open');
  }

  function closeSyncModal() {
    const bg = document.getElementById('hcSyncModalBg');
    if (bg) bg.classList.remove('open');
  }

  function setStatus(state, text) {
    currentStatus = state;
    currentStatusText = text;
    const dot = document.getElementById('hcSyncHdrDot');
    if (dot) dot.className = 'hc-sync-dot ' + state;
    const ms = document.getElementById('hcMStat');
    if (ms) ms.textContent = text;
    const ds = document.getElementById('hcDataSyncSub');
    if (ds) ds.textContent = 'Status: ' + text + ' · 20 bucket real-time + backup Google Drive';
  }

  function setGdriveBusy(busy, msg) {
    const el = document.getElementById('hcGdriveStatus');
    if (el) el.textContent = msg;
    const p = document.getElementById('btnHcGdPush');
    const l = document.getElementById('btnHcGdPull');
    if (p) p.disabled = busy;
    if (l) l.disabled = busy;
  }

  function renderGdriveStatus() {
    const el = document.getElementById('hcGdriveStatus');
    if (el && gdriveToken) el.textContent = 'Terhubung ke Google Drive (token aktif).';
  }

  function renderAuthInfo() {
    const outBox = document.getElementById('hcAuthLoggedOut');
    const inBox = document.getElementById('hcAuthLoggedIn');
    if (!outBox || !inBox) return;
    if (currentUser) {
      outBox.style.display = 'none';
      inBox.style.display = 'block';
      document.getElementById('hcUserEmail').textContent = currentUser.email || 'Pengguna';
      document.getElementById('hcUserUid').textContent = currentUser.uid || '—';
    } else {
      outBox.style.display = 'block';
      inBox.style.display = 'none';
    }
  }

  function renderSyncMetrics() {
    const lc = document.getElementById('hcMLocalCnt');
    if (lc) lc.textContent = String(getLocalVocab().length);
  }

  function renderLogs() {
    const box = document.getElementById('hcSyncLogBox');
    if (!box) return;
    if (!logs.length) {
      box.innerHTML = '<div style="color:var(--muted);">Belum ada aktivitas sinkronisasi.</div>';
      return;
    }
    box.innerHTML = logs.map(function (l) {
      return '<div class="' + escHtml(l.level) + '">[' + escHtml(l.ts) + '] ' + escHtml(l.msg) + '</div>';
    }).join('');
  }

  // =========================================================================
  // BOOTSTRAP & FOREGROUND RESYNC (ANDROID FRIENDLY)
  // =========================================================================
  function boot() {
    // Bangun hash awal jika kosong agar perubahan pertama langsung terdeteksi
    if (!Object.keys(lastCardHashes).length) {
      rebuildHashes(getLocalVocab());
    }
    injectStyles();
    injectHeaderButton();
    injectReloadBanner();
    injectSyncModal();
    injectDataTabCard();
    renderLogs();

    const cfg = loadFbConfig();
    if (isFbConfigComplete(cfg)) {
      initFirebase();
    } else {
      setStatus('idle', 'Tempel firebaseConfig');
    }

    // Saat kembali ke aplikasi di Android / HP, cek pembaruan cloud langsung!
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && currentUser && opts.autoPull && !isSyncing) {
        pullFromCloud({ forceAll: false, silentIfSame: true });
      }
    });
    window.addEventListener('online', function () {
      if (currentUser && !isSyncing) syncNow(true);
    });

    // API publik opsional
    window.HanziCraftSync = {
      open: openSyncModal,
      syncNow: function () { return syncNow(false); },
      pushAll: function () { return pushToCloud(true); },
      pullAll: function () { return pullFromCloud({ forceAll: true, silentIfSame: false }); },
      diagnostics: runDiagnostics,
      getDeviceId: function () { return deviceId; }
    };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();

/* ==========================================================================
   CENTRAL DE CANAIS — ENCRYPTED CLOUD VAULT & IN-BROWSER QUERY ENGINE
   - Envelope Encryption: PBKDF2-HMAC-SHA256 (600,000 iter) + AES-256-GCM
   - 90-Day Persistent Device Session (IndexedDB CryptoKey + Storage Fallback)
   - 1:1 Mathematical Parity with db.py (All 4 Levels, Custom Dates, FX, Audit)
   ========================================================================== */

window.CentralVault = (() => {
  const AAD_BYTES = new TextEncoder().encode('central-canais-v1');
  const IDB_NAME = 'central_canais_auth_db';
  const IDB_STORE = 'keys';
  const LS_SESSION_KEY = 'central_vault_session_v1';
  const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 dias

  const DEFAULT_FX_TO_USD = {
    USD: 1.0,
    EUR: 1.06,
    GBP: 1.27,
    BRL: 0.168,
  };

  let _decryptedDb = null;
  let _vaultMeta = null;
  let _failedAttempts = 0;
  let _lockedUntil = 0;

  // --- BASE64 & GZIP HELPERS ---
  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function bytesToB64(bytes) {
    let bin = '';
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
    return btoa(bin);
  }

  async function gunzipText(gzBytes) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('Navegador sem suporte a DecompressionStream.');
    }
    const ds = new DecompressionStream('gzip');
    const blob = new Blob([gzBytes]);
    const stream = blob.stream().pipeThrough(ds);
    const resp = new Response(stream);
    return await resp.text();
  }

  // --- INDEXEDDB PERSISTENCE FOR NON-EXPORTABLE CRYPTOKEY ---
  function openIdb() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') return reject(new Error('No IDB'));
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbPutKey(record) {
    try {
      const db = await openIdb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(record, 'active_master');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      return true;
    } catch (_) {
      return false;
    }
  }

  async function idbGetKey() {
    try {
      const db = await openIdb();
      const rec = await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const r = tx.objectStore(IDB_STORE).get('active_master');
        r.onsuccess = () => resolve(r.result || null);
        r.onerror = () => reject(r.error);
      });
      db.close();
      return rec;
    } catch (_) {
      return null;
    }
  }

  async function clearSavedSession() {
    _decryptedDb = null;
    try {
      localStorage.removeItem(LS_SESSION_KEY);
    } catch (_) {}
    try {
      const db = await openIdb();
      await new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).delete('active_master');
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
      db.close();
    } catch (_) {}
  }

  // --- CRYPTOGRAPHIC ENVELOPE UNLOCK ---
  async function fetchVaultEnvelope(forceFresh = false) {
    const qs = forceFresh ? `?t=${Date.now()}` : `?v=${Math.floor(Date.now() / 60000)}`;
    const res = await fetch(`./vault.enc${qs}`, {
      cache: forceFresh ? 'no-store' : 'no-cache',
    });
    if (!res.ok) {
      throw new Error(`Cofre indisponível (HTTP ${res.status})`);
    }
    const env = await res.json();
    if (!env || !env.wrapped_key || !env.ciphertext || !env.kdf_salt) {
      throw new Error('Formato de cofre inválido.');
    }
    _vaultMeta = env;
    return env;
  }

  async function decryptEnvelopeWithMasterKey(env, masterCryptoKey) {
    const wrapIv = b64ToBytes(env.wrap_iv);
    const wrappedKeyBytes = b64ToBytes(env.wrapped_key);
    const rawDataKey = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: wrapIv, additionalData: AAD_BYTES, tagLength: 128 },
      masterCryptoKey,
      wrappedKeyBytes
    );
    const dataCryptoKey = await crypto.subtle.importKey(
      'raw',
      rawDataKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt']
    );
    const dataIv = b64ToBytes(env.data_iv);
    const ctBytes = b64ToBytes(env.ciphertext);
    const gzPlain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: dataIv, additionalData: AAD_BYTES, tagLength: 128 },
      dataCryptoKey,
      ctBytes
    );
    const jsonText = await gunzipText(new Uint8Array(gzPlain));
    const parsed = JSON.parse(jsonText);
    _decryptedDb = buildIndexedDbMemory(parsed);
    return true;
  }

  async function deriveMasterKeys(username, password, kdfSaltB64, iterations) {
    const identity = `${String(username || '').trim().toLowerCase()}:${String(password || '')}`;
    const baseKey = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(identity),
      'PBKDF2',
      false,
      ['deriveBits', 'deriveKey']
    );
    const saltBytes = b64ToBytes(kdfSaltB64);
    const bits = await crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: saltBytes,
        iterations: Number(iterations) || 600000,
        hash: 'SHA-256',
      },
      baseKey,
      256
    );
    const nonExportableKey = await crypto.subtle.importKey(
      'raw',
      bits,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt']
    );
    return { nonExportableKey, rawBitsB64: bytesToB64(new Uint8Array(bits)) };
  }

  async function tryAutoUnlock(forceFresh = false) {
    const env = await fetchVaultEnvelope(forceFresh);
    const now = Date.now();

    // 1. Tenta IndexedDB Non-Exportable CryptoKey
    const idbRec = await idbGetKey();
    if (idbRec && idbRec.key && idbRec.kdf_salt === env.kdf_salt && idbRec.expires_at > now) {
      try {
        await decryptEnvelopeWithMasterKey(env, idbRec.key);
        return { unlocked: true, user: idbRec.user || 'iago', updatedAt: env.updated_at };
      } catch (_) {}
    }

    // 2. Fallback iOS Standalone WebKit (chave derivada em localStorage, nunca a senha em texto)
    try {
      const rawLs = localStorage.getItem(LS_SESSION_KEY);
      if (rawLs) {
        const lsRec = JSON.parse(rawLs);
        if (lsRec && lsRec.mk && lsRec.kdf_salt === env.kdf_salt && lsRec.expires_at > now) {
          const mk = await crypto.subtle.importKey(
            'raw',
            b64ToBytes(lsRec.mk),
            { name: 'AES-GCM', length: 256 },
            false,
            ['decrypt']
          );
          await decryptEnvelopeWithMasterKey(env, mk);
          return { unlocked: true, user: lsRec.user || 'iago', updatedAt: env.updated_at };
        }
      }
    } catch (_) {}

    return { unlocked: false, updatedAt: env.updated_at };
  }

  async function loginWithPassword(username, password, remember = true) {
    const now = Date.now();
    if (now < _lockedUntil) {
      const waitSec = Math.ceil((_lockedUntil - now) / 1000);
      throw new Error(`Aguarde ${waitSec}s antes de tentar novamente.`);
    }
    const env = _vaultMeta || (await fetchVaultEnvelope(true));
    try {
      const { nonExportableKey, rawBitsB64 } = await deriveMasterKeys(
        username,
        password,
        env.kdf_salt,
        env.kdf_iter
      );
      await decryptEnvelopeWithMasterKey(env, nonExportableKey);
      _failedAttempts = 0;
      _lockedUntil = 0;

      if (remember) {
        const expiresAt = Date.now() + SESSION_TTL_MS;
        const cleanUser = String(username || '').trim().toLowerCase();
        await idbPutKey({
          key: nonExportableKey,
          kdf_salt: env.kdf_salt,
          user: cleanUser,
          expires_at: expiresAt,
        });
        try {
          localStorage.setItem(
            LS_SESSION_KEY,
            JSON.stringify({
              mk: rawBitsB64,
              kdf_salt: env.kdf_salt,
              user: cleanUser,
              expires_at: expiresAt,
            })
          );
        } catch (_) {}
      }
      return { unlocked: true, updatedAt: env.updated_at };
    } catch (err) {
      _failedAttempts += 1;
      if (_failedAttempts >= 4) {
        _lockedUntil = Date.now() + Math.min(60000, _failedAttempts * 4000);
      }
      throw new Error('Usuário ou senha incorretos.');
    }
  }

  async function refreshVaultData() {
    if (!_decryptedDb) return tryAutoUnlock(true);
    return tryAutoUnlock(true);
  }

  function isUnlocked() {
    return Boolean(_decryptedDb);
  }

  function getVaultMeta() {
    return _vaultMeta;
  }

  // =========================================================================
  // 1:1 RELATIONAL QUERY ENGINE (EXACT PORT OF db.py)
  // =========================================================================

  function buildIndexedDbMemory(raw) {
    const metaMap = {};
    for (const r of raw.meta || []) {
      try {
        metaMap[r.key] = JSON.parse(r.value);
      } catch (_) {
        metaMap[r.key] = r.value;
      }
    }

    const channels = [...(raw.channels || [])];
    channels.sort((a, b) => {
      const pa = Number(a.is_paused || 0) - Number(b.is_paused || 0);
      if (pa !== 0) return pa;
      const ma = Number(b.monetized || 0) - Number(a.monetized || 0);
      if (ma !== 0) return ma;
      const va = Number(b.total_views || 0) - Number(a.total_views || 0);
      if (va !== 0) return va;
      return String(a.name || '').localeCompare(String(b.name || ''));
    });

    const dailyBySlug = {};
    for (const r of raw.channel_daily || []) {
      if (!dailyBySlug[r.slug]) dailyBySlug[r.slug] = [];
      dailyBySlug[r.slug].push(r);
    }

    const videosBySlug = {};
    const videoByUid = {};
    for (const v of raw.videos || []) {
      if (!videosBySlug[v.slug]) videosBySlug[v.slug] = [];
      videosBySlug[v.slug].push(v);
      videoByUid[v.video_uid] = v;
    }

    const vpByPeriod = {};
    const vpByUid = {};
    for (const vp of raw.video_period_metrics || []) {
      if (!vpByPeriod[vp.period_key]) vpByPeriod[vp.period_key] = {};
      vpByPeriod[vp.period_key][vp.video_uid] = vp;
      if (!vpByUid[vp.video_uid]) vpByUid[vp.video_uid] = {};
      vpByUid[vp.video_uid][vp.period_key] = vp;
    }

    const comments = [...(raw.comments || [])];
    return {
      metaMap,
      channels,
      dailyBySlug,
      videosBySlug,
      videoByUid,
      vpByPeriod,
      vpByUid,
      comments,
      anchorToday: raw.anchor_today || '',
    };
  }

  function roundN(num, dec = 2) {
    const f = Math.pow(10, dec);
    return Math.round((Number(num) + Number.EPSILON) * f) / f;
  }

  function median(arr) {
    if (!arr || arr.length === 0) return 0;
    const s = [...arr].map(Number).sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 !== 0 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }

  function mean(arr) {
    if (!arr || arr.length === 0) return 0;
    let sum = 0;
    for (let i = 0; i < arr.length; i++) sum += Number(arr[i]);
    return sum / arr.length;
  }

  function localIsoToday(overrideStr) {
    if (overrideStr && /^\d{4}-\d{2}-\d{2}$/.test(overrideStr)) return overrideStr;
    const d = new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  function parseIsoDateUTC(s) {
    const [y, m, d] = s.slice(0, 10).split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d));
  }

  function fmtIsoDateUTC(dt) {
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const d = String(dt.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function fmtBrDateUTC(dt) {
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const d = String(dt.getUTCDate()).padStart(2, '0');
    return `${d}/${m}/${y}`;
  }

  function addDaysIso(isoStr, deltaDays) {
    const dt = parseIsoDateUTC(isoStr);
    dt.setUTCDate(dt.getUTCDate() + deltaDays);
    return fmtIsoDateUTC(dt);
  }

  function diffDaysInclusive(startIso, endIso) {
    const ms = parseIsoDateUTC(endIso).getTime() - parseIsoDateUTC(startIso).getTime();
    return Math.max(1, Math.round(ms / 86400000) + 1);
  }

  function getFxRates(dbMem) {
    const saved = dbMem.metaMap.fx_to_usd;
    const toUsd = { ...DEFAULT_FX_TO_USD };
    if (saved && typeof saved === 'object') {
      for (const [k, v] of Object.entries(saved)) {
        const fv = Number(v);
        if (fv > 0) toUsd[k.toUpperCase()] = fv;
      }
    }
    return toUsd;
  }

  function convertFromUsd(amountUsd, targetCurrency, fxToUsd) {
    if (amountUsd === null || amountUsd === undefined) return null;
    const cur = String(targetCurrency || 'USD').toUpperCase();
    if (cur === 'USD') return roundN(Number(amountUsd), 2);
    const rate = fxToUsd[cur] || 1.0;
    if (rate <= 0) return roundN(Number(amountUsd), 2);
    return roundN(Number(amountUsd) / rate, 2);
  }

  function resolveDateWindow(preset = '28d', startStr = '', endStr = '', todayIso = '') {
    const td = localIsoToday(todayIso);
    let p = String(preset || '28d').toLowerCase().trim();

    if (p === 'custom' && startStr && endStr) {
      if (/^\d{4}-\d{2}-\d{2}/.test(startStr) && /^\d{4}-\d{2}-\d{2}/.test(endStr)) {
        let sIso = startStr.slice(0, 10);
        let eIso = endStr.slice(0, 10);
        if (sIso > eIso) {
          const tmp = sIso;
          sIso = eIso;
          eIso = tmp;
        }
        const days = diffDaysInclusive(sIso, eIso);
        const prevE = addDaysIso(sIso, -1);
        const prevS = addDaysIso(prevE, -(days - 1));
        return {
          preset: 'custom',
          label: `${fmtBrDateUTC(parseIsoDateUTC(sIso))} – ${fmtBrDateUTC(parseIsoDateUTC(eIso))} (${days}d)`,
          days,
          start: sIso,
          end: eIso,
          prev_start: prevS,
          prev_end: prevE,
          has_prev: true,
        };
      }
      p = '28d';
    }

    if (p === 'lifetime') {
      return {
        preset: 'lifetime',
        label: 'Todo o período',
        days: 3650,
        start: '2020-01-01',
        end: td,
        prev_start: '',
        prev_end: '',
        has_prev: false,
      };
    }

    const daysMap = {
      '7d': [7, 'últimos 7 dias'],
      '28d': [28, 'últimos 28 dias'],
      '90d': [90, 'últimos 90 dias'],
      '365d': [365, 'últimos 12 meses'],
      '12m': [365, 'últimos 12 meses'],
    };
    const [days, lbl] = daysMap[p] || [28, 'últimos 28 dias'];
    const eIso = td;
    const sIso = addDaysIso(eIso, -(days - 1));
    const prevE = addDaysIso(sIso, -1);
    const prevS = addDaysIso(prevE, -(days - 1));
    return {
      preset: p === '12m' ? '365d' : (daysMap[p] ? p : '28d'),
      label: lbl,
      days,
      start: sIso,
      end: eIso,
      prev_start: prevS,
      prev_end: prevE,
      has_prev: true,
    };
  }

  function computeDeltaPct(curr, prev) {
    if (curr === null || curr === undefined || prev === null || prev === undefined) {
      return { has_comparison: false, pct: null, direction: 'neutral' };
    }
    if (Number(prev) <= 0.0001) {
      return { has_comparison: false, pct: null, direction: 'neutral' };
    }
    const pct = ((Number(curr) - Number(prev)) / Math.abs(Number(prev))) * 100.0;
    const direction = pct > 0.05 ? 'up' : (pct < -0.05 ? 'down' : 'flat');
    return {
      has_comparison: true,
      pct: roundN(pct, 1),
      direction,
    };
  }

  function aggregateDailyWindow(dbMem, slugs, startDay, endDay) {
    if (!slugs || slugs.length === 0 || !startDay || !endDay) {
      return {
        views: 0,
        monetized_day_views: 0,
        watch_hours: 0.0,
        net_subscribers: 0,
        impressions: 0,
        ctr_pct: null,
        revenue_usd: 0.0,
        rpm_usd: null,
        blended_rpm_usd: null,
        days_with_data: 0,
      };
    }

    let totViews = 0;
    let monetizedDayViews = 0;
    let totHours = 0.0;
    let totSubs = 0;
    let totImpr = 0;
    let weightedClicks = 0.0;
    let imprWithCtr = 0;
    let totRevUsd = 0.0;
    let rowCount = 0;

    for (const sl of slugs) {
      const list = dbMem.dailyBySlug[sl] || [];
      for (const r of list) {
        if (r.day < startDay || r.day > endDay) continue;
        rowCount += 1;
        const v = Number(r.views || 0);
        const h = Number(r.watch_hours || 0.0);
        const s = Number(r.net_subscribers || 0);
        const imp = Number(r.impressions || 0);
        const ctr = r.ctr_pct;
        const rev = Number(r.revenue_usd || 0.0);

        totViews += v;
        if (rev > 0.0001) monetizedDayViews += v;
        totHours += h;
        totSubs += s;
        totImpr += imp;
        totRevUsd += rev;
        if (imp > 0 && ctr !== null && ctr !== undefined) {
          weightedClicks += imp * (Number(ctr) / 100.0);
          imprWithCtr += imp;
        }
      }
    }

    const avgCtr = imprWithCtr > 0 ? roundN((weightedClicks / imprWithCtr) * 100.0, 2) : null;
    const monetizedRpmUsd =
      monetizedDayViews > 0 && totRevUsd > 0 ? roundN((totRevUsd / monetizedDayViews) * 1000.0, 2) : null;
    const blendedRpmUsd =
      totViews > 0 && totRevUsd > 0 ? roundN((totRevUsd / totViews) * 1000.0, 2) : (totViews > 0 ? 0.0 : null);

    return {
      views: totViews,
      monetized_day_views: monetizedDayViews,
      watch_hours: roundN(totHours, 1),
      net_subscribers: totSubs,
      impressions: totImpr,
      ctr_pct: avgCtr,
      revenue_usd: roundN(totRevUsd, 2),
      rpm_usd: monetizedRpmUsd !== null ? monetizedRpmUsd : blendedRpmUsd,
      blended_rpm_usd: blendedRpmUsd,
      days_with_data: rowCount,
    };
  }

  function queryDashboardPayload({
    channel = 'all',
    group = 'active',
    preset = '28d',
    start = '',
    end = '',
    currency = 'USD',
    todayOverride = '',
  } = {}, customDb = null) {
    const dbMem = customDb || _decryptedDb;
    if (!dbMem) throw new Error('Cofre bloqueado.');

    const fx = getFxRates(dbMem);
    let cur = String(currency || 'USD').toUpperCase();
    if (!['USD', 'BRL', 'EUR'].includes(cur)) cur = 'USD';

    const windowObj = resolveDateWindow(preset, start, end, todayOverride);
    const allChannels = dbMem.channels;

    const scopedChannels = [];
    for (const ch of allChannels) {
      if (channel && channel !== 'all') {
        if (ch.slug === channel) scopedChannels.push(ch);
        continue;
      }
      if (group === 'monetized') {
        if (!ch.is_paused && ch.monetized) scopedChannels.push(ch);
      } else if (group === 'all_with_paused') {
        scopedChannels.push(ch);
      } else if (String(group).startsWith('lang:')) {
        const lc = String(group).split(':')[1].toLowerCase();
        if (!ch.is_paused && String(ch.language || '').toLowerCase().startsWith(lc)) {
          scopedChannels.push(ch);
        }
      } else {
        if (!ch.is_paused) scopedChannels.push(ch);
      }
    }

    const scopedSlugs = scopedChannels.map((c) => c.slug);
    const currAgg = aggregateDailyWindow(dbMem, scopedSlugs, windowObj.start, windowObj.end);
    const prevAgg = windowObj.has_prev
      ? aggregateDailyWindow(dbMem, scopedSlugs, windowObj.prev_start, windowObj.prev_end)
      : null;

    if (currAgg.impressions === 0 && scopedChannels.length > 0) {
      const ltImpr = scopedChannels.reduce((acc, c) => acc + Number(c.lifetime_impressions || 0), 0);
      if (ltImpr > 0 && ['lifetime', '365d', '90d', '28d'].includes(windowObj.preset)) {
        currAgg.impressions = ltImpr;
        const wClicks = scopedChannels.reduce((acc, c) => {
          if (c.lifetime_impressions && c.lifetime_ctr_pct !== null && c.lifetime_ctr_pct !== undefined) {
            return acc + Number(c.lifetime_impressions) * (Number(c.lifetime_ctr_pct) / 100.0);
          }
          return acc;
        }, 0);
        currAgg.ctr_pct = ltImpr > 0 ? roundN((wClicks / ltImpr) * 100.0, 2) : null;
      }
    }

    const revConv = convertFromUsd(currAgg.revenue_usd, cur, fx) || 0.0;
    const rpmConv = currAgg.rpm_usd !== null ? convertFromUsd(currAgg.rpm_usd, cur, fx) : 0.0;

    const totalSubsNow = scopedChannels.reduce((a, c) => a + Number(c.subscribers || 0), 0);
    const totalPublished = scopedChannels.reduce((a, c) => a + Number(c.published_count || c.video_count || 0), 0);
    const totalScheduled = scopedChannels.reduce((a, c) => a + Number(c.scheduled_count || 0), 0);
    const totalInCreation = scopedChannels.reduce(
      (a, c) =>
        a +
        Number(c.in_creation_count || 0) +
        Number(c.awaiting_audit_count || 0) +
        Number(c.ready_to_post_count || 0),
      0
    );

    const kpis = {
      revenue: {
        value: revConv,
        currency: cur,
        delta: computeDeltaPct(
          currAgg.revenue_usd > 0 ? currAgg.revenue_usd : null,
          prevAgg && prevAgg.revenue_usd > 0 ? prevAgg.revenue_usd : null
        ),
        monetized_channels: scopedChannels.filter((c) => Boolean(c.monetized)).length,
        total_channels: scopedChannels.length,
      },
      rpm: {
        value: rpmConv,
        blended_value:
          currAgg.blended_rpm_usd !== null ? convertFromUsd(currAgg.blended_rpm_usd, cur, fx) : 0.0,
        monetized_views: currAgg.monetized_day_views || 0,
        currency: cur,
        delta: computeDeltaPct(
          currAgg.rpm_usd && currAgg.rpm_usd > 0 ? currAgg.rpm_usd : null,
          prevAgg && prevAgg.rpm_usd && prevAgg.rpm_usd > 0 ? prevAgg.rpm_usd : null
        ),
      },
      views: {
        value: currAgg.views,
        delta: computeDeltaPct(currAgg.views, prevAgg ? prevAgg.views : null),
      },
      ctr: {
        value: currAgg.ctr_pct,
        impressions: currAgg.impressions,
        delta: computeDeltaPct(currAgg.ctr_pct, prevAgg ? prevAgg.ctr_pct : null),
      },
      watch_hours: {
        value: currAgg.watch_hours,
        delta: computeDeltaPct(currAgg.watch_hours, prevAgg ? prevAgg.watch_hours : null),
      },
      subscribers: {
        net_value: currAgg.net_subscribers,
        total_subscribers: totalSubsNow,
        published_count: totalPublished,
        scheduled_count: totalScheduled,
        in_creation_count: totalInCreation,
        delta: computeDeltaPct(
          currAgg.net_subscribers > 0 ? currAgg.net_subscribers : null,
          prevAgg && prevAgg.net_subscribers > 0 ? prevAgg.net_subscribers : null
        ),
      },
    };

    // Daily Series
    const dailySeries = [];
    if (scopedSlugs.length > 0) {
      const byDay = {};
      for (const sl of scopedSlugs) {
        for (const r of dbMem.dailyBySlug[sl] || []) {
          if (r.day < windowObj.start || r.day > windowObj.end) continue;
          if (!byDay[r.day]) {
            byDay[r.day] = {
              day: r.day,
              views: 0,
              watch_hours: 0,
              net_subscribers: 0,
              impressions: 0,
              w_ctr_num: 0,
              w_ctr_den: 0,
              revenue_usd: 0,
            };
          }
          const b = byDay[r.day];
          const imp = Number(r.impressions || 0);
          b.views += Number(r.views || 0);
          b.watch_hours += Number(r.watch_hours || 0);
          b.net_subscribers += Number(r.net_subscribers || 0);
          b.impressions += imp;
          if (imp > 0 && r.ctr_pct !== null && r.ctr_pct !== undefined) {
            b.w_ctr_num += imp * Number(r.ctr_pct);
            b.w_ctr_den += imp;
          }
          b.revenue_usd += Number(r.revenue_usd || 0);
        }
      }
      const sortedDays = Object.keys(byDay).sort();
      let sIso = windowObj.start;
      const eIso = windowObj.end;
      if (windowObj.preset === 'lifetime' && sortedDays.length > 0) {
        sIso = sortedDays[0];
      }
      const span = diffDaysInclusive(sIso, eIso) - 1;
      if (span <= 400) {
        let curDay = sIso;
        while (curDay <= eIso) {
          const r = byDay[curDay];
          if (r) {
            const dCtr = r.w_ctr_den > 0 ? roundN(r.w_ctr_num / r.w_ctr_den, 2) : null;
            dailySeries.push({
              day: curDay,
              views: r.views,
              watch_hours: roundN(r.watch_hours, 2),
              net_subscribers: r.net_subscribers,
              impressions: r.impressions,
              ctr_pct: dCtr,
              revenue: convertFromUsd(r.revenue_usd, cur, fx) || 0.0,
            });
          } else {
            dailySeries.push({
              day: curDay,
              views: 0,
              watch_hours: 0.0,
              net_subscribers: 0,
              impressions: 0,
              ctr_pct: null,
              revenue: 0.0,
            });
          }
          curDay = addDaysIso(curDay, 1);
        }
      } else {
        for (const ds of sortedDays) {
          const r = byDay[ds];
          const dCtr = r.w_ctr_den > 0 ? roundN(r.w_ctr_num / r.w_ctr_den, 2) : null;
          dailySeries.push({
            day: ds,
            views: r.views,
            watch_hours: roundN(r.watch_hours, 2),
            net_subscribers: r.net_subscribers,
            impressions: r.impressions,
            ctr_pct: dCtr,
            revenue: convertFromUsd(r.revenue_usd, cur, fx) || 0.0,
          });
        }
      }
    }

    // Schedule bounds & last published per channel
    const schedBounds = {};
    const lastPubMap = {};
    for (const [sl, vlist] of Object.entries(dbMem.videosBySlug)) {
      let maxS = '';
      let maxP = '';
      for (const v of vlist) {
        if (v.status === 'AGENDADO' && v.scheduled_for) {
          if (!maxS || v.scheduled_for > maxS) maxS = v.scheduled_for;
        }
        if (v.status === 'PUBLICADO' && v.published_at) {
          if (!maxP || v.published_at > maxP) maxP = v.published_at;
        }
      }
      if (maxS) schedBounds[sl] = maxS;
      if (maxP) lastPubMap[sl] = maxP;
    }

    const channelsTable = [];
    for (const ch of scopedChannels) {
      const cAgg = aggregateDailyWindow(dbMem, [ch.slug], windowObj.start, windowObj.end);
      const cPrev = windowObj.has_prev
        ? aggregateDailyWindow(dbMem, [ch.slug], windowObj.prev_start, windowObj.prev_end)
        : null;
      const cCtr = cAgg.ctr_pct !== null ? cAgg.ctr_pct : (ch.lifetime_ctr_pct ?? null);
      const cImpr = cAgg.impressions > 0 ? cAgg.impressions : Number(ch.lifetime_impressions || 0);
      const cRev = convertFromUsd(cAgg.revenue_usd, cur, fx) || 0.0;
      const cRpm = cAgg.rpm_usd !== null ? convertFromUsd(cAgg.rpm_usd, cur, fx) : 0.0;

      const yppSubsPct = Math.min(100.0, roundN((Number(ch.subscribers || 0) / 1000.0) * 100.0, 1));
      const yppHours = Number(ch.ypp_watch_hours_365d || ch.lifetime_watch_hours || 0.0);
      const yppHoursPct = Math.min(100.0, roundN((yppHours / 4000.0) * 100.0, 1));

      const maxSchedIso = schedBounds[ch.slug] || '';
      let lastSchedDateBr = '';
      let lastSchedTimeBr = '';
      if (maxSchedIso && maxSchedIso.length >= 10) {
        const [yyyy, mm, dd] = maxSchedIso.slice(0, 10).split('-');
        lastSchedDateBr = `${dd}/${mm}/${yyyy}`;
        if (maxSchedIso.length >= 16) lastSchedTimeBr = maxSchedIso.slice(11, 16);
      }

      const maxPubIso = lastPubMap[ch.slug] || '';
      let lastPubBr = '';
      if (maxPubIso && maxPubIso.length >= 10) {
        const [, pm, pd] = maxPubIso.slice(0, 10).split('-');
        lastPubBr = `${pd}/${pm}`;
      }

      channelsTable.push({
        ...ch,
        period_views: cAgg.views,
        period_views_delta: computeDeltaPct(cAgg.views, cPrev ? cPrev.views : null),
        period_watch_hours: cAgg.watch_hours,
        period_net_subs: cAgg.net_subscribers,
        period_impressions: cImpr,
        period_ctr_pct: cCtr,
        period_revenue: cRev,
        period_rpm: cRpm,
        ypp_subs_pct: yppSubsPct,
        ypp_hours_365d: roundN(yppHours, 1),
        ypp_hours_pct: yppHoursPct,
        last_scheduled_iso: maxSchedIso,
        last_scheduled_date_br: lastSchedDateBr,
        last_scheduled_time_br: lastSchedTimeBr,
        last_published_br: lastPubBr,
      });
    }

    channelsTable.sort((a, b) => {
      if (b.period_revenue !== a.period_revenue) return b.period_revenue - a.period_revenue;
      if (b.period_views !== a.period_views) return b.period_views - a.period_views;
      return Number(b.total_views || 0) - Number(a.total_views || 0);
    });

    // Videos list
    const chMap = {};
    for (const c of allChannels) chMap[c.slug] = c;
    const pKey = ['7d', '28d', '90d', '365d', 'lifetime'].includes(windowObj.preset) ? windowObj.preset : '28d';
    const vpMap = dbMem.vpByPeriod[pKey] || {};

    const rawScopedVideos = [];
    for (const sl of scopedSlugs) {
      for (const v of dbMem.videosBySlug[sl] || []) rawScopedVideos.push(v);
    }
    rawScopedVideos.sort((a, b) => {
      const sc = String(a.status || '').localeCompare(String(b.status || ''));
      if (sc !== 0) return sc;
      return Number(b.views || 0) - Number(a.views || 0);
    });

    const videosList = [];
    for (const vr of rawScopedVideos) {
      const vd = { ...vr };
      const chInfo = chMap[vd.slug] || {};
      vd.channel_name = chInfo.name || vd.slug;
      vd.channel_flag = chInfo.flag || '🇺🇸';
      vd.channel_monetized = Boolean(chInfo.monetized);
      try {
        vd.local_thumbs = JSON.parse(vd.local_thumbs_json || '[]');
      } catch (_) {
        vd.local_thumbs = [];
      }

      const vp = vpMap[vd.video_uid];
      let revU = 0;
      if (vp && windowObj.preset !== 'lifetime') {
        vd.period_views = vp.views;
        vd.period_watch_hours = vp.watch_hours;
        vd.period_impressions = vp.impressions !== null && vp.impressions !== undefined ? vp.impressions : vd.impressions;
        vd.period_ctr_pct = vp.ctr_pct !== null && vp.ctr_pct !== undefined ? vp.ctr_pct : vd.ctr_pct;
        vd.period_retention_pct =
          vp.retention_pct !== null && vp.retention_pct !== undefined ? vp.retention_pct : vd.retention_pct;
        revU = Number(vp.revenue_usd || vd.revenue_usd || 0);
      } else {
        const pub = vd.published_at || '';
        if (vd.status === 'PUBLICADO' && pub) {
          if (pub >= windowObj.start && pub <= windowObj.end) {
            vd.period_views = vd.views;
          } else if (pub > windowObj.end) {
            vd.period_views = 0;
          } else {
            vd.period_views = Math.min(
              Number(vd.views || 0),
              Math.round(Number(vd.views_per_day || 0) * windowObj.days)
            );
          }
        } else {
          vd.period_views = 0;
        }
        vd.period_watch_hours = vd.watch_hours;
        vd.period_impressions = vd.impressions;
        vd.period_ctr_pct = vd.ctr_pct;
        vd.period_retention_pct = vd.retention_pct;
        revU = Number(vd.revenue_usd || 0);
      }
      vd.revenue_display = convertFromUsd(revU, cur, fx) || 0.0;
      vd.rpm_display =
        vd.rpm_usd !== null && vd.rpm_usd !== undefined ? convertFromUsd(vd.rpm_usd, cur, fx) : null;
      videosList.push(vd);
    }

    const pubLongVideos = videosList.filter((v) => v.status === 'PUBLICADO' && !v.is_short);
    const maturedVideos = pubLongVideos.filter((v) => !v.is_maturing_48h);
    const ctrs = pubLongVideos.filter((v) => v.ctr_pct !== null && v.ctr_pct !== undefined).map((v) => Number(v.ctr_pct));
    const rets = pubLongVideos
      .filter((v) => v.retention_pct !== null && v.retention_pct !== undefined)
      .map((v) => Number(v.retention_pct));
    const likesRates = pubLongVideos.filter((v) => Number(v.views || 0) >= 100).map((v) => Number(v.like_rate_pct));
    const qScores = videosList
      .filter((v) => v.quality_score !== null && v.quality_score !== undefined)
      .map((v) => Number(v.quality_score));

    const champsCnt = maturedVideos.filter((v) => v.action_code === 'CAMPEAO' || v.tier === 'CAMPEAO').length;
    const gemsSwapThumb = maturedVideos.filter((v) => v.action_code === 'TROCAR_THUMB');
    const scriptDrop = maturedVideos.filter((v) => v.action_code === 'QUEDA_ROTEIRO');
    const flopsCnt = maturedVideos.filter((v) => v.tier === 'FLOP').length;
    const maturingCnt = pubLongVideos.filter((v) => Boolean(v.is_maturing_48h)).length;
    const lowLikeVideos = pubLongVideos.filter(
      (v) => Number(v.views || 0) >= 300 && Number(v.like_rate_pct || 0) < 2.2
    );

    const lowShelfChannels = channelsTable
      .filter(
        (c) =>
          !c.is_paused &&
          !String(c.phase || '').toUpperCase().includes('STANDBY') &&
          !String(c.phase || '').toUpperCase().includes('REFORMULA') &&
          Number(c.shelf_days || 0) < 3
      )
      .map((c) => ({
        slug: c.slug,
        name: c.name,
        flag: c.flag,
        shelf_days: c.shelf_days,
        scheduled_count: c.scheduled_count,
        last_scheduled_date: c.last_scheduled_date,
      }));

    const scopedSet = new Set(scopedSlugs);
    const defectComments = dbMem.comments
      .filter((cm) => scopedSet.has(cm.slug) && cm.category === 'DEFEITO')
      .sort((a, b) => {
        const pc = String(b.published_at || '').localeCompare(String(a.published_at || ''));
        if (pc !== 0) return pc;
        return Number(b.likes || 0) - Number(a.likes || 0);
      })
      .slice(0, 25);

    const videosSummary = {
      total_published: pubLongVideos.length,
      total_scheduled: videosList.filter((v) => v.status === 'AGENDADO').length,
      total_pipeline: videosList.filter((v) =>
        ['PRONTO_PARA_POSTAR', 'AGUARDANDO_AUDITORIA', 'EM_PRODUCAO'].includes(v.status)
      ).length,
      median_views: pubLongVideos.length ? Math.trunc(median(pubLongVideos.map((v) => v.views))) : 0,
      avg_views: pubLongVideos.length ? Math.round(mean(pubLongVideos.map((v) => v.views))) : 0,
      median_ctr_pct: ctrs.length ? roundN(median(ctrs), 2) : null,
      avg_retention_pct: rets.length ? roundN(mean(rets), 1) : null,
      avg_like_rate_pct: likesRates.length ? roundN(mean(likesRates), 2) : null,
      hit_rate_pct: maturedVideos.length ? roundN((champsCnt / maturedVideos.length) * 100.0, 1) : null,
      flop_rate_pct: maturedVideos.length ? roundN((flopsCnt / maturedVideos.length) * 100.0, 1) : null,
      avg_quality_score: qScores.length ? Math.round(mean(qScores)) : 100,
      counts_by_action: {
        CAMPEAO: champsCnt,
        TROCAR_THUMB: gemsSwapThumb.length,
        QUEDA_ROTEIRO: scriptDrop.length,
        FLOP: flopsCnt,
        MATURANDO: maturingCnt,
      },
    };

    const qualityControl = {
      gems_to_swap_thumb: [...gemsSwapThumb]
        .sort((a, b) => Number(b.retention_pct || 0) - Number(a.retention_pct || 0))
        .slice(0, 8)
        .map((v) => ({
          video_uid: v.video_uid,
          video_id: v.video_id,
          channel_name: v.channel_name,
          channel_flag: v.channel_flag,
          title: v.title,
          views: v.views,
          ctr_pct: v.ctr_pct,
          retention_pct: v.retention_pct,
          avd_str: v.avd_str,
          thumb_url: v.thumb_url,
          local_thumbs_count: (v.local_thumbs || []).length,
        })),
      script_drop_alerts: [...scriptDrop]
        .sort((a, b) => Number(b.ctr_pct || 0) - Number(a.ctr_pct || 0))
        .slice(0, 8)
        .map((v) => ({
          video_uid: v.video_uid,
          video_id: v.video_id,
          channel_name: v.channel_name,
          channel_flag: v.channel_flag,
          title: v.title,
          views: v.views,
          ctr_pct: v.ctr_pct,
          retention_pct: v.retention_pct,
          avd_str: v.avd_str,
        })),
      low_shelf_channels: lowShelfChannels,
      low_like_videos: lowLikeVideos.slice(0, 6).map((v) => ({
        video_uid: v.video_uid,
        channel_name: v.channel_name,
        title: v.title,
        views: v.views,
        like_rate_pct: v.like_rate_pct,
      })),
      defect_comments: defectComments,
    };

    // 1:1 Accounting Integrity Audit
    const activeAll = allChannels.filter((c) => !c.is_paused);
    const auditRows = [];
    let verifiedCnt = 0;

    for (const ch of activeAll) {
      const sl = ch.slug;
      const dRows = dbMem.dailyBySlug[sl] || [];
      let stuDays = 0;
      let sViews = 0;
      let sWh = 0;
      let sRev = 0;
      for (const r of dRows) {
        if (r.source === 'STUDIO_DAILY') stuDays += 1;
        sViews += Number(r.views || 0);
        sWh += Number(r.watch_hours || 0);
        sRev += Number(r.revenue_usd || 0);
      }
      sWh = roundN(sWh, 1);
      sRev = roundN(sRev, 2);

      let vRev = 0;
      for (const v of dbMem.videosBySlug[sl] || []) {
        if (v.status === 'PUBLICADO') vRev += Number(v.revenue_usd || 0);
      }
      vRev = roundN(vRev, 2);

      const hasStudio = Boolean(ch.last_studio_sync) && !Boolean(ch.studio_status_note) && stuDays > 0;
      const ltRev = roundN(Number(ch.lifetime_revenue_usd || 0), 2);
      const revDiff = roundN(Math.abs(ltRev - sRev), 2);
      const offViews = Number(ch.total_views || 0);
      const viewsDiff = Math.abs(offViews - sViews);
      const isExact = hasStudio && revDiff <= 0.05 && viewsDiff <= Math.max(5, Math.trunc(offViews * 0.005));
      if (isExact) verifiedCnt += 1;

      auditRows.push({
        slug: sl,
        name: ch.name,
        monetized: Boolean(ch.monetized),
        is_exact: isExact,
        source: stuDays > 0 ? 'STUDIO_DAILY' : 'API_FALLBACK',
        last_studio_sync: ch.last_studio_sync || '',
        error_note: ch.studio_status_note || '',
        official_views: offViews,
        daily_sum_views: sViews,
        official_wh: roundN(Number(ch.lifetime_watch_hours || 0), 1),
        daily_sum_wh: sWh,
        official_rev_usd: ltRev,
        daily_sum_rev_usd: sRev,
        videos_sum_rev_usd: vRev,
        rev_diff_usd: revDiff,
      });
    }

    return {
      generated_at: _vaultMeta?.updated_at || new Date().toISOString().slice(0, 19).replace('T', ' '),
      last_sync: dbMem.metaMap.last_sync_info || {},
      integrity_audit: {
        total_active: activeAll.length,
        verified_count: verifiedCnt,
        all_verified: verifiedCnt === activeAll.length && activeAll.length > 0,
        channels: auditRows,
      },
      currency: cur,
      fx_to_usd: fx,
      window: windowObj,
      scope: {
        channel_filter: channel,
        group_filter: group,
        selected_channels_count: scopedChannels.length,
        single_channel: channel !== 'all' && channelsTable.length === 1 ? channelsTable[0] : null,
      },
      catalog: allChannels.map((c) => ({
        slug: c.slug,
        name: c.name,
        flag: c.flag,
        language: c.language,
        monetized: Boolean(c.monetized),
        is_paused: Boolean(c.is_paused),
        phase: c.phase,
      })),
      kpis,
      daily_series: dailySeries,
      channels_table: channelsTable,
      videos_summary: videosSummary,
      videos: videosList,
      quality_control: qualityControl,
    };
  }

  function queryVideoDetail(videoUid, currency = 'USD', customDb = null) {
    const dbMem = customDb || _decryptedDb;
    if (!dbMem) return null;
    const row = dbMem.videoByUid[videoUid];
    if (!row) return null;

    const fx = getFxRates(dbMem);
    const cur = String(currency || 'USD').toUpperCase();
    const vd = { ...row };
    const ch = dbMem.channels.find((c) => c.slug === vd.slug) || {};
    vd.channel = { ...ch };
    try {
      vd.local_thumbs = JSON.parse(vd.local_thumbs_json || '[]');
    } catch (_) {
      vd.local_thumbs = [];
    }
    vd.revenue_display = convertFromUsd(vd.revenue_usd || 0.0, cur, fx) || 0.0;
    vd.rpm_display =
      vd.rpm_usd !== null && vd.rpm_usd !== undefined ? convertFromUsd(vd.rpm_usd, cur, fx) : null;
    vd.currency = cur;

    const periods = {};
    for (const [pk, pr] of Object.entries(dbMem.vpByUid[videoUid] || {})) {
      periods[pk] = {
        ...pr,
        revenue_display: convertFromUsd(pr.revenue_usd || 0.0, cur, fx) || 0.0,
        rpm_display: pr.rpm_usd !== null && pr.rpm_usd !== undefined ? convertFromUsd(pr.rpm_usd, cur, fx) : null,
      };
    }
    vd.periods = periods;

    if (vd.video_id) {
      vd.comments = dbMem.comments
        .filter((cm) => cm.video_id === vd.video_id)
        .sort((a, b) => {
          const da = (b.category === 'DEFEITO' ? 1 : 0) - (a.category === 'DEFEITO' ? 1 : 0);
          if (da !== 0) return da;
          const la = Number(b.likes || 0) - Number(a.likes || 0);
          if (la !== 0) return la;
          return String(b.published_at || '').localeCompare(String(a.published_at || ''));
        })
        .slice(0, 40);
    } else {
      vd.comments = [];
    }
    return vd;
  }

  return {
    tryAutoUnlock,
    loginWithPassword,
    refreshVaultData,
    clearSavedSession,
    isUnlocked,
    getVaultMeta,
    buildIndexedDbMemory,
    queryDashboardPayload,
    queryVideoDetail,
  };
})();

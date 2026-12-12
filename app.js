/* ==========================================================================
   CENTRAL DE CANAIS — FRONTEND CONTROLLER (app.js)
   4-Level Navigation · Instant Period & Currency Filtering · Chart.js · X-Ray
   ========================================================================== */

(() => {
  const IS_CLOUD_VAULT =
    window.location.protocol === 'https:' ||
    window.location.hostname.endsWith('.github.io') ||
    window.location.hostname.endsWith('.vercel.app') ||
    new URLSearchParams(window.location.search).get('vault') === '1';

  let deferredInstallPrompt = null;

  const state = {
    scopeValue: 'group:active', // 'group:<name>' or 'ch:<slug>'
    preset: '28d',
    customStart: '',
    customEnd: '',
    currency: 'USD',
    chartMetric: 'views',
    channelSchedFilter: 'ALL',
    channelSortCol: 'default',
    channelSortDir: 'desc',
    videoFilter: 'ALL',
    videoSearch: '',
    videoSort: 'views_desc',
    payload: null,
    chartInstance: null,
    syncPollTimer: null,
  };

  const CURRENCY_SYM = { USD: 'US$', BRL: 'R$', EUR: '€' };

  // --- FORMATTERS (PT-BR Executive Notation) ---
  function fmtCompact(n, decimals = 1) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
    const val = Number(n);
    const abs = Math.abs(val);
    if (abs >= 1_000_000) {
      return (val / 1_000_000).toLocaleString('pt-BR', {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      }) + ' mi';
    }
    if (abs >= 10_000) {
      return (val / 1_000).toLocaleString('pt-BR', {
        minimumFractionDigits: abs >= 100_000 ? 1 : 1,
        maximumFractionDigits: 1,
      }) + ' mil';
    }
    return Math.round(val).toLocaleString('pt-BR');
  }

  function fmtInt(n) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
    return Math.round(Number(n)).toLocaleString('pt-BR');
  }

  function fmtSignedInt(n) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
    const v = Math.round(Number(n));
    return (v > 0 ? '+' : '') + v.toLocaleString('pt-BR');
  }

  function fmtCurrency(n, cur = state.currency, forceDecimals = false) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
    const val = Number(n);
    const sym = CURRENCY_SYM[cur] || 'US$';
    const dec = (forceDecimals || Math.abs(val) < 1000) ? 2 : 0;
    return `${sym} ${val.toLocaleString('pt-BR', {
      minimumFractionDigits: dec,
      maximumFractionDigits: dec,
    })}`;
  }

  function fmtPct(n, dec = 1) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
    return Number(n).toLocaleString('pt-BR', {
      minimumFractionDigits: dec,
      maximumFractionDigits: dec,
    }) + '%';
  }

  function esc(str) {
    const d = document.createElement('div');
    d.textContent = str ?? '';
    return d.innerHTML;
  }

  function renderDeltaEl(el, deltaObj) {
    if (!el) return;
    if (!deltaObj || !deltaObj.has_comparison || deltaObj.pct === null || deltaObj.pct === undefined) {
      el.className = 'delta neutral tnum';
      el.textContent = 'sem comparação';
      return;
    }
    const pct = Number(deltaObj.pct);
    const absStr = Math.abs(pct).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    if (deltaObj.direction === 'up') {
      el.className = 'delta up tnum';
      el.innerHTML = `<span aria-hidden="true">&#9650;</span> ${absStr}% vs anterior`;
    } else if (deltaObj.direction === 'down') {
      el.className = 'delta down tnum';
      el.innerHTML = `<span aria-hidden="true">&#9660;</span> ${absStr}% vs anterior`;
    } else {
      el.className = 'delta neutral tnum';
      el.textContent = `0,0% vs anterior`;
    }
  }

  function langCodeBadge(lang) {
    const l = (lang || 'en').toUpperCase();
    if (l.startsWith('PT')) return 'BR';
    if (l.startsWith('EN-GB') || l.startsWith('EN-UK')) return 'UK';
    if (l.startsWith('EN')) return 'US';
    return l.slice(0, 2);
  }

  function actionBadgeHtml(v) {
    const code = v.action_code || v.status || 'ESTAVEL';
    if (v.status === 'AGENDADO') {
      return `<span class="badge badge-sky">Programado ${esc(v.scheduled_for || '')}</span>`;
    }
    if (v.status === 'PRONTO_PARA_POSTAR') {
      return `<span class="badge badge-emerald">Pronto p/ Postar</span>`;
    }
    if (v.status === 'AGUARDANDO_AUDITORIA') {
      return `<span class="badge badge-amber">Aguardando Auditoria</span>`;
    }
    if (v.status === 'EM_PRODUCAO') {
      return `<span class="badge badge-neutral">Em Produção</span>`;
    }
    switch (code) {
      case 'CAMPEAO':
        return `<span class="badge badge-emerald">Pacote Campeão</span>`;
      case 'TROCAR_THUMB':
        return `<span class="badge badge-gem">Trocar Capa (Ret. Alta)</span>`;
      case 'QUEDA_ROTEIRO':
        return `<span class="badge badge-amber">Queda no Roteiro</span>`;
      case 'FRACO':
        return `<span class="badge badge-red">Capa + Retenção Baixas</span>`;
      case 'MATURANDO':
        return `<span class="badge badge-sky">Maturando (&lt;48h)</span>`;
      default:
        return v.tier === 'FLOP'
          ? `<span class="badge badge-red">Abaixo da Mediana</span>`
          : `<span class="badge badge-neutral">Performance Estável</span>`;
    }
  }

  // --- FETCH DASHBOARD DATA (Cloud Encrypted Vault OR Local SQLite API) ---
  async function loadDashboard() {
    let channelFilter = 'all';
    let groupFilter = 'active';
    if (state.scopeValue.startsWith('ch:')) {
      channelFilter = state.scopeValue.slice(3);
    } else if (state.scopeValue.startsWith('group:')) {
      groupFilter = state.scopeValue.slice(6);
    }

    if (IS_CLOUD_VAULT && window.CentralVault) {
      if (!window.CentralVault.isUnlocked()) return;
      try {
        const data = window.CentralVault.queryDashboardPayload({
          channel: channelFilter,
          group: groupFilter,
          preset: state.preset,
          start: state.customStart,
          end: state.customEnd,
          currency: state.currency,
        });
        state.payload = data;
        renderAll(data);
      } catch (err) {
        console.error('Erro no motor do cofre:', err);
      }
      return;
    }

    const qs = new URLSearchParams({
      channel: channelFilter,
      group: groupFilter,
      preset: state.preset,
      start: state.customStart,
      end: state.customEnd,
      currency: state.currency,
    });

    try {
      const res = await fetch(`/api/dashboard?${qs.toString()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      state.payload = data;
      renderAll(data);
    } catch (err) {
      console.error('Erro ao carregar painel:', err);
      document.getElementById('syncStatusText').textContent = 'Erro de conexão local';
    }
  }

  // --- RENDER FULL DASHBOARD ---
  function renderAll(data) {
    populateChannelSelect(data.catalog || []);
    renderHeaderAndSync(data);
    renderKpiCards(data);
    renderSingleChannelHealth(data);
    renderDailyChart(data);
    renderQualityRadar(data);
    renderChannelsMatrix(data);
    renderVideosSection(data);
  }

  function populateChannelSelect(catalog) {
    const sel = document.getElementById('channelSelect');
    const activeCnt = catalog.filter(c => !c.is_paused).length;
    const yppCnt = catalog.filter(c => !c.is_paused && c.monetized).length;

    const current = state.scopeValue;
    let html = `
      <optgroup label="Visão Consolidada da Rede">
        <option value="group:active">Todos os canais ativos (${activeCnt})</option>
        <option value="group:monetized">Somente monetizados YPP (${yppCnt})</option>
        <option value="group:lang:en">Canais em Inglês (EN)</option>
        <option value="group:lang:de">Canais em Alemão (DE)</option>
        <option value="group:lang:fr">Canais em Francês (FR)</option>
        <option value="group:lang:it">Canais em Italiano (IT)</option>
        <option value="group:lang:pt">Canais em Português (BR)</option>
        <option value="group:all_with_paused">Todos (incl. gaveta/pausados)</option>
      </optgroup>
      <optgroup label="Selecionar Canal Individual (${activeCnt})">
    `;
    for (const c of catalog.filter(x => !x.is_paused)) {
      const yppTag = c.monetized ? ' · YPP' : '';
      html += `<option value="ch:${esc(c.slug)}">[${langCodeBadge(c.language)}] ${esc(c.name)}${yppTag}</option>`;
    }
    html += `</optgroup>`;
    const paused = catalog.filter(x => x.is_paused);
    if (paused.length) {
      html += `<optgroup label="Pausados / Congelados">`;
      for (const c of paused) {
        html += `<option value="ch:${esc(c.slug)}">[${langCodeBadge(c.language)}] ${esc(c.name)} (Pausado)</option>`;
      }
      html += `</optgroup>`;
    }
    sel.innerHTML = html;
    sel.value = current;
  }

  function renderHeaderAndSync(data) {
    const ls = data.last_sync || {};
    const syncTxt = document.getElementById('syncStatusText');
    const syncDot = document.getElementById('syncDot');

    if (ls.is_running) {
      syncDot.classList.add('syncing');
      syncTxt.textContent = ls.progress_text || 'Sincronizando dados reais...';
    } else {
      syncDot.classList.remove('syncing');
      syncTxt.textContent = ls.finished_human
        ? `Sincronizado ${ls.finished_human}`
        : 'Base local carregada';
    }

    const ia = data.integrity_audit;
    const iaBtn = document.getElementById('btnIntegrityAudit');
    const iaTxt = document.getElementById('integrityBadgeText');
    if (ia && iaBtn && iaTxt) {
      iaTxt.textContent = `${ia.verified_count}/${ia.total_active} Verificado 1:1`;
      iaBtn.style.borderColor = ia.all_verified ? 'rgba(34, 197, 94, 0.35)' : 'rgba(245, 158, 11, 0.45)';
      iaBtn.style.color = ia.all_verified ? 'var(--state-positive)' : 'var(--state-warning)';
    }

    const single = data.scope?.single_channel;
    const btnBack = document.getElementById('btnBackAll');
    const titleEl = document.getElementById('pageTitle');
    const badgesEl = document.getElementById('singleChannelBadges');
    const subEl = document.getElementById('pageSubtitle');

    if (single) {
      btnBack.style.display = 'inline-flex';
      titleEl.textContent = single.name;
      badgesEl.style.display = 'inline-flex';
      badgesEl.innerHTML = `
        <span class="badge ${single.monetized ? 'badge-emerald' : 'badge-neutral'}">
          ${single.monetized ? 'YPP Monetizado' : esc(single.phase || 'Fase 1')}
        </span>
        <span class="badge badge-neutral">${esc(single.handle || single.channel_id)}</span>
      `;
      subEl.innerHTML = `
        <span>${esc(single.niche || 'Canal individual')}</span>
        <span>&middot;</span>
        <span>${esc(data.window.label)}</span>
        <span>&middot;</span>
        <span>Receita do YouTube Studio consolida com ~2 dias de atraso</span>
      `;
    } else {
      btnBack.style.display = 'none';
      titleEl.textContent = 'Painel';
      badgesEl.style.display = 'none';
      const cnt = data.scope?.selected_channels_count || 0;
      subEl.innerHTML = `
        <span>${cnt} ${cnt === 1 ? 'canal' : 'canais'}</span>
        <span>&middot;</span>
        <span>${esc(data.window.label)}</span>
        <span>&middot;</span>
        <span>${esc(ls.finished_human ? 'sincronizado ' + ls.finished_human : 'dados locais')}</span>
        <span>&middot;</span>
        <span>Receita do Analytics chega com ~2 dias de atraso</span>
      `;
    }
  }

  function renderKpiCards(data) {
    const k = data.kpis;
    const cur = data.currency;

    // 1. Receita
    document.getElementById('kpiRevenue').textContent = fmtCurrency(k.revenue.value, cur);
    renderDeltaEl(document.getElementById('kpiRevenueDelta'), k.revenue.delta);
    document.getElementById('kpiRevenueSub').textContent =
      `${k.revenue.monetized_channels} de ${k.revenue.total_channels} canais no YPP`;

    // 2. RPM
    document.getElementById('kpiRpm').textContent = fmtCurrency(k.rpm.value, cur, true);
    renderDeltaEl(document.getElementById('kpiRpmDelta'), k.rpm.delta);
    document.getElementById('kpiRpmSub').textContent = (k.rpm.monetized_views > 0 && k.rpm.blended_value !== k.rpm.value)
      ? `dias YPP · ${fmtCurrency(k.rpm.blended_value, cur, true)} geral`
      : 'receita líquida / 1k views YPP';

    // 3. Views
    document.getElementById('kpiViews').textContent = fmtCompact(k.views.value);
    renderDeltaEl(document.getElementById('kpiViewsDelta'), k.views.delta);
    const avgDay = data.window.days > 0 ? Math.round(k.views.value / data.window.days) : 0;
    document.getElementById('kpiViewsSub').textContent = `${fmtInt(avgDay)}/dia · ${fmtInt(k.views.value)} exatas`;

    // 4. CTR
    document.getElementById('kpiCtr').textContent = k.ctr.value !== null ? fmtPct(k.ctr.value, 1) : '—';
    renderDeltaEl(document.getElementById('kpiCtrDelta'), k.ctr.delta);
    document.getElementById('kpiCtrSub').textContent =
      k.ctr.impressions > 0 ? `${fmtCompact(k.ctr.impressions)} impressões` : 'sem impressões no período';

    // 5. Horas Assistidas
    document.getElementById('kpiHours').textContent = fmtCompact(k.watch_hours.value);
    renderDeltaEl(document.getElementById('kpiHoursDelta'), k.watch_hours.delta);
    document.getElementById('kpiHoursSub').textContent = `${fmtInt(k.watch_hours.value)} h acumuladas`;

    // 6. Inscritos Líquidos
    document.getElementById('kpiSubs').textContent = fmtSignedInt(k.subscribers.net_value);
    const sDeltaEl = document.getElementById('kpiSubsDelta');
    sDeltaEl.textContent = '';
    sDeltaEl.style.display = 'none';
    document.getElementById('kpiSubsSub').textContent =
      `${fmtCompact(k.subscribers.total_subscribers)} no total · ${k.subscribers.published_count} publicados · ${k.subscribers.scheduled_count} agendados · ${k.subscribers.in_creation_count} na esteira`;
  }

  function renderSingleChannelHealth(data) {
    const strip = document.getElementById('channelHealthStrip');
    const single = data.scope?.single_channel;
    if (!single) {
      strip.classList.remove('visible');
      return;
    }
    strip.classList.add('visible');

    const subs = Number(single.subscribers || 0);
    const subsPct = single.monetized ? 100 : Math.min(100, (subs / 1000) * 100);
    document.getElementById('chYppSubsTxt').textContent = single.monetized
      ? `${fmtInt(subs)} (YPP Ativo)`
      : `${fmtInt(subs)} / 1.000 (${subsPct.toFixed(0)}%)`;
    document.getElementById('chYppSubsBar').style.width = `${subsPct}%`;

    const hrs = Number(single.ypp_hours_365d || 0);
    const hrsPct = single.monetized ? 100 : Math.min(100, (hrs / 4000) * 100);
    document.getElementById('chYppHoursTxt').textContent = single.monetized
      ? `${fmtInt(hrs)} h (YPP Ativo)`
      : `${fmtInt(hrs)} / 4.000 h (${hrsPct.toFixed(0)}%)`;
    document.getElementById('chYppHoursBar').style.width = `${hrsPct}%`;

    const shelfDays = Number(single.shelf_days || 0);
    const schedCnt = Number(single.scheduled_count || 0);
    const shelfPct = Math.min(100, (shelfDays / 10) * 100);
    document.getElementById('chShelfTxt').textContent = schedCnt > 0
      ? `${schedCnt} agend. · ${shelfDays}d de frente (até ${single.last_scheduled_date || '—'})`
      : `0 agendados no Studio`;
    const sBar = document.getElementById('chShelfBar');
    sBar.style.width = `${Math.max(6, shelfPct)}%`;
    sBar.style.background = shelfDays >= 3 ? 'var(--state-positive)' : 'var(--state-negative)';

    document.getElementById('chMedianTxt').textContent = `Mediana: ${fmtInt(single.median_views)} views`;
    document.getElementById('chProfileTxt').textContent =
      `AdsPower: ${single.profile_label || '—'} · IA Studio: ${single.altered_content ? 'Sim' : 'Não'}`;
  }

  function renderDailyChart(data) {
    const series = data.daily_series || [];
    const metric = state.chartMetric;
    const cur = data.currency;

    const labels = series.map(d => {
      const parts = (d.day || '').split('-');
      return parts.length === 3 ? `${parts[2]}/${parts[1]}` : d.day;
    });

    const values = series.map(d => {
      const v = d[metric];
      return v === null || v === undefined ? 0 : Number(v);
    });

    const metaMap = {
      views: { label: 'Visualizações diárias', color: '#38bdf8', fill: 'rgba(56, 189, 248, 0.12)' },
      revenue: { label: `Receita diária (${CURRENCY_SYM[cur]})`, color: '#22c55e', fill: 'rgba(34, 197, 94, 0.13)' },
      watch_hours: { label: 'Horas assistidas por dia', color: '#a78bfa', fill: 'rgba(167, 139, 250, 0.13)' },
      ctr_pct: { label: 'CTR médio diário (%)', color: '#fbbf24', fill: 'rgba(251, 191, 36, 0.11)' },
      net_subscribers: { label: 'Inscritos líquidos por dia', color: '#ef4444', fill: 'rgba(239, 68, 68, 0.12)' },
    };
    const cfg = metaMap[metric] || metaMap.views;
    document.getElementById('chartSubtitle').textContent = `${cfg.label} · ${data.window.label}`;

    const ctx = document.getElementById('dailyChart').getContext('2d');
    if (state.chartInstance) {
      state.chartInstance.destroy();
    }

    state.chartInstance = new Chart(ctx, {
      type: 'line',
      data: {
        labels,
        datasets: [{
          label: cfg.label,
          data: values,
          borderColor: cfg.color,
          backgroundColor: cfg.fill,
          borderWidth: 2,
          pointRadius: series.length > 45 ? 0 : 2.5,
          pointHoverRadius: 5,
          pointBackgroundColor: cfg.color,
          fill: true,
          tension: 0.28,
        }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: '#131317',
            titleColor: '#fafafa',
            bodyColor: '#d1d1d8',
            borderColor: '#343440',
            borderWidth: 1,
            padding: 10,
            displayColors: false,
            callbacks: {
              title: (items) => {
                const idx = items[0]?.dataIndex ?? 0;
                const rawDay = series[idx]?.day || '';
                const p = rawDay.split('-');
                return p.length === 3 ? `${p[2]}/${p[1]}/${p[0]}` : rawDay;
              },
              label: (item) => {
                const v = item.parsed.y;
                if (metric === 'revenue') return `Receita: ${fmtCurrency(v, cur, true)}`;
                if (metric === 'ctr_pct') return `CTR: ${fmtPct(v, 2)}`;
                if (metric === 'watch_hours') return `Horas: ${v.toLocaleString('pt-BR', { maximumFractionDigits: 1 })} h`;
                if (metric === 'net_subscribers') return `Inscritos: ${fmtSignedInt(v)}`;
                return `Views: ${fmtInt(v)}`;
              },
            },
          },
        },
        scales: {
          x: {
            grid: { color: 'rgba(255, 255, 255, 0.035)', drawBorder: false },
            ticks: { color: '#9494a6', font: { family: 'IBM Plex Sans', size: 12 }, maxTicksLimit: 11 },
          },
          y: {
            beginAtZero: true,
            grid: { color: 'rgba(255, 255, 255, 0.045)', drawBorder: false },
            ticks: {
              color: '#9494a6',
              font: { family: 'IBM Plex Sans', size: 12 },
              callback: (val) => {
                if (metric === 'revenue') return `${CURRENCY_SYM[cur]} ${fmtCompact(val, 0)}`;
                if (metric === 'ctr_pct') return `${val}%`;
                return fmtCompact(val, 0);
              },
            },
          },
        },
      },
    });
  }

  function renderQualityRadar(data) {
    const vs = data.videos_summary || {};
    const qc = data.quality_control || {};

    document.getElementById('qaScoreHeaderBadge').textContent = `QA Técnico ${vs.avg_quality_score ?? 100}/100`;
    document.getElementById('qHitRate').textContent = vs.hit_rate_pct !== null ? fmtPct(vs.hit_rate_pct, 0) : '—';
    document.getElementById('qSwapThumb').textContent = fmtInt(vs.counts_by_action?.TROCAR_THUMB || 0);
    document.getElementById('qScriptDrop').textContent = fmtInt(vs.counts_by_action?.QUEDA_ROTEIRO || 0);

    const lowShelfCnt = (qc.low_shelf_channels || []).length;
    const lowShelfEl = document.getElementById('qLowShelf');
    lowShelfEl.textContent = fmtInt(lowShelfCnt);
    lowShelfEl.style.color = lowShelfCnt > 0 ? 'var(--state-negative)' : 'var(--state-positive)';

    const feed = document.getElementById('qualityAlertsFeed');
    const items = [];

    for (const g of (qc.gems_to_swap_thumb || []).slice(0, 5)) {
      items.push(`
        <div class="q-alert-item" data-open-video="${esc(g.video_uid)}">
          <div class="q-alert-main">
            <span class="q-alert-title">${esc(g.title)}</span>
            <span class="q-alert-meta">${esc(g.channel_name)} · Retenção ${fmtPct(g.retention_pct, 1)} mas CTR ${fmtPct(g.ctr_pct, 1)}</span>
          </div>
          <span class="badge badge-gem">Trocar Capa</span>
        </div>
      `);
    }

    for (const dc of (qc.defect_comments || []).slice(0, 4)) {
      items.push(`
        <div class="q-alert-item" data-open-video="yt:${esc(dc.video_id)}">
          <div class="q-alert-main">
            <span class="q-alert-title">${esc(dc.text)}</span>
            <span class="q-alert-meta">Comentário em ${esc(dc.video_title || dc.slug)} (${esc(dc.defect_tags)})</span>
          </div>
          <span class="badge badge-amber">Comentário QA</span>
        </div>
      `);
    }

    for (const sc of (qc.low_shelf_channels || []).slice(0, 5)) {
      items.push(`
        <div class="q-alert-item" data-select-channel="${esc(sc.slug)}">
          <div class="q-alert-main">
            <span class="q-alert-title">${esc(sc.name)}</span>
            <span class="q-alert-meta">${sc.scheduled_count} agendado(s) · frente de ${sc.shelf_days} dia(s)</span>
          </div>
          <span class="badge badge-red">Gaveta &lt;3d</span>
        </div>
      `);
    }

    for (const sd of (qc.script_drop_alerts || []).slice(0, 3)) {
      items.push(`
        <div class="q-alert-item" data-open-video="${esc(sd.video_uid)}">
          <div class="q-alert-main">
            <span class="q-alert-title">${esc(sd.title)}</span>
            <span class="q-alert-meta">${esc(sd.channel_name)} · CTR ${fmtPct(sd.ctr_pct, 1)} · Retenção ${fmtPct(sd.retention_pct, 1)}</span>
          </div>
          <span class="badge badge-amber">Revisar Gancho</span>
        </div>
      `);
    }

    if (!items.length) {
      feed.innerHTML = `<div class="empty-state" style="padding:18px;">Nenhum alerta crítico neste recorte.</div>`;
    } else {
      feed.innerHTML = items.join('');
    }
  }

  const SVG_CHEVRON_DOWN = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>';
  const SVG_CHEVRON_UP = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"></polyline></svg>';

  function updateChannelHeaderArrows() {
    document.querySelectorAll('#channelsTable th.th-sortable').forEach(th => {
      const col = th.dataset.chSort;
      const arrowEl = th.querySelector('.sort-arrow');
      if (!arrowEl) return;
      if (state.channelSortCol === col) {
        th.classList.add('sorted');
        arrowEl.innerHTML = state.channelSortDir === 'asc' ? SVG_CHEVRON_UP : SVG_CHEVRON_DOWN;
      } else {
        th.classList.remove('sorted');
        arrowEl.innerHTML = SVG_CHEVRON_DOWN;
      }
    });
  }

  function renderChannelsMatrix(data) {
    const sec = document.getElementById('channelsMatrixSection');
    if (data.scope?.single_channel) {
      sec.style.display = 'none';
      return;
    }
    sec.style.display = 'flex';
    let rows = [...(data.channels_table || [])];
    const cur = data.currency;

    // Filtro por status de agendamento / YPP
    const cf = state.channelSchedFilter;
    if (cf === 'NO_SCHED') {
      rows = rows.filter(c => (c.scheduled_count || 0) === 0);
    } else if (cf === 'URGENT_2D') {
      rows = rows.filter(c => (c.scheduled_count || 0) === 0 || (c.shelf_days || 0) <= 2);
    } else if (cf === 'SAFE_3D') {
      rows = rows.filter(c => (c.scheduled_count || 0) > 0 && (c.shelf_days || 0) >= 3);
    } else if (cf === 'YPP_ONLY') {
      rows = rows.filter(c => Boolean(c.monetized));
    }

    // Ordenação das colunas
    const scol = state.channelSortCol;
    const mult = state.channelSortDir === 'asc' ? 1 : -1;
    rows.sort((a, b) => {
      if (scol === 'name') {
        return mult * (a.name || '').localeCompare(b.name || '');
      }
      if (scol === 'views') {
        return mult * ((a.period_views || 0) - (b.period_views || 0));
      }
      if (scol === 'impr') {
        return mult * ((a.period_impressions || 0) - (b.period_impressions || 0));
      }
      if (scol === 'ctr') {
        return mult * ((a.period_ctr_pct ?? -1) - (b.period_ctr_pct ?? -1));
      }
      if (scol === 'hours') {
        return mult * ((a.period_watch_hours || 0) - (b.period_watch_hours || 0));
      }
      if (scol === 'rev') {
        return mult * ((a.period_revenue || 0) - (b.period_revenue || 0));
      }
      if (scol === 'rpm') {
        return mult * ((a.period_rpm || 0) - (b.period_rpm || 0));
      }
      if (scol === 'subs') {
        return mult * ((a.subscribers || 0) - (b.subscribers || 0));
      }
      if (scol === 'shelf') {
        const sa = a.scheduled_count > 0 ? (a.shelf_days + 0.5) : -1;
        const sb = b.scheduled_count > 0 ? (b.shelf_days + 0.5) : -1;
        return mult * (sa - sb);
      }
      if (scol === 'sched') {
        const da = a.last_scheduled_iso || '';
        const dbStr = b.last_scheduled_iso || '';
        if (!da && !dbStr) return (b.period_views || 0) - (a.period_views || 0);
        if (!da) return state.channelSortDir === 'asc' ? -1 : 1;
        if (!dbStr) return state.channelSortDir === 'asc' ? 1 : -1;
        return mult * da.localeCompare(dbStr);
      }
      // Padrão: Receita > Views período > Views totais
      if ((b.period_revenue || 0) !== (a.period_revenue || 0)) return (b.period_revenue || 0) - (a.period_revenue || 0);
      if ((b.period_views || 0) !== (a.period_views || 0)) return (b.period_views || 0) - (a.period_views || 0);
      return (b.total_views || 0) - (a.total_views || 0);
    });

    updateChannelHeaderArrows();
    document.getElementById('channelsCountBadge').textContent = `${rows.length} canais`;

    const tbody = document.getElementById('channelsTableBody');
    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="11" class="empty-state">Nenhum canal encontrado para este filtro.</td></tr>`;
      return;
    }

    tbody.innerHTML = rows.map(c => {
      const yppBadge = c.monetized
        ? `<span class="badge badge-emerald">YPP Ativo</span>`
        : (c.is_paused
            ? `<span class="badge badge-neutral">Pausado</span>`
            : `<span class="badge badge-neutral" title="Progresso YPP: ${c.ypp_subs_pct}% subs / ${c.ypp_hours_pct}% horas">Fase 1 · ${Math.round(Math.min(c.ypp_subs_pct, c.ypp_hours_pct))}% YPP</span>`);

      const shelfTxt = c.shelf_days === 0 ? 'hoje' : `${c.shelf_days}d`;
      const shelfBadge = c.scheduled_count > 0
        ? `<span class="badge ${c.shelf_days >= 3 ? 'badge-emerald' : 'badge-amber'}">${c.scheduled_count} agend. (${shelfTxt})</span>`
        : `<span class="badge badge-neutral">${c.published_count || c.video_count} pub. · 0 agend.</span>`;

      let lastSchedHtml = `<span style="color:var(--text-muted);">Sem agend.</span>`;
      if (c.last_scheduled_date_br) {
        const dateColor = c.shelf_days >= 3 ? 'var(--text-primary)' : 'var(--state-warning)';
        const timeSub = c.last_scheduled_time_br
          ? `<br><span style="color:var(--text-muted);font-size:0.75rem;">às ${esc(c.last_scheduled_time_br)}</span>`
          : '';
        lastSchedHtml = `<strong style="color:${dateColor};">${esc(c.last_scheduled_date_br)}</strong>${timeSub}`;
      } else if (c.last_published_br) {
        lastSchedHtml = `<span style="color:var(--state-negative);font-weight:500;">Sem agend.</span><br><span style="color:var(--text-muted);font-size:0.75rem;">últ. pub ${esc(c.last_published_br)}</span>`;
      }

      const ctrStr = c.period_ctr_pct !== null && c.period_ctr_pct !== undefined ? fmtPct(c.period_ctr_pct, 1) : '—';
      const revStr = c.monetized || c.period_revenue > 0 ? fmtCurrency(c.period_revenue, cur, true) : '—';
      const rpmStr = c.monetized && c.period_rpm > 0 ? fmtCurrency(c.period_rpm, cur, true) : '—';

      const mobSchedLine = c.last_scheduled_date_br
        ? `<span class="ch-mobile-sched tnum" style="color:${c.shelf_days >= 3 ? 'var(--state-positive)' : 'var(--state-warning)'};">Últ. agend: ${esc(c.last_scheduled_date_br.slice(0, 5))}${c.last_scheduled_time_br ? ' ' + esc(c.last_scheduled_time_br) : ''}</span>`
        : `<span class="ch-mobile-sched" style="color:var(--state-negative);">Sem post agendado</span>`;

      return `
        <tr data-select-channel="${esc(c.slug)}">
          <td>
            <div class="ch-cell">
              <span class="lang-tag">${langCodeBadge(c.language)}</span>
              <div class="ch-name-wrap">
                <span class="ch-name">${esc(c.name)}</span>
                <span class="ch-sub">${esc(c.handle || c.profile_label)} &middot; ${fmtCompact(c.total_views)} views</span>
                ${mobSchedLine}
              </div>
            </div>
          </td>
          <td>${yppBadge}</td>
          <td class="num tnum"><strong>${fmtInt(c.period_views)}</strong></td>
          <td class="num tnum">${c.period_impressions > 0 ? fmtCompact(c.period_impressions) : '—'}</td>
          <td class="num tnum">${ctrStr}</td>
          <td class="num tnum">${c.period_watch_hours > 0 ? c.period_watch_hours.toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + ' h' : '—'}</td>
          <td class="num tnum"><strong>${revStr}</strong></td>
          <td class="num tnum">${rpmStr}</td>
          <td class="num tnum">${fmtInt(c.subscribers)} <span style="color:var(--text-muted);font-size: 0.75rem;">(${fmtSignedInt(c.period_net_subs)})</span></td>
          <td class="num tnum">${shelfBadge}</td>
          <td class="num tnum">${lastSchedHtml}</td>
        </tr>
      `;
    }).join('');
  }

  function renderVideosSection(data) {
    const vs = data.videos_summary || {};
    const cur = data.currency;

    document.getElementById('vsumInventory').textContent =
      `${vs.total_published || 0} pub · ${vs.total_scheduled || 0} agend · ${vs.total_pipeline || 0} fila`;
    document.getElementById('vsumMedianViews').textContent = fmtInt(vs.median_views || 0);
    document.getElementById('vsumAvgViews').textContent = fmtInt(vs.avg_views || 0);
    document.getElementById('vsumMedianCtr').textContent = vs.median_ctr_pct !== null ? fmtPct(vs.median_ctr_pct, 1) : '—';
    document.getElementById('vsumAvgRet').textContent = vs.avg_retention_pct !== null ? fmtPct(vs.avg_retention_pct, 1) : '—';
    document.getElementById('vsumLikeRate').textContent = vs.avg_like_rate_pct !== null ? fmtPct(vs.avg_like_rate_pct, 2) : '—';

    let list = [...(data.videos || [])];

    // Filtro por pill de qualidade/status
    const vf = state.videoFilter;
    if (vf === 'PUBLICADO') {
      list = list.filter(v => v.status === 'PUBLICADO');
    } else if (vf === 'CAMPEAO') {
      list = list.filter(v => v.status === 'PUBLICADO' && (v.action_code === 'CAMPEAO' || v.tier === 'CAMPEAO'));
    } else if (vf === 'TROCAR_THUMB') {
      list = list.filter(v => v.action_code === 'TROCAR_THUMB');
    } else if (vf === 'QUEDA_ROTEIRO') {
      list = list.filter(v => v.action_code === 'QUEDA_ROTEIRO');
    } else if (vf === 'FLOP') {
      list = list.filter(v => v.status === 'PUBLICADO' && v.tier === 'FLOP');
    } else if (vf === 'MATURANDO') {
      list = list.filter(v => v.status === 'PUBLICADO' && v.is_maturing_48h);
    } else if (vf === 'PIPELINE') {
      list = list.filter(v => v.status !== 'PUBLICADO');
    }

    // Busca textual
    const q = state.videoSearch.trim().toLowerCase();
    if (q) {
      list = list.filter(v =>
        (v.title || '').toLowerCase().includes(q) ||
        (v.channel_name || '').toLowerCase().includes(q) ||
        (v.ep_code || '').toLowerCase().includes(q)
      );
    }

    // Ordenação
    const srt = state.videoSort;
    list.sort((a, b) => {
      if (srt === 'period_views_desc') return (b.period_views || 0) - (a.period_views || 0);
      if (srt === 'recent_desc') return (b.published_at || b.scheduled_for || '').localeCompare(a.published_at || a.scheduled_for || '');
      if (srt === 'outlier_desc') return (b.outlier_score || 0) - (a.outlier_score || 0);
      if (srt === 'ctr_desc') return (b.ctr_pct ?? -1) - (a.ctr_pct ?? -1);
      if (srt === 'ctr_asc') return (a.ctr_pct ?? 999) - (b.ctr_pct ?? 999);
      if (srt === 'ret_desc') return (b.retention_pct ?? -1) - (a.retention_pct ?? -1);
      if (srt === 'revenue_desc') return (b.revenue_display || 0) - (a.revenue_display || 0);
      return (b.views || 0) - (a.views || 0);
    });

    document.getElementById('videosShowingBadge').textContent = `${list.length} vídeos`;
    const tbody = document.getElementById('videosTableBody');

    if (!list.length) {
      tbody.innerHTML = `<tr><td colspan="10" class="empty-state">Nenhum vídeo encontrado com os filtros atuais.</td></tr>`;
      return;
    }

    tbody.innerHTML = list.slice(0, 200).map(v => {
      const thumbSrc = v.thumb_url
        ? esc(v.thumb_url)
        : (v.video_id
            ? `https://i.ytimg.com/vi/${encodeURIComponent(v.video_id)}/hqdefault.jpg`
            : (!IS_CLOUD_VAULT && v.local_thumbs && v.local_thumbs[0]
                ? `/api/local-image?path=${encodeURIComponent(v.local_thumbs[0].path)}`
                : ''));

      const imgTag = thumbSrc
        ? `<img src="${thumbSrc}" alt="" loading="lazy" onerror="this.style.display='none'">`
        : '';

      const dateInfo = v.status === 'PUBLICADO'
        ? `${v.published_at || '—'} (${Math.round(v.age_days || 0)}d)`
        : (v.scheduled_for || v.ep_code || v.status);

      const outlierHtml = v.status === 'PUBLICADO'
        ? `<span style="color:${v.outlier_score >= 1.5 ? 'var(--state-positive)' : (v.outlier_score <= 0.55 ? 'var(--state-negative)' : 'var(--text-secondary)')};font-weight:600;">${Number(v.outlier_score || 1).toFixed(2)}x</span>`
        : '—';

      const ctrHtml = v.ctr_pct !== null && v.ctr_pct !== undefined
        ? `<strong style="color:${v.ctr_pct >= 6.0 ? 'var(--state-positive)' : (v.ctr_pct < 4.2 ? 'var(--state-warning)' : 'var(--text-primary)')}">${fmtPct(v.ctr_pct, 1)}</strong>`
        : '—';

      const retHtml = v.retention_pct !== null && v.retention_pct !== undefined
        ? `${fmtPct(v.retention_pct, 1)} <span style="color:var(--text-muted);font-size: 0.75rem;">(${esc(v.avd_str || '—')})</span>`
        : '—';

      const revHtml = (v.channel_monetized || v.revenue_display > 0) && v.status === 'PUBLICADO'
        ? `<strong>${fmtCurrency(v.revenue_display, cur, true)}</strong>${v.rpm_display ? `<br><span style="color:var(--text-muted);font-size: 0.75rem;">RPM ${fmtCurrency(v.rpm_display, cur, true)}</span>` : ''}`
        : '—';

      const qaHtml = v.status === 'PUBLICADO'
        ? `<span>${fmtPct(v.like_rate_pct, 1)} likes</span>${v.defect_comments_count > 0 ? `<br><span style="color:var(--state-warning);font-size: 0.75rem;">${v.defect_comments_count} alerta(s)</span>` : ''}`
        : `<span class="badge badge-neutral">QA ${v.quality_score ?? 100}</span>`;

      return `
        <tr data-open-video="${esc(v.video_uid)}">
          <td>
            <div class="vid-cell">
              <div class="vid-thumb-box">
                ${imgTag}
                <span class="vid-dur tnum">${esc(v.duration_fmt || '—')}</span>
              </div>
              <div class="vid-info">
                <span class="vid-title">${esc(v.title)}</span>
                <span class="vid-meta">
                  <strong>${esc(v.channel_name)}</strong>
                  <span>&middot;</span>
                  <span class="tnum">${esc(dateInfo)}</span>
                </span>
              </div>
            </div>
          </td>
          <td>${actionBadgeHtml(v)}</td>
          <td class="num tnum"><strong>${v.status === 'PUBLICADO' ? fmtInt(v.views) : '—'}</strong></td>
          <td class="num tnum">${v.status === 'PUBLICADO' ? fmtInt(v.views_per_day) + '/d' : '—'}</td>
          <td class="num tnum">${outlierHtml}</td>
          <td class="num tnum">${v.impressions ? fmtCompact(v.impressions) : '—'}</td>
          <td class="num tnum">${ctrHtml}</td>
          <td class="num tnum">${retHtml}</td>
          <td class="num tnum">${revHtml}</td>
          <td class="num tnum">${qaHtml}</td>
        </tr>
      `;
    }).join('');
  }

  // --- LEVEL 4: OPEN INDIVIDUAL VIDEO X-RAY DRAWER ---
  async function openVideoDrawer(videoUid) {
    if (!videoUid) return;
    const drawer = document.getElementById('videoDrawer');
    const backdrop = document.getElementById('drawerBackdrop');
    const body = document.getElementById('drawerBody');

    drawer.classList.add('open');
    backdrop.classList.add('open');
    drawer.setAttribute('aria-hidden', 'false');
    body.innerHTML = `<div class="empty-state">Carregando Raio-X completo do vídeo...</div>`;

    try {
      if (IS_CLOUD_VAULT && window.CentralVault) {
        const v = window.CentralVault.queryVideoDetail(videoUid, state.currency);
        if (!v) throw new Error('Vídeo não encontrado');
        renderDrawerContent(v);
        return;
      }
      const res = await fetch(`/api/video?uid=${encodeURIComponent(videoUid)}&currency=${state.currency}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const v = await res.json();
      renderDrawerContent(v);
    } catch (e) {
      body.innerHTML = `<div class="empty-state">Não foi possível carregar os detalhes deste vídeo.</div>`;
    }
  }

  function closeVideoDrawer() {
    document.getElementById('videoDrawer').classList.remove('open');
    document.getElementById('drawerBackdrop').classList.remove('open');
    document.getElementById('videoDrawer').setAttribute('aria-hidden', 'true');
  }

  function renderDrawerContent(v) {
    const cur = v.currency || state.currency;
    const ch = v.channel || {};

    document.getElementById('drawerBadges').innerHTML = `
      <span class="badge badge-neutral">${esc(ch.name || v.slug)}</span>
      ${actionBadgeHtml(v)}
      ${v.ep_code ? `<span class="badge badge-neutral">${esc(v.ep_code)}</span>` : ''}
    `;
    document.getElementById('drawerTitle').textContent = v.title || '—';
    document.getElementById('drawerMeta').textContent = v.status === 'PUBLICADO'
      ? `Publicado em ${v.published_at} (${v.age_days} dias no ar) · Duração ${v.duration_fmt}`
      : `Status na esteira: ${v.status} ${v.scheduled_for ? '· ' + v.scheduled_for : ''} · Duração ${v.duration_fmt}`;

    const mainThumb = v.video_id
      ? `https://i.ytimg.com/vi/${encodeURIComponent(v.video_id)}/maxresdefault.jpg`
      : (!IS_CLOUD_VAULT && v.local_thumbs?.[0] ? `/api/local-image?path=${encodeURIComponent(v.local_thumbs[0].path)}` : '');

    const ytBtn = v.video_id
      ? `<a class="btn" href="https://www.youtube.com/watch?v=${encodeURIComponent(v.video_id)}" target="_blank" rel="noopener" style="text-decoration:none;width:fit-content;">
           <span>Abrir no YouTube</span>
           <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>
         </a>`
      : '';

    // Comparador de Thumbs Locais (Principal / A / B / C)
    let localThumbsHtml = '';
    if (v.local_thumbs && v.local_thumbs.length > 0) {
      if (!IS_CLOUD_VAULT) {
        const cards = v.local_thumbs.map(t => `
          <div class="tcomp-card">
            <img src="/api/local-image?path=${encodeURIComponent(t.path)}" alt="${esc(t.label)}" loading="lazy">
            <div class="tcomp-lbl">
              <strong>${esc(t.label)}</strong>
              <span>${t.is_principal ? 'Ativa' : 'Opção Studio'}</span>
            </div>
          </div>
        `).join('');
        localThumbsHtml = `
          <div>
            <h4 style="font-size:0.8125rem;font-weight:600;color:var(--text-secondary);margin-bottom:8px;">
              Opções de Thumbnail na Pasta Local (${v.local_thumbs.length})
            </h4>
            <div class="thumbs-compare-grid">${cards}</div>
          </div>
        `;
      } else {
        const badges = v.local_thumbs.map(t => `
          <span class="badge ${t.is_principal ? 'badge-emerald' : 'badge-neutral'}">
            ${esc(t.label)}${t.is_principal ? ' · Ativa' : ''}
          </span>
        `).join('');
        localThumbsHtml = `
          <div>
            <h4 style="font-size:0.8125rem;font-weight:600;color:var(--text-secondary);margin-bottom:8px;">
              Variações de Thumbnail Auditadas (${v.local_thumbs.length})
            </h4>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">${badges}</div>
          </div>
        `;
      }
    }

    // Auditoria Forense de Qualidade Técnica
    const specs = [];
    if (v.lufs !== null && v.lufs !== undefined) specs.push(`Loudness: <strong>${v.lufs} LUFS</strong>`);
    if (v.voice_ok !== null && v.voice_ok !== undefined) {
      specs.push(`Voz (speed 1.00x): <strong>${v.voice_ok ? 'Uniforme (PASS)' : 'Verificar alerta'}</strong>${v.voice_max_diff ? ` (máx ${v.voice_max_diff})` : ''}`);
    }
    if (v.ia_pct !== null && v.ia_pct !== undefined) specs.push(`Conteúdo IA: <strong>${v.ia_pct}%</strong>`);
    if (v.visual_mix_text) specs.push(`Composição Visual: <strong>${esc(v.visual_mix_text)}</strong>`);
    if (v.word_count) specs.push(`Extensão do Roteiro: <strong>${fmtInt(v.word_count)} palavras</strong>`);
    if (v.script_path) specs.push(`Arquivo: <code style="font-family:var(--p-font-mono);font-size: 0.75rem;color:var(--text-secondary);">${esc(v.script_path)}</code>`);
    if (v.audit_notes) specs.push(`Resumo da Produção: <span>${esc(v.audit_notes)}</span>`);

    const qaBoxHtml = specs.length ? `
      <div>
        <h4 style="font-size:0.8125rem;font-weight:600;color:var(--text-secondary);margin-bottom:8px;">
          Controle de Qualidade Interno da Produção (Score ${v.quality_score ?? 100}/100)
        </h4>
        <div class="qa-specs-box">
          ${specs.map(s => `<div>${s}</div>`).join('')}
        </div>
      </div>
    ` : '';

    const hookHtml = v.hook_preview ? `
      <div>
        <h4 style="font-size:0.8125rem;font-weight:600;color:var(--text-secondary);margin-bottom:8px;">
          Abertura 00:00 do Roteiro Local
        </h4>
        <div class="hook-box">${esc(v.hook_preview)}</div>
      </div>
    ` : '';

    const comments = v.comments || [];
    const commentsHtml = comments.length ? `
      <div>
        <h4 style="font-size:0.8125rem;font-weight:600;color:var(--text-secondary);margin-bottom:8px;">
          Comentários Reais do Vídeo (${comments.length})
        </h4>
        <div class="comment-list">
          ${comments.map(cm => `
            <div class="comment-card ${cm.category === 'DEFEITO' ? 'defect' : ''}">
              <div style="display:flex;justify-content:space-between;margin-bottom:4px;color:var(--text-muted);font-size: 0.75rem;">
                <span><strong>${esc(cm.author)}</strong> &middot; ${esc(cm.published_at)}</span>
                <span>${cm.category === 'DEFEITO' ? `<strong style="color:var(--state-warning);">Alerta QA: ${esc(cm.defect_tags)}</strong> &middot; ` : ''}${cm.likes} likes</span>
              </div>
              <div style="color:var(--text-primary);line-height:1.45;">${esc(cm.text)}</div>
            </div>
          `).join('')}
        </div>
      </div>
    ` : '';

    document.getElementById('drawerBody').innerHTML = `
      <div class="drawer-hero">
        <div class="drawer-thumb-main">
          ${mainThumb ? `<img src="${mainThumb}" alt="" onerror="if(this.src.includes('maxresdefault'))this.src=this.src.replace('maxresdefault','hqdefault');">` : ''}
        </div>
        <div style="display:flex;flex-direction:column;gap:10px;">
          <div style="font-size:0.8125rem;color:var(--text-secondary);line-height:1.5;">
            <strong>Diagnóstico:</strong> ${esc(v.action_label || 'Estável')}
          </div>
          <div style="font-size:0.78rem;color:var(--text-muted);">
            Mediana atual do canal: <strong class="tnum" style="color:var(--text-primary);">${fmtInt(ch.median_views || 0)} views</strong>
          </div>
          ${ytBtn}
        </div>
      </div>

      <div class="drawer-kpi-grid tnum">
        <div class="dkpi">
          <div class="dkpi-lbl">Visualizações</div>
          <div class="dkpi-val">${fmtInt(v.views)}</div>
          <div class="dkpi-sub">${fmtInt(v.period_views || v.views)} no período</div>
        </div>
        <div class="dkpi">
          <div class="dkpi-lbl">Velocidade</div>
          <div class="dkpi-val">${fmtInt(v.views_per_day)}/dia</div>
          <div class="dkpi-sub">${Math.round(v.age_days || 0)} dias no ar</div>
        </div>
        <div class="dkpi">
          <div class="dkpi-lbl">Outlier Score</div>
          <div class="dkpi-val">${Number(v.outlier_score || 1).toFixed(2)}x</div>
          <div class="dkpi-sub">vs mediana do canal</div>
        </div>
        <div class="dkpi">
          <div class="dkpi-lbl">CTR da Capa</div>
          <div class="dkpi-val">${v.ctr_pct !== null ? fmtPct(v.ctr_pct, 1) : '—'}</div>
          <div class="dkpi-sub">${v.impressions ? fmtCompact(v.impressions) + ' impr.' : 'sem dados'}</div>
        </div>
        <div class="dkpi">
          <div class="dkpi-lbl">Horas Assistidas</div>
          <div class="dkpi-val">${v.watch_hours ? fmtCompact(v.watch_hours) + ' h' : '—'}</div>
          <div class="dkpi-sub">duração ${esc(v.duration_fmt)}</div>
        </div>
        <div class="dkpi">
          <div class="dkpi-lbl">Retenção Média</div>
          <div class="dkpi-val">${v.retention_pct !== null ? fmtPct(v.retention_pct, 1) : '—'}</div>
          <div class="dkpi-sub">AVD ${esc(v.avd_str || '—')}</div>
        </div>
        <div class="dkpi">
          <div class="dkpi-lbl">Receita Estimada</div>
          <div class="dkpi-val">${v.revenue_display > 0 ? fmtCurrency(v.revenue_display, cur, true) : '—'}</div>
          <div class="dkpi-sub">${v.rpm_display ? 'RPM ' + fmtCurrency(v.rpm_display, cur, true) : 'pré-YPP / $0'}</div>
        </div>
        <div class="dkpi">
          <div class="dkpi-lbl">Taxa de Like</div>
          <div class="dkpi-val">${fmtPct(v.like_rate_pct, 2)}</div>
          <div class="dkpi-sub">${fmtInt(v.likes)} likes · ${fmtInt(v.comment_count)} coment.</div>
        </div>
      </div>

      ${localThumbsHtml}
      ${qaBoxHtml}
      ${hookHtml}
      ${commentsHtml}
    `;
  }

  function openIntegrityAuditDrawer() {
    const ia = state.payload?.integrity_audit;
    if (!ia) return;
    const drawer = document.getElementById('videoDrawer');
    const backdrop = document.getElementById('drawerBackdrop');
    drawer.classList.add('open');
    backdrop.classList.add('open');
    drawer.setAttribute('aria-hidden', 'false');

    document.getElementById('drawerBadges').innerHTML = `
      <span class="badge ${ia.all_verified ? 'badge-emerald' : 'badge-amber'}">
        ${ia.verified_count} de ${ia.total_active} Canais Conciliados 1:1
      </span>
      <span class="badge badge-neutral">Prova Contábil em 3 Vias</span>
    `;
    document.getElementById('drawerTitle').textContent = 'Auditoria de Veracidade & Conciliação YouTube Studio';
    document.getElementById('drawerMeta').textContent =
      'Compara automaticamente o Total Oficial do Canal vs. Soma de Todos os Dias vs. Soma dos Vídeos Individuais';

    const rowsHtml = (ia.channels || []).map(r => {
      const statusBadge = r.is_exact
        ? `<span class="badge badge-emerald">1:1 Exato</span>`
        : `<span class="badge badge-amber">${esc(r.error_note || r.source)}</span>`;
      return `
        <tr>
          <td><strong>${esc(r.name)}</strong><br><span style="font-size: 0.75rem;color:var(--text-muted);">${esc(r.last_studio_sync || 'sem sync')}</span></td>
          <td>${statusBadge}</td>
          <td class="num tnum">${fmtInt(r.official_views)}<br><span style="font-size: 0.75rem;color:var(--text-muted);">soma: ${fmtInt(r.daily_sum_views)}</span></td>
          <td class="num tnum">${r.official_wh.toLocaleString('pt-BR')} h<br><span style="font-size: 0.75rem;color:var(--text-muted);">soma: ${r.daily_sum_wh.toLocaleString('pt-BR')} h</span></td>
          <td class="num tnum">US$ ${r.official_rev_usd.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}<br><span style="font-size: 0.75rem;color:var(--text-muted);">dias: ${r.daily_sum_rev_usd.toLocaleString('pt-BR', { minimumFractionDigits: 2 })} · víd: ${r.videos_sum_rev_usd.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}</span></td>
        </tr>
      `;
    }).join('');

    document.getElementById('drawerBody').innerHTML = `
      <div class="qa-specs-box">
        <div><strong>Como o painel prova que os números são 100% reais:</strong></div>
        <div>1. Os dados vêm direto da API interna autenticada do YouTube Studio (<code>/youtubei/v1/yta_web/join</code>) dentro do perfil isolado de cada canal no AdsPower — zero estimativa e zero raspagem visual sujeita a erro de idioma.</div>
        <div>2. A cada sincronização, conferimos matematicamente se <strong>Total Oficial do Canal == Soma da Série Diária == Soma dos Vídeos Individuais</strong>. Qualquer canal que falhe ou atrase aparece sinalizado na hora abaixo.</div>
      </div>
      <div class="table-scroll" style="border:1px solid var(--border-subtle);border-radius:var(--radius-md);">
        <table class="data-table">
          <thead>
            <tr>
              <th>Canal / Sync Studio</th>
              <th>Integridade</th>
              <th class="num">Views (Oficial vs Dias)</th>
              <th class="num">Horas (Oficial vs Dias)</th>
              <th class="num">Receita (Oficial / Dias / Vídeos)</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    `;
  }

  // --- TRIGGER BACKGROUND SYNC (Localhost) OR REFRESH VAULT (Cloud HTTPS) ---
  async function triggerSync(mode) {
    const isStudio = mode === 'studio';
    const btn = document.getElementById(isStudio ? 'btnStudioSync' : 'btnQuickSync');
    const icon = document.getElementById(isStudio ? 'iconStudioSync' : 'iconQuickSync');
    btn.disabled = true;
    icon.classList.add('spin');

    if (IS_CLOUD_VAULT && window.CentralVault) {
      try {
        await window.CentralVault.refreshVaultData();
        await loadDashboard();
      } catch (e) {
        console.error('Falha ao atualizar cofre na nuvem:', e);
      } finally {
        btn.disabled = false;
        icon.classList.remove('spin');
      }
      return;
    }

    let targetSlug = 'all';
    if (state.scopeValue.startsWith('ch:')) {
      targetSlug = state.scopeValue.slice(3);
    }

    try {
      await fetch('/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode, channel: targetSlug }),
      });
      pollSyncStatus();
    } catch (e) {
      btn.disabled = false;
      icon.classList.remove('spin');
    }
  }

  function pollSyncStatus() {
    if (state.syncPollTimer) clearInterval(state.syncPollTimer);
    state.syncPollTimer = setInterval(async () => {
      try {
        const r = await fetch('/api/sync-status');
        const st = await r.json();
        const syncDot = document.getElementById('syncDot');
        const syncTxt = document.getElementById('syncStatusText');
        if (st.is_running) {
          syncDot.classList.add('syncing');
          syncTxt.textContent = st.progress_text || 'Sincronizando...';
        } else {
          clearInterval(state.syncPollTimer);
          state.syncPollTimer = null;
          document.getElementById('btnStudioSync').disabled = false;
          document.getElementById('btnQuickSync').disabled = false;
          document.getElementById('iconStudioSync').classList.remove('spin');
          document.getElementById('iconQuickSync').classList.remove('spin');
          await loadDashboard();
        }
      } catch (e) {
        clearInterval(state.syncPollTimer);
      }
    }, 2000);
  }

  // --- EVENT LISTENERS ---
  function bindEvents() {
    document.getElementById('channelSelect').addEventListener('change', (e) => {
      state.scopeValue = e.target.value;
      loadDashboard();
    });

    const resetToAll = () => {
      state.scopeValue = 'group:active';
      document.getElementById('channelSelect').value = 'group:active';
      loadDashboard();
    };
    document.getElementById('brandReset').addEventListener('click', resetToAll);
    document.getElementById('btnBackAll').addEventListener('click', resetToAll);

    // Moeda
    document.querySelectorAll('[data-currency]').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('[data-currency]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        state.currency = btn.dataset.currency;
        loadDashboard();
      });
    });

    // Período
    document.querySelectorAll('#periodButtons [data-preset]').forEach(btn => {
      btn.addEventListener('click', () => {
        const p = btn.dataset.preset;
        document.querySelectorAll('#periodButtons [data-preset]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        const bar = document.getElementById('customDateBar');
        if (p === 'custom') {
          bar.classList.add('open');
          const today = new Date().toISOString().slice(0, 10);
          const d14 = new Date(Date.now() - 13 * 86400000).toISOString().slice(0, 10);
          if (!document.getElementById('customStart').value) document.getElementById('customStart').value = d14;
          if (!document.getElementById('customEnd').value) document.getElementById('customEnd').value = today;
          return;
        }
        bar.classList.remove('open');
        state.preset = p;
        loadDashboard();
      });
    });

    document.getElementById('btnApplyCustom').addEventListener('click', () => {
      const s = document.getElementById('customStart').value;
      const e = document.getElementById('customEnd').value;
      if (!s || !e) return;
      state.preset = 'custom';
      state.customStart = s;
      state.customEnd = e;
      loadDashboard();
    });

    // Métrica do gráfico
    document.querySelectorAll('#chartMetricSwitch [data-metric]').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#chartMetricSwitch [data-metric]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        state.chartMetric = btn.dataset.metric;
        if (state.payload) renderDailyChart(state.payload);
      });
    });

    // Filtros de qualidade clicáveis no Radar
    document.querySelectorAll('[data-qfilter]').forEach(card => {
      card.addEventListener('click', () => {
        const f = card.dataset.qfilter;
        state.videoFilter = f;
        document.querySelectorAll('#videoFilterPills [data-vfilter]').forEach(p => {
          p.classList.toggle('active', p.dataset.vfilter === f);
        });
        if (state.payload) renderVideosSection(state.payload);
        document.getElementById('videosSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });

    document.getElementById('qLowShelfCard').addEventListener('click', () => {
      const sec = document.getElementById('channelsMatrixSection');
      if (sec && sec.style.display !== 'none') {
        state.channelSchedFilter = 'URGENT_2D';
        state.channelSortCol = 'sched';
        state.channelSortDir = 'asc';
        document.getElementById('channelSchedFilter').value = 'URGENT_2D';
        document.getElementById('channelSortSelect').value = 'sched_asc';
        if (state.payload) renderChannelsMatrix(state.payload);
        sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });

    // Filtro e ordenação da tabela de canais (Desktop & Mobile)
    document.getElementById('channelSchedFilter').addEventListener('change', (e) => {
      state.channelSchedFilter = e.target.value;
      if (state.payload) renderChannelsMatrix(state.payload);
    });

    document.getElementById('channelSortSelect').addEventListener('change', (e) => {
      const v = e.target.value;
      if (v === 'sched_asc') { state.channelSortCol = 'sched'; state.channelSortDir = 'asc'; }
      else if (v === 'sched_desc') { state.channelSortCol = 'sched'; state.channelSortDir = 'desc'; }
      else if (v === 'views_desc') { state.channelSortCol = 'views'; state.channelSortDir = 'desc'; }
      else if (v === 'ctr_desc') { state.channelSortCol = 'ctr'; state.channelSortDir = 'desc'; }
      else if (v === 'hours_desc') { state.channelSortCol = 'hours'; state.channelSortDir = 'desc'; }
      else if (v === 'subs_desc') { state.channelSortCol = 'subs'; state.channelSortDir = 'desc'; }
      else { state.channelSortCol = 'default'; state.channelSortDir = 'desc'; }
      if (state.payload) renderChannelsMatrix(state.payload);
    });

    document.querySelectorAll('#channelsTable th.th-sortable').forEach(th => {
      th.addEventListener('click', () => {
        const col = th.dataset.chSort;
        if (state.channelSortCol === col) {
          state.channelSortDir = state.channelSortDir === 'desc' ? 'asc' : 'desc';
        } else {
          state.channelSortCol = col;
          // Em 'sched' (Último Agendado) e 'name', o 1º clique já mostra urgentes/A-Z primeiro ('asc')
          state.channelSortDir = (col === 'sched' || col === 'name') ? 'asc' : 'desc';
        }
        const sel = document.getElementById('channelSortSelect');
        if (col === 'sched') sel.value = state.channelSortDir === 'asc' ? 'sched_asc' : 'sched_desc';
        else if (col === 'views' && state.channelSortDir === 'desc') sel.value = 'views_desc';
        else if (col === 'ctr' && state.channelSortDir === 'desc') sel.value = 'ctr_desc';
        else if (col === 'hours' && state.channelSortDir === 'desc') sel.value = 'hours_desc';
        else if (col === 'subs' && state.channelSortDir === 'desc') sel.value = 'subs_desc';
        if (state.payload) renderChannelsMatrix(state.payload);
      });
    });

    // Pills de filtro de vídeos
    document.querySelectorAll('#videoFilterPills [data-vfilter]').forEach(pill => {
      pill.addEventListener('click', () => {
        document.querySelectorAll('#videoFilterPills [data-vfilter]').forEach(p => p.classList.remove('active'));
        pill.classList.add('active');
        state.videoFilter = pill.dataset.vfilter;
        if (state.payload) renderVideosSection(state.payload);
      });
    });

    document.getElementById('videoSearchInput').addEventListener('input', (e) => {
      state.videoSearch = e.target.value;
      if (state.payload) renderVideosSection(state.payload);
    });

    document.getElementById('videoSortSelect').addEventListener('change', (e) => {
      state.videoSort = e.target.value;
      if (state.payload) renderVideosSection(state.payload);
    });

    // Delegação global para cliques em linhas de canal ou vídeo
    document.body.addEventListener('click', (e) => {
      const vidTrigger = e.target.closest('[data-open-video]');
      if (vidTrigger) {
        openVideoDrawer(vidTrigger.dataset.openVideo);
        return;
      }
      const chTrigger = e.target.closest('[data-select-channel]');
      if (chTrigger) {
        const slug = chTrigger.dataset.selectChannel;
        state.scopeValue = `ch:${slug}`;
        document.getElementById('channelSelect').value = `ch:${slug}`;
        window.scrollTo({ top: 0, behavior: 'smooth' });
        loadDashboard();
      }
    });

    document.getElementById('btnCloseDrawer').addEventListener('click', closeVideoDrawer);
    document.getElementById('drawerBackdrop').addEventListener('click', closeVideoDrawer);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeVideoDrawer();
    });

    document.getElementById('btnQuickSync').addEventListener('click', () => triggerSync('quick'));
    document.getElementById('btnStudioSync').addEventListener('click', () => triggerSync('studio'));
    const iaBtn = document.getElementById('btnIntegrityAudit');
    if (iaBtn) iaBtn.addEventListener('click', openIntegrityAuditDrawer);
  }

  // --- PWA SERVICE WORKER & HOME SCREEN INSTALL FLOW ---
  function isRunningStandalone() {
    return (
      window.matchMedia('(display-mode: standalone)').matches ||
      window.navigator.standalone === true
    );
  }

  function openPwaInstallGuide() {
    const ua = navigator.userAgent || '';
    const isIOS = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isInApp = /Telegram|Instagram|FBAN|FBAV|WhatsApp|Line/i.test(ua);
    const stepsEl = document.getElementById('pwaStepsContainer');

    let steps = [];
    if (isIOS) {
      if (isInApp) {
        steps.push(
          'Toque no ícone do <strong>Safari</strong> (bússola no canto inferior direito) para sair do navegador interno do Telegram/WhatsApp.'
        );
      }
      steps.push(
        'No <strong>Safari</strong>, toque no botão <strong>Compartilhar</strong> (quadrado com seta para cima na barra inferior — ou no menu <strong>&bull;&bull;&bull;</strong> no iOS 18+).'
      );
      steps.push(
        'Role a lista para baixo e toque em <strong>Adicionar à Tela de Início</strong>.'
      );
      steps.push(
        'Confirme em <strong>Adicionar</strong> no topo direito. O aplicativo <strong>Central</strong> abrirá em tela cheia como app nativo.'
      );
    } else {
      steps = [
        'No Chrome ou Edge, clique no ícone de <strong>Instalar Aplicativo</strong> no canto direito da barra de endereço (ou no menu <strong>&#8942; &rarr; Instalar Central de Canais</strong>).',
        'Confirme em <strong>Instalar</strong> para fixar na Área de Trabalho / Barra de Tarefas.',
      ];
    }

    stepsEl.innerHTML = steps
      .map(
        (txt, i) => `
        <div class="pwa-step">
          <span class="pwa-step-num">${i + 1}</span>
          <div class="pwa-step-txt">${txt}</div>
        </div>`
      )
      .join('');

    const modal = document.getElementById('pwaInstallBackdrop');
    modal.classList.add('open');
    modal.setAttribute('aria-hidden', 'false');
  }

  function closePwaInstallGuide() {
    const modal = document.getElementById('pwaInstallBackdrop');
    modal.classList.remove('open');
    modal.setAttribute('aria-hidden', 'true');
  }

  function initPwaSupport() {
    if ('serviceWorker' in navigator && (window.location.protocol === 'https:' || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
    }

    const installBtn = document.getElementById('btnInstallPwa');
    if (!isRunningStandalone() && installBtn) {
      installBtn.style.display = 'inline-flex';
    }

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      if (installBtn && !isRunningStandalone()) {
        installBtn.style.display = 'inline-flex';
      }
    });

    window.addEventListener('appinstalled', () => {
      deferredInstallPrompt = null;
      if (installBtn) installBtn.style.display = 'none';
    });

    const handleInstallClick = async () => {
      if (deferredInstallPrompt) {
        deferredInstallPrompt.prompt();
        const choice = await deferredInstallPrompt.userChoice.catch(() => null);
        if (choice && choice.outcome === 'accepted') {
          deferredInstallPrompt = null;
          if (installBtn) installBtn.style.display = 'none';
        }
        return;
      }
      openPwaInstallGuide();
    };

    if (installBtn) installBtn.addEventListener('click', handleInstallClick);
    const loginGuideBtn = document.getElementById('btnVaultInstallGuide');
    if (loginGuideBtn) loginGuideBtn.addEventListener('click', handleInstallClick);
    document.getElementById('btnClosePwaModal')?.addEventListener('click', closePwaInstallGuide);
    document.getElementById('btnOkPwaModal')?.addEventListener('click', closePwaInstallGuide);
    document.getElementById('pwaInstallBackdrop')?.addEventListener('click', (e) => {
      if (e.target.id === 'pwaInstallBackdrop') closePwaInstallGuide();
    });
  }

  // --- CLOUD VAULT AUTHENTICATION GATE ---
  function showVaultLockScreen(stampText = '') {
    document.body.classList.add('vault-locked');
    const authEl = document.getElementById('vaultAuthScreen');
    authEl.classList.add('open');
    if (stampText) {
      document.getElementById('vaultSyncStamp').textContent = `Cofre: ${stampText}`;
    }
  }

  function hideVaultLockScreen() {
    document.body.classList.remove('vault-locked');
    document.getElementById('vaultAuthScreen').classList.remove('open');
  }

  async function initCloudVaultBoot() {
    // Adapta controles do topo para modo Nuvem 24/7
    const qBtn = document.getElementById('btnQuickSync');
    if (qBtn) qBtn.style.display = 'none';
    const sLbl = document.getElementById('lblStudioSync');
    if (sLbl) sLbl.textContent = 'Atualizar';
    const sBtn = document.getElementById('btnStudioSync');
    if (sBtn) sBtn.title = 'Baixar snapshot criptografado mais recente da nuvem';
    const lockBtn = document.getElementById('btnLockVault');
    if (lockBtn) lockBtn.style.display = 'inline-flex';

    document.body.classList.add('vault-locked');

    // Toggle olho da senha
    const passInput = document.getElementById('vaultPass');
    document.getElementById('btnToggleVaultPass')?.addEventListener('click', () => {
      passInput.type = passInput.type === 'password' ? 'text' : 'password';
    });

    // Botão bloquear sessão
    lockBtn?.addEventListener('click', async () => {
      await window.CentralVault.clearSavedSession();
      document.getElementById('vaultPass').value = '';
      showVaultLockScreen(window.CentralVault.getVaultMeta()?.updated_at || '');
    });

    // Submissão de login
    document.getElementById('vaultLoginForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const user = document.getElementById('vaultUser').value;
      const pass = document.getElementById('vaultPass').value;
      const rem = document.getElementById('vaultRemember').checked;
      const errBox = document.getElementById('vaultErrorBox');
      const submitBtn = document.getElementById('btnVaultSubmit');
      const lblSubmit = document.getElementById('lblVaultSubmit');

      errBox.classList.remove('show');
      submitBtn.disabled = true;
      lblSubmit.textContent = 'Descriptografando...';

      try {
        await window.CentralVault.loginWithPassword(user, pass, rem);
        hideVaultLockScreen();
        await loadDashboard();
      } catch (err) {
        errBox.textContent = err.message || 'Falha na autenticação.';
        errBox.classList.add('show');
      } finally {
        submitBtn.disabled = false;
        lblSubmit.textContent = 'Desbloquear Painel';
      }
    });

    // Tenta restaurar sessão de 90 dias automaticamente
    try {
      const res = await window.CentralVault.tryAutoUnlock(false);
      if (res.unlocked) {
        hideVaultLockScreen();
        await loadDashboard();
      } else {
        showVaultLockScreen(res.updatedAt || '');
      }
    } catch (err) {
      showVaultLockScreen('');
      const errBox = document.getElementById('vaultErrorBox');
      errBox.textContent = err.message || 'Cofre ainda não sincronizado.';
      errBox.classList.add('show');
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    bindEvents();
    initPwaSupport();
    if (IS_CLOUD_VAULT && window.CentralVault) {
      initCloudVaultBoot();
    } else {
      loadDashboard();
    }
  });
})();

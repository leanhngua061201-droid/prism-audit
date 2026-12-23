(function () {
  const TOKEN = window.__PRISM_TOKEN__ || '';
  const BASELINE_STORAGE_KEY = 'prism_audit_baselines_v1';
  const CUSTOM_FP_STORAGE_KEY = 'prism_audit_custom_fp_gallery_v1';
  const I18N = window.PrismI18n || {
    t: (zh) => zh,
    isEn: () => false,
    checkTitle: (_s, f) => f,
    radarLabel: (k) => k,
  };

  const state = {
    depth: 'quick',
    activeJobId: null,
    activeStreamAbort: null,
    metaChecks: [],
    bundledFpGallery: [],
    lastProbeReport: null,
    lastSingleResult: null,
    lastArenaResult: null,
    lastImageResult: null,
    activePreviewBlobUrl: null,
    selectedProbeSlug: 'crypto-handshake',
    liveChecks: new Map(),
    candidates: [
      { label: '官方/参照站 A', baseUrl: '', apiKey: '', model: 'claude-sonnet-4-6', dialect: 'auto' },
      { label: '待测中转站 B', baseUrl: '', apiKey: '', model: 'claude-sonnet-4-6', dialect: 'auto' },
    ],
  };

  const $ = (id) => document.getElementById(id);

  function escapeHtml(raw) {
    return String(raw ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  async function apiFetch(url, opts = {}) {
    const headers = Object.assign(
      { 'Content-Type': 'application/json', 'X-Prism-Token': TOKEN },
      opts.headers || {},
    );
    const res = await fetch(url, Object.assign({}, opts, { headers }));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function getSelectedContextLengths() {
    const boxes = document.querySelectorAll('#ctxTierRow input[type="checkbox"]:checked');
    const vals = [...boxes].map((b) => Number(b.value)).filter(Boolean);
    return vals.length > 0 ? vals : [32000];
  }

  function refreshBudgetReadout() {
    if (state.depth === 'quick') {
      $('budgetReadout').textContent = '~7K – 12K tokens';
      return;
    }
    const sum = getSelectedContextLengths().reduce((a, b) => a + b, 0);
    const lo = Math.round((24000 + sum) / 1000);
    const hi = Math.round((36000 + sum * 1.15) / 1000);
    $('budgetReadout').textContent = `~${lo}K – ${hi}K tokens`;
  }

  function renderRadarSvg(radar) {
    const svg = $('cobaltRadarSvg');
    const cx = 180;
    const cy = 160;
    const R = 108;
    const axes = [
      { key: 'protocol', label: I18N.radarLabel('protocol') },
      { key: 'tokenizer', label: I18N.radarLabel('tokenizer') },
      { key: 'reasoning', label: I18N.radarLabel('reasoning') },
      { key: 'effort', label: I18N.radarLabel('effort') },
      { key: 'context', label: I18N.radarLabel('context') },
      { key: 'telemetry', label: I18N.radarLabel('telemetry') },
    ];

    const pointAt = (idx, pct) => {
      const a = -Math.PI / 2 + (idx * Math.PI * 2) / 6;
      const r = (R * Math.max(0, Math.min(100, pct))) / 100;
      return [cx + Math.cos(a) * r, cy + Math.sin(a) * r];
    };

    const rings = [25, 50, 75, 100]
      .map((pct) => {
        const pts = axes.map((_, i) => pointAt(i, pct).map((n) => n.toFixed(1)).join(',')).join(' ');
        return `<polygon points="${pts}" fill="none" stroke="var(--hairline)" stroke-width="1" />`;
      })
      .join('');

    const spokes = axes
      .map((_, i) => {
        const [x, y] = pointAt(i, 100);
        return `<line x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="var(--hairline)" stroke-width="1" />`;
      })
      .join('');

    const dataPts = axes
      .map((ax, i) => {
        const raw = radar ? radar[ax.key] : null;
        return pointAt(i, typeof raw === 'number' ? raw : 0).map((n) => n.toFixed(1)).join(',');
      })
      .join(' ');

    const dots = axes
      .map((ax, i) => {
        const raw = radar ? radar[ax.key] : null;
        const measured = typeof raw === 'number';
        const [x, y] = pointAt(i, measured ? raw : 0);
        if (measured) {
          return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4" fill="#2563eb" stroke="#fff" stroke-width="1.5" />`;
        }
        return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.5" fill="var(--surface-card, #fff)" stroke="var(--ink-muted, #94a3b8)" stroke-width="1.5" stroke-dasharray="2 1" />`;
      })
      .join('');

    const labels = axes
      .map((ax, i) => {
        const raw = radar ? radar[ax.key] : undefined;
        const val =
          !radar ? '--' : typeof raw === 'number' ? String(raw) : I18N.t('未测', 'N/A');
        const fill = radar && typeof raw !== 'number' ? 'var(--ink-muted)' : 'var(--ink-secondary)';
        const [x, y] = pointAt(i, 124);
        return `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="middle" dominant-baseline="middle" fill="${fill}" font-size="11.5" font-weight="600">${ax.label} ${val}</text>`;
      })
      .join('');

    svg.innerHTML = `
      <defs>
        <radialGradient id="radarCobaltFill" cx="50%" cy="50%" r="55%">
          <stop offset="0%" stop-color="#3b82f6" stop-opacity="0.42" />
          <stop offset="100%" stop-color="#1d4ed8" stop-opacity="0.14" />
        </radialGradient>
      </defs>
      ${rings}
      ${spokes}
      <polygon points="${dataPts}" fill="url(#radarCobaltFill)" stroke="#2563eb" stroke-width="2.4" stroke-linejoin="round" />
      ${dots}
      ${labels}
    `;
  }

  function renderCheckList() {
    const list = $('checksList');
    const expectedSlugs =
      state.depth === 'deep'
        ? state.metaChecks.map((c) => c.slug)
        : ['crypto-handshake', 'optical-captcha', 'codec-ratio', 'logic-forge', 'audit-review', 'temporal-horizon'];

    const doneCount = [...state.liveChecks.values()].filter((c) => c.outcome && c.outcome !== 'running').length;
    $('checksCounter').textContent = `${doneCount} / ${expectedSlugs.length}`;

    list.innerHTML = expectedSlugs
      .map((slug) => {
        const meta = state.metaChecks.find((m) => m.slug === slug) || { slug, title: slug };
        const rec = state.liveChecks.get(slug);
        const status = rec ? rec.outcome : 'idle';
        const summary = rec ? rec.summary : I18N.t('待执行', 'Pending');
        const scoreTxt = rec && typeof rec.score === 'number' ? String(rec.score) : '--';
        const vetoHtml = status === 'veto' ? `<span class="veto-pill">${I18N.t('硬否决', 'HARD VETO')}</span>` : '';
        const dispTitle = I18N.checkTitle(slug, meta.title);
        return `
          <div class="check-row" data-slug="${escapeHtml(slug)}">
            <span class="status-dot ${escapeHtml(status)}"></span>
            <div class="check-info">
              <div class="check-title">${escapeHtml(dispTitle)} ${vetoHtml}</div>
              <div class="check-summary">${escapeHtml(summary)}</div>
            </div>
            <span class="check-score ${escapeHtml(status)}">${escapeHtml(scoreTxt)}</span>
          </div>
        `;
      })
      .join('');

    list.querySelectorAll('.check-row').forEach((row) => {
      row.addEventListener('click', () => {
        const slug = row.getAttribute('data-slug');
        const rec = state.liveChecks.get(slug);
        if (rec && rec.evidence) openEvidenceDrawer(rec);
      });
    });
  }

  function openEvidenceDrawer(check) {
    $('drawerSlug').textContent = `${check.slug} · ${check.durationMs}ms · ${check.tokensUsed} tok`;
    $('drawerTitle').textContent = `${check.title} (${check.score}/100)`;

    const blocks = [];
    if (check.metrics && check.metrics.previewPngDataUrl) {
      blocks.push(
        `<div><div class="ev-label" style="margin-bottom:6px">实时绘制 440×200 象限看图原件</div><img class="captcha-preview" src="${check.metrics.previewPngDataUrl}" alt="动态验证码原图" /></div>`,
      );
    }
    for (const ev of check.evidence || []) {
      blocks.push(`
        <div class="ev-item ${escapeHtml(ev.severity || 'info')}">
          <div class="ev-label">${escapeHtml(ev.label)}</div>
          <div class="ev-detail">${escapeHtml(ev.detail)}</div>
        </div>
      `);
    }
    const cleanMetrics = Object.assign({}, check.metrics || {});
    delete cleanMetrics.previewPngDataUrl;
    blocks.push(`<div><div class="ev-label" style="margin-bottom:4px">结构化指标快照</div><pre class="raw-pre">${escapeHtml(JSON.stringify(cleanMetrics, null, 2))}</pre></div>`);

    $('drawerBody').innerHTML = blocks.join('');
    $('drawerBackdrop').classList.remove('hidden');
  }

  function applySingleResult(result) {
    state.lastSingleResult = result;
    const v = result.verdict;
    const orb = $('railGradeOrb');
    orb.textContent = v.trustGrade;
    orb.className = `grade-orb g-${v.trustGrade}`;
    $('railTrustScore').textContent = `${v.trustScore} / 100`;
    $('railUsabilityScore').textContent = `${v.usabilityScore} / 100`;
    $('railOrigin').textContent = v.inferredOrigin;
    $('btnPinBaseline').disabled = false;
    $('btnExportMenu').disabled = false;

    const badge = $('verdictBadge');
    badge.textContent = `GRADE ${v.trustGrade}`;
    badge.className = `verdict-badge grade-${v.trustGrade}`;
    $('verdictHeadline').textContent = v.headline;
    $('verdictSub').textContent = `目标 ${result.targetMeta.host} · ${result.targetMeta.model} (${result.targetMeta.dialect})${result.targetMeta.isPrivateNetwork ? ' · 局域网/本地端点' : ''}`;
    $('usabilityTag').textContent = `${v.usabilityLabel} (${v.usabilityScore})`;
    $('exportBar').classList.remove('hidden');

    for (const c of result.checks) {
      state.liveChecks.set(c.slug, c);
    }
    renderCheckList();
    renderRadarSvg(v.radar);

    const codec = result.checks.find((c) => c.slug === 'codec-ratio')?.metrics || {};
    const tele = result.checks.find((c) => c.slug === 'cohort-telemetry')?.metrics || {};
    const eff = result.checks.find((c) => c.slug === 'effort-ladder')?.metrics || {};
    const cache = result.checks.find((c) => c.slug === 'cache-endurance')?.metrics || {};

    $('kpiSlope').textContent =
      codec.zhBpc != null ? `${codec.zhBpc} / ${codec.codeBpc ?? '-'}` : '未返回 usage';
    $('kpiSpeed').textContent =
      tele.ttftMs != null ? `${tele.ttftMs}ms · ${tele.tps ?? '-'} tok/s` : '快检未含测速';
    $('kpiEffortCache').textContent =
      eff.tokenScale != null || cache.avgWarmHitPct != null
        ? `${eff.tokenScale ?? '-'}× · 缓存 ${cache.avgWarmHitPct ?? '-'}%`
        : '全维深测可见';
    $('kpiCost').textContent = `${result.totalTokens.toLocaleString()} tok · ${(result.durationMs / 1000).toFixed(1)}s`;
  }

  function setRunningUi(running, statusText) {
    $('btnStartAudit').classList.toggle('hidden', running);
    $('btnAbortAudit').classList.toggle('hidden', !running);
    if ($('btnQuickFingerprint')) $('btnQuickFingerprint').disabled = running;
    const chip = $('topProgressChip');
    chip.classList.toggle('hidden', !running);
    if (statusText) {
      chip.textContent = statusText;
      $('liveStatusText').textContent = statusText;
    }
  }

  /**
   * Authenticated fetch-based SSE reader sending X-Prism-Token in headers (never in URL).
   * Distinguishes transient network drops from terminal job events, resumes via Last-Event-ID,
   * falls back to job snapshot if cursor expired, and NEVER re-submits paid POST /v1/audits.
   */
  function attachEventStream(jobId, handlers) {
    if (state.activeStreamAbort) {
      state.activeStreamAbort.abort();
      state.activeStreamAbort = null;
    }
    const ctrl = new AbortController();
    state.activeStreamAbort = ctrl;
    state.activeJobId = jobId;

    let lastSeq = 0;
    let finished = false;
    let reconnects = 0;

    const cleanup = () => {
      finished = true;
      if (state.activeStreamAbort === ctrl) state.activeStreamAbort = null;
      if (state.activeJobId === jobId) state.activeJobId = null;
    };

    const fetchSnapshot = async () => {
      try {
        const snap = await apiFetch(`/v1/audits/${jobId}`, { method: 'GET' });
        if (snap.state === 'completed' && snap.result) {
          cleanup();
          handlers.completed?.({ result: snap.result });
          return true;
        }
        if (snap.state === 'aborted') {
          cleanup();
          handlers.aborted?.({ reason: '任务已中止' });
          return true;
        }
        if (snap.state === 'failed') {
          cleanup();
          handlers.error?.({ message: snap.error || '任务执行失败' });
          return true;
        }
      } catch {
        // ignore snapshot failure
      }
      return false;
    };

    const pump = async () => {
      while (!finished && !ctrl.signal.aborted) {
        try {
          const hdrs = { 'X-Prism-Token': TOKEN };
          if (lastSeq > 0) hdrs['Last-Event-ID'] = String(lastSeq);
          const res = await fetch(`/v1/audits/${jobId}/events`, { headers: hdrs, signal: ctrl.signal });
          if (!res.ok || !res.body) {
            throw new Error(`事件流连接失败 (HTTP ${res.status})`);
          }
          reconnects = 0;
          const reader = res.body.getReader();
          const decoder = new TextDecoder('utf-8');
          let buffer = '';

          while (!finished) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let sep = buffer.indexOf('\n\n');
            while (sep >= 0) {
              const block = buffer.slice(0, sep);
              buffer = buffer.slice(sep + 2);
              let evType = 'message';
              let dataStr = '';
              for (const rawLine of block.split('\n')) {
                const line = rawLine.replace(/\r$/, '');
                if (line.startsWith('id:')) {
                  const parsedId = Number(line.slice(3).trim());
                  if (Number.isFinite(parsedId) && parsedId > lastSeq) lastSeq = parsedId;
                } else if (line.startsWith('event:')) {
                  evType = line.slice(6).trim();
                } else if (line.startsWith('data:')) {
                  dataStr += line.slice(5).trim();
                }
              }
              if (evType === 'cursor_expired') {
                const resolved = await fetchSnapshot();
                if (resolved) return;
              } else if (dataStr) {
                const envelope = JSON.parse(dataStr);
                if (typeof envelope.seq === 'number' && envelope.seq > lastSeq) lastSeq = envelope.seq;
                handlers[evType]?.(envelope.data);
                if (evType === 'completed' || evType === 'aborted' || evType === 'error') {
                  cleanup();
                  return;
                }
              }
              sep = buffer.indexOf('\n\n');
            }
          }
          // Stream closed without terminal event: verify snapshot before reconnecting
          if (!finished && !(await fetchSnapshot())) {
            reconnects++;
            if (reconnects > 3) {
              cleanup();
              handlers.error?.({ message: '与本地取证服务的实时事件流断开' });
              return;
            }
            await new Promise((r) => setTimeout(r, 400 * reconnects));
          }
        } catch (err) {
          if (ctrl.signal.aborted || finished) return;
          if (await fetchSnapshot()) return;
          reconnects++;
          if (reconnects > 3) {
            cleanup();
            handlers.error?.({ message: err instanceof Error ? err.message : '与本地取证服务断线' });
            return;
          }
          await new Promise((r) => setTimeout(r, 400 * reconnects));
        }
      }
    };

    void pump();
  }

  function readPrimaryTarget() {
    return {
      baseUrl: $('inpBaseUrl').value.trim(),
      apiKey: $('inpApiKey').value.trim(),
      model: $('inpModel').value.trim(),
      dialect: $('selDialect').value,
    };
  }

  async function startSingleAudit() {
    const target = readPrimaryTarget();
    if (!target.baseUrl || !target.apiKey || !target.model) {
      alert('请先在左侧填写接口地址、API Key 和声明模型');
      return;
    }
    switchTab('audit');
    state.liveChecks.clear();
    renderCheckList();
    renderRadarSvg(null);
    setRunningUi(true, '正在初始化全维取证...');

    try {
      const resp = await apiFetch('/v1/audits', {
        method: 'POST',
        body: JSON.stringify({
          mode: 'single',
          depth: state.depth,
          target,
          contextLengths: getSelectedContextLengths(),
        }),
      });

      attachEventStream(resp.jobId, {
        step: (d) => {
          state.liveChecks.set(d.slug, { slug: d.slug, title: d.title, outcome: 'running', summary: '取证执行中...' });
          renderCheckList();
          setRunningUi(true, `[${d.index + 1}/${d.total}] ${d.title}`);
        },
        progress: (d) => {
          const cur = state.liveChecks.get(d.slug);
          if (cur && cur.outcome === 'running') {
            cur.summary = d.detail;
            renderCheckList();
          }
          $('topProgressChip').textContent = d.detail;
        },
        check_done: (d) => {
          state.liveChecks.set(d.check.slug, d.check);
          renderCheckList();
        },
        completed: (d) => {
          setRunningUi(false, '取证完成 · 本地 127.0.0.1 隔离监听');
          applySingleResult(d.result);
        },
        aborted: (d) => {
          setRunningUi(false, d.reason || '任务已中止');
        },
        error: (d) => {
          setRunningUi(false, `异常: ${d.message}`);
          alert(`取证失败：${d.message}`);
        },
      });
    } catch (err) {
      setRunningUi(false, '启动失败');
      alert(err.message);
    }
  }

  async function abortActiveJob() {
    if (!state.activeJobId) return;
    try {
      await apiFetch(`/v1/audits/${state.activeJobId}`, { method: 'DELETE' });
    } catch {
      // ignore
    }
  }

  // Tab 2: Multi-Site Arena
  function renderArenaCandidates() {
    const wrap = $('arenaCandidates');
    wrap.innerHTML = state.candidates
      .map(
        (c, idx) => `
      <div class="cand-card" data-idx="${idx}">
        <div class="cand-head">
          <span>${I18N.t(`渠道 #${idx + 1}`, `Relay #${idx + 1}`)}</span>
          ${state.candidates.length > 2 ? `<button type="button" class="link-mini rm-cand" data-idx="${idx}" style="color:var(--bad-fg)">${I18N.t('移除', 'Remove')}</button>` : ''}
        </div>
        <input class="c-label" placeholder="${I18N.t('备注名 (如 官方直连 / 中转站A)', 'Label (e.g. Official / Relay-A)')}" value="${escapeHtml(c.label)}" />
        <input class="c-url" placeholder="https://api.example.com/v1" value="${escapeHtml(c.baseUrl)}" />
        <input class="c-key" type="password" placeholder="${I18N.t('API Key (仅存内存)', 'API Key (RAM only)')}" value="${escapeHtml(c.apiKey)}" />
        <div class="field-row">
          <input class="c-model flex-2" placeholder="${I18N.t('模型名', 'Model ID')}" value="${escapeHtml(c.model)}" />
          <select class="c-dialect flex-1">
            <option value="auto" ${c.dialect === 'auto' ? 'selected' : ''}>${I18N.t('自动', 'Auto')}</option>
            <option value="openai-chat" ${c.dialect === 'openai-chat' ? 'selected' : ''}>Chat</option>
            <option value="openai-responses" ${c.dialect === 'openai-responses' ? 'selected' : ''}>Responses</option>
            <option value="anthropic" ${c.dialect === 'anthropic' ? 'selected' : ''}>Anthropic</option>
            <option value="gemini" ${c.dialect === 'gemini' ? 'selected' : ''}>Gemini</option>
          </select>
        </div>
      </div>
    `,
      )
      .join('');

    wrap.querySelectorAll('.cand-card').forEach((card) => {
      const idx = Number(card.getAttribute('data-idx'));
      card.querySelector('.c-label').addEventListener('input', (e) => (state.candidates[idx].label = e.target.value));
      card.querySelector('.c-url').addEventListener('input', (e) => (state.candidates[idx].baseUrl = e.target.value));
      card.querySelector('.c-key').addEventListener('input', (e) => (state.candidates[idx].apiKey = e.target.value));
      card.querySelector('.c-model').addEventListener('input', (e) => (state.candidates[idx].model = e.target.value));
      card.querySelector('.c-dialect').addEventListener('change', (e) => (state.candidates[idx].dialect = e.target.value));
    });
    wrap.querySelectorAll('.rm-cand').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.candidates.splice(Number(btn.getAttribute('data-idx')), 1);
        renderArenaCandidates();
      });
    });
  }

  async function runArenaCompare() {
    for (const c of state.candidates) {
      if (!c.baseUrl.trim() || !c.apiKey.trim() || !c.model.trim()) {
        alert('请完整填写所有对比渠道的接口地址、API Key 和模型名');
        return;
      }
    }
    setRunningUi(true, '正在启动多站同种子并行横评...');
    try {
      const resp = await apiFetch('/v1/audits', {
        method: 'POST',
        body: JSON.stringify({ mode: 'arena', candidates: state.candidates }),
      });
      attachEventStream(resp.jobId, {
        progress: (d) => setRunningUi(true, d.detail || '并行取证中...'),
        completed: (d) => {
          setRunningUi(false, '多站横评与 DNA 矩阵完成');
          renderArenaResult(d.result);
        },
        aborted: () => setRunningUi(false, '横评已中止'),
        error: (d) => {
          setRunningUi(false, '横评异常');
          alert(`横评失败：${d.message}`);
        },
      });
    } catch (err) {
      setRunningUi(false, '启动失败');
      alert(err.message);
    }
  }

  function renderArenaResult(result) {
    state.lastArenaResult = result;
    $('arenaResults').classList.remove('hidden');
    $('btnArenaExportPng').classList.remove('hidden');

    const tbl = $('arenaScoreTable');
    tbl.innerHTML = `
      <thead>
        <tr><th>渠道</th><th>等级</th><th>信任/适配</th><th>中文斜率</th><th>TTFT / TPS</th></tr>
      </thead>
      <tbody>
        ${result.candidates
          .map(
            (c) => `
          <tr>
            <td><strong>${escapeHtml(c.label)}</strong><div style="font-size:11px;color:var(--ink-muted)">${escapeHtml(c.model)}</div></td>
            <td><span class="verdict-badge grade-${escapeHtml(c.trustGrade)}" style="padding:2px 8px;font-size:12px">${escapeHtml(c.trustGrade)}</span></td>
            <td>${c.trustScore} / ${c.usabilityScore}</td>
            <td>${c.zhBpc ?? '-'}</td>
            <td>${c.ttftMs ?? '-'}ms / ${c.tps ?? '-'}</td>
          </tr>
        `,
          )
          .join('')}
      </tbody>
    `;

    const verdictText = { homologous: '同源高度一致', ambiguous: '区间待定', heterologous: '异源/疑似换核' };
    $('dnaMatrixContainer').innerHTML = result.similarityMatrix
      .map(
        (p) => `
      <div class="dna-pair">
        <div>
          <strong>${escapeHtml(p.leftLabel)} ↔ ${escapeHtml(p.rightLabel)}</strong>
          <div style="font-size:11px;color:var(--ink-muted)">算法：${escapeHtml(p.method)} · JSD=${p.jsdDistance}</div>
        </div>
        <span class="dna-pill ${escapeHtml(p.verdict)}">${p.hellingerSim}% · ${verdictText[p.verdict] || p.verdict}</span>
      </div>
    `,
      )
      .join('');
  }

  // Tab 3: Sanitized Baseline Library (localStorage, zero keys/URLs)
  function loadBaselines() {
    try {
      const raw = localStorage.getItem(BASELINE_STORAGE_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }

  function saveBaselines(items) {
    localStorage.setItem(BASELINE_STORAGE_KEY, JSON.stringify(items));
  }

  function renderBaselines() {
    const items = loadBaselines();
    const wrap = $('baselineList');
    if (items.length === 0) {
      wrap.innerHTML = `<div class="card-panel"><p class="muted-desc">${I18N.t('暂无已保存基线。完成一次官方直连单站验真后，点击左侧「存入基线库」即可记录纯脱敏统计指纹。', 'No saved baselines yet. Complete an audit against an official endpoint and click "Pin Baseline" to record a sanitized statistical fingerprint.')}</p></div>`;
      return;
    }
    wrap.innerHTML = items
      .map(
        (b, idx) => `
      <div class="base-card">
        <div class="cand-head">
          <span>${escapeHtml(b.label)}</span>
          <span class="verdict-badge grade-${escapeHtml(b.trustGrade)}" style="padding:2px 7px;font-size:11px">${escapeHtml(b.trustGrade)}</span>
        </div>
        <div style="font-size:12px;color:var(--ink-secondary)">模型：${escapeHtml(b.model)} (${escapeHtml(b.dialect)})</div>
        <div style="font-size:12px;color:var(--ink-muted)">词表斜率 zh=${b.zhBpc ?? '-'} / code=${b.codeBpc ?? '-'} · TTFT=${b.ttftMs ?? '-'}ms</div>
        <div class="head-actions" style="margin-top:4px">
          <button type="button" class="chip-btn btn-diff-base" data-idx="${idx}">与当前结果比对</button>
          <button type="button" class="chip-btn btn-del-base" data-idx="${idx}">删除</button>
        </div>
      </div>
    `,
      )
      .join('');

    wrap.querySelectorAll('.btn-del-base').forEach((btn) => {
      btn.addEventListener('click', () => {
        const list = loadBaselines();
        list.splice(Number(btn.getAttribute('data-idx')), 1);
        saveBaselines(list);
        renderBaselines();
      });
    });
    wrap.querySelectorAll('.btn-diff-base').forEach((btn) => {
      btn.addEventListener('click', () => {
        const base = loadBaselines()[Number(btn.getAttribute('data-idx'))];
        if (!state.lastSingleResult) {
          alert('请先完成一次当前站点的单站验真再执行基线比对');
          return;
        }
        const cur = state.lastSingleResult.baselineFingerprint;
        const zhDelta =
          cur.zhBpc != null && base.zhBpc != null ? (cur.zhBpc - base.zhBpc).toFixed(3) : '无法计算';
        const banner = $('baselineDiffBanner');
        banner.classList.remove('hidden');
        banner.innerHTML = `<strong>基线比对 (${escapeHtml(cur.model)} vs ${escapeHtml(base.label)})</strong>：中文词表斜率差值 = <strong>${escapeHtml(zhDelta)}</strong>（当前 ${cur.zhBpc ?? '-'} vs 基线 ${base.zhBpc ?? '-'}）· 干活适配度 ${cur.usabilityScore} vs ${base.usabilityScore}`;
      });
    });
  }

  // Expose clean shared bridge for modular web/image-studio.js
  window.PrismBridge = {
    TOKEN,
    escapeHtml,
    apiFetch,
    readPrimaryTarget,
    attachEventStream,
    setRunningUi,
    switchTab,
    openEvidenceDrawer,
  };

  // Tab 4: Single Probe Precision Lab
  function renderProbePicker() {
    const wrap = $('probePicker');
    wrap.innerHTML = state.metaChecks
      .map(
        (c) => `
      <div class="probe-tile ${c.slug === state.selectedProbeSlug ? 'selected' : ''}" data-slug="${escapeHtml(c.slug)}">
        <div class="probe-tile-slug">${escapeHtml(c.slug)}</div>
        <div class="probe-tile-title">${escapeHtml(I18N.checkTitle(c.slug, c.title))}</div>
      </div>
    `,
      )
      .join('');
    wrap.querySelectorAll('.probe-tile').forEach((tile) => {
      tile.addEventListener('click', () => {
        state.selectedProbeSlug = tile.getAttribute('data-slug');
        renderProbePicker();
      });
    });
  }

  // Client-side One-Token JSD gallery merger (zero POST body bloat, supports 166+ Zenodo & custom official captures)
  const FP_ALIAS_MAP = {
    'random-number-1-100': 'num100-random',
    'random-number-1-10': 'num10-random',
    'favorite-number': 'num-favorite',
    'random-color': 'color-random',
    'random-animal': 'animal-random',
    'random-city': 'city-random',
    'coin-flip': 'coin-flip',
    'random-letter': 'letter-random',
  };
  const FP_VARIANT_GUARDS = new Set([
    'mini', 'nano', 'micro', 'flash', 'lite', 'pro', 'ultra', 'opus', 'sonnet', 'haiku',
    'r1', 'r2', 'v2', 'v3', 'v4', 'coder', 'reasoner', 'thinking', 'air', 'turbo', 'max',
    'small', 'medium', 'large', 'preview',
  ]);

  function loadCustomFpGallery() {
    try {
      const raw = localStorage.getItem(CUSTOM_FP_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveCustomFpGallery(list) {
    localStorage.setItem(CUSTOM_FP_STORAGE_KEY, JSON.stringify(list.slice(0, 300)));
    refreshFpGalleryBadge();
  }

  function getMergedFpGallery() {
    const map = new Map();
    for (const m of state.bundledFpGallery) map.set(m.model.toLowerCase(), m);
    for (const m of loadCustomFpGallery()) map.set(m.model.toLowerCase(), m);
    return [...map.values()];
  }

  function refreshFpGalleryBadge() {
    const badge = $('fpGalleryBadge');
    if (!badge) return;
    const bundled = state.bundledFpGallery.length;
    const custom = loadCustomFpGallery().length;
    badge.textContent = I18N.t(
      `指纹参考库：内置 ${bundled} + 本地自定义 ${custom} 款`,
      `Gallery: ${bundled} bundled + ${custom} custom models`,
    );
  }

  function jsdBase2(countsA, countsB) {
    const sumA = Object.values(countsA || {}).reduce((a, b) => a + b, 0);
    const sumB = Object.values(countsB || {}).reduce((a, b) => a + b, 0);
    if (sumA <= 0 || sumB <= 0) return 1;
    const keys = new Set([...Object.keys(countsA), ...Object.keys(countsB)]);
    let klA = 0;
    let klB = 0;
    for (const k of keys) {
      const pa = (countsA[k] || 0) / sumA;
      const pb = (countsB[k] || 0) / sumB;
      const m = 0.5 * (pa + pb);
      if (pa > 0 && m > 0) klA += pa * Math.log2(pa / m);
      if (pb > 0 && m > 0) klB += pb * Math.log2(pb / m);
    }
    return Math.max(0, Math.min(1, 0.5 * (klA + klB)));
  }

  function normFpModelCore(raw) {
    const noProv = String(raw || '').trim().toLowerCase().replace(/^[a-z0-9_.-]+\//, '');
    const stripped = noProv
      .replace(/:[a-z0-9_-]+$/i, '')
      .replace(/-(?:20\d{2}-?\d{2}-?\d{2}|2[456]\d{2})$/, '')
      .replace(/(\d)\.(\d)/g, '$1-$2')
      .replace(/[_\s]+/g, '-');
    const toks = stripped.split('-').filter(Boolean);
    const vars = toks.filter((t) => FP_VARIANT_GUARDS.has(t)).sort().join('|');
    const compact = toks.filter((t) => t !== 'instruct' && t !== 'latest').join('-');
    return { core: stripped, vars, compact };
  }

  function matchDeclaredInGallery(declared, gallery) {
    const lo = String(declared || '').trim().toLowerCase();
    const exact = gallery.find((g) => g.model.toLowerCase() === lo);
    if (exact) return exact;
    const t = normFpModelCore(declared);
    for (const g of gallery) {
      const c = normFpModelCore(g.model);
      if (c.vars === t.vars && (c.core === t.core || c.compact === t.compact)) return g;
    }
    const pref = gallery.filter((g) => {
      const c = normFpModelCore(g.model);
      return c.vars === t.vars && (c.compact.startsWith(`${t.compact}-`) || t.compact.startsWith(`${c.compact}-`));
    });
    return pref.length === 1 ? pref[0] : null;
  }

  function renderProbeReport(c) {
    state.lastProbeReport = c;
    const evHtml = (c.evidence || [])
      .map(
        (ev) => `
      <div class="ev-item ${escapeHtml(ev.severity)}">
        <div class="ev-label">${escapeHtml(ev.label)}</div>
        <div class="ev-detail">${escapeHtml(ev.detail)}</div>
      </div>
    `,
      )
      .join('');
    const imgHtml =
      c.metrics && c.metrics.previewPngDataUrl
        ? `<img class="captcha-preview" style="margin:10px 0" src="${c.metrics.previewPngDataUrl}" alt="视觉原图" />`
        : '';

    let fpCardHtml = '';
    if (c.slug === 'token-fingerprint' && c.metrics && c.metrics.liveCells) {
      const liveCells = c.metrics.liveCells;
      const declaredModel = String(c.metrics.declaredModel || '');
      const mergedGallery = getMergedFpGallery();
      const declaredRef = matchDeclaredInGallery(declaredModel, mergedGallery);

      // Recompute Top-5 locally across bundled + custom/Zenodo 166+ references
      const ranked = [];
      for (const ref of mergedGallery) {
        let jsdSum = 0;
        let shared = 0;
        for (const [cid, lc] of Object.entries(liveCells)) {
          const rc = ref.cells && ref.cells[cid];
          if (!lc || lc.n < 10 || !rc || rc.n < 10) continue;
          jsdSum += jsdBase2(lc.counts, rc.counts);
          shared++;
        }
        if (shared >= 3) {
          ranked.push({
            model: ref.model,
            family: ref.family || 'other',
            meanJsd: Number((jsdSum / shared).toFixed(4)),
            sharedCells: shared,
            isDeclared: declaredRef ? ref.model === declaredRef.model : false,
          });
        }
      }
      ranked.sort((a, b) => a.meanJsd - b.meanJsd);
      const top5 = ranked.slice(0, 5);
      const decMatch = declaredRef ? ranked.find((r) => r.model === declaredRef.model) : null;
      const noiseFloor = typeof c.metrics.selfNoiseJsd === 'number' ? c.metrics.selfNoiseJsd : 0.14;
      const matchLim = Math.max(0.28, Number((noiseFloor + 0.08).toFixed(4)));
      const ambigLim = Math.max(0.38, Number((noiseFloor + 0.16).toFixed(4)));

      let verdictCode = c.metrics.verdict || 'UNCATALOGED';
      let displayJsd = c.metrics.meanJsdToDeclared;
      if (decMatch) {
        displayJsd = decMatch.meanJsd;
        verdictCode = decMatch.meanJsd <= matchLim ? 'MATCH' : decMatch.meanJsd <= ambigLim ? 'AMBIGUOUS' : 'MISMATCH';
      } else if (c.metrics.validCells >= 3) {
        verdictCode = 'UNCATALOGED';
      }

      const rowsHtml = top5
        .map((m, idx) => {
          const simPct = Math.max(4, Math.round((1 - Math.min(1, m.meanJsd)) * 100));
          return `
            <div class="fp-match-row">
              <strong>#${idx + 1}</strong>
              <div>
                <strong>${escapeHtml(m.model)}</strong>
                <span class="fp-family-tag">${escapeHtml(m.family)}</span>
                ${m.isDeclared ? `<span class="fp-family-tag" style="background:rgba(16,185,129,0.16);color:#059669">${I18N.t('声称模型', 'Declared')}</span>` : ''}
              </div>
              <div class="fp-bar-track"><div class="fp-bar-fill ${m.isDeclared ? 'is-declared' : ''}" style="width:${simPct}%"></div></div>
              <span style="text-align:right;font-variant-numeric:tabular-nums">JSD ${m.meanJsd}</span>
            </div>
          `;
        })
        .join('');

      fpCardHtml = `
        <div class="fp-summary-card">
          <div class="fp-summary-top">
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
              <span class="fp-verdict-pill v-${escapeHtml(verdictCode)}">${escapeHtml(verdictCode)}</span>
              <span style="font-size:12.5px;color:var(--ink-secondary)">
                ${I18N.t('库容量', 'Gallery')}: <strong>${mergedGallery.length}</strong> ·
                ${I18N.t('声称模型 JSD', 'Declared JSD')}: <strong>${displayJsd ?? 'N/A'}</strong> ·
                Split-Half: <strong>${c.metrics.selfNoiseJsd ?? '-'}</strong>
              </span>
            </div>
            <button type="button" class="chip-btn primary-chip" id="btnSaveCurrentFpRef">${I18N.t('📌 将本次结果存为官方参考指纹', '📌 Save as Official Reference')}</button>
          </div>
          <div class="fp-match-list">${rowsHtml || `<p class="muted-desc">${I18N.t('有效采样不足或库为空', 'Insufficient valid cells or empty gallery')}</p>`}</div>
        </div>
      `;
    }

    $('probeOutput').innerHTML = `
      <div class="panel-head">
        <h3>${escapeHtml(I18N.checkTitle(c.slug, c.title))} · ${escapeHtml(c.outcome.toUpperCase())} (${c.score}/100)</h3>
        <span class="muted-tag">${c.durationMs}ms · ${c.tokensUsed} tok</span>
      </div>
      <p style="margin:0 0 10px;font-size:13px">${escapeHtml(c.summary)}</p>
      ${fpCardHtml}
      ${imgHtml}
      <div style="display:flex;flex-direction:column;gap:8px">${evHtml}</div>
    `;

    const saveBtn = $('btnSaveCurrentFpRef');
    if (saveBtn && c.metrics && c.metrics.liveCells) {
      saveBtn.addEventListener('click', () => {
        const defaultName = String(c.metrics.declaredModel || readPrimaryTarget().model || 'custom-model').trim();
        const modelId = prompt(
          I18N.t('为这份官方单 Token 指纹命名（零密钥、仅存纯统计分布）：', 'Name this official single-token reference fingerprint (zero keys, stats only):'),
          defaultName,
        );
        if (!modelId || !modelId.trim()) return;
        const cleanId = modelId.trim();
        const existing = loadCustomFpGallery().filter((x) => x.model.toLowerCase() !== cleanId.toLowerCase());
        existing.unshift({
          model: cleanId,
          family: cleanId.toLowerCase().includes('deepseek') ? 'deepseek'
            : cleanId.toLowerCase().includes('glm') ? 'glm'
              : cleanId.toLowerCase().includes('qwen') ? 'qwen'
                : cleanId.toLowerCase().includes('kimi') ? 'kimi'
                  : cleanId.toLowerCase().includes('claude') ? 'anthropic'
                    : cleanId.toLowerCase().includes('gemini') ? 'google'
                      : cleanId.toLowerCase().includes('gpt') ? 'openai' : 'custom',
          collectedAt: new Date().toISOString().slice(0, 10),
          channel: 'local-official-capture',
          cells: c.metrics.liveCells,
        });
        saveCustomFpGallery(existing);
        renderProbeReport(c);
      });
    }
  }

  async function runSingleProbe() {
    const target = readPrimaryTarget();
    if (!target.baseUrl || !target.apiKey || !target.model) {
      alert(I18N.t('请先在左侧填写接口地址、API Key 和声明模型', 'Please fill Endpoint Base URL, API Key, and Declared Model on the left first.'));
      return;
    }
    setRunningUi(true, I18N.t(`正在运行专项探针 ${state.selectedProbeSlug}...`, `Running probe ${state.selectedProbeSlug}...`));
    try {
      const resp = await apiFetch('/v1/audits', {
        method: 'POST',
        body: JSON.stringify({
          mode: 'probe',
          probeSlug: state.selectedProbeSlug,
          target,
          contextLengths: getSelectedContextLengths(),
          cacheRounds: Number($('inpProbeCacheRounds').value) || 5,
          fpPreset: $('selFpPreset') ? $('selFpPreset').value : 'quick',
        }),
      });
      attachEventStream(resp.jobId, {
        progress: (d) => setRunningUi(true, d.detail || I18N.t('探针运行中...', 'Probe running...')),
        completed: (d) => {
          setRunningUi(false, I18N.t('专项精测完成', 'Single probe finished'));
          renderProbeReport(d.result.check);
        },
        aborted: () => setRunningUi(false, I18N.t('专项精测已中止', 'Probe aborted')),
        error: (d) => {
          setRunningUi(false, I18N.t('专项精测异常', 'Probe failed'));
          alert(`${I18N.t('精测失败：', 'Probe failed: ')}${d.message}`);
        },
      });
    } catch (err) {
      setRunningUi(false, I18N.t('启动失败', 'Failed to start'));
      alert(err.message);
    }
  }

  function switchTab(tabId) {
    document.querySelectorAll('.nav-tab').forEach((b) => b.classList.toggle('active', b.getAttribute('data-tab') === tabId));
    document.querySelectorAll('.tab-view').forEach((v) => v.classList.toggle('active', v.id === `tab-${tabId}`));
  }

  async function init() {
    renderRadarSvg(null);
    renderArenaCandidates();
    renderBaselines();

    // Load server metadata
    try {
      const meta = await fetch('/v1/sys/meta').then((r) => r.json());
      state.metaChecks = meta.checks || [];
      state.bundledFpGallery = (meta.fingerprintGallery && meta.fingerprintGallery.models) || [];
      $('appVerPill').textContent = `v${meta.version || '1.0'}`;
      if (meta.simLab) $('simLabBadge').classList.remove('hidden');
      renderCheckList();
      renderProbePicker();
      refreshFpGalleryBadge();
    } catch {
      $('liveStatusText').textContent = '无法连接本地服务';
    }

    // Bind navigation tabs
    document.querySelectorAll('.nav-tab').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
    });

    // Depth toggle
    document.querySelectorAll('.depth-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.depth = btn.getAttribute('data-depth');
        document.querySelectorAll('.depth-btn').forEach((b) => b.classList.toggle('active', b === btn));
        $('ctxTierRow').classList.toggle('hidden', state.depth !== 'deep');
        refreshBudgetReadout();
        renderCheckList();
      });
    });

    document.querySelectorAll('#ctxTierRow input').forEach((cb) => {
      cb.addEventListener('change', refreshBudgetReadout);
    });

    // Key eye toggle
    $('btnToggleKey').addEventListener('click', () => {
      const inp = $('inpApiKey');
      inp.type = inp.type === 'password' ? 'text' : 'password';
    });

    // Fetch upstream models
    $('btnFetchModels').addEventListener('click', async () => {
      const t = readPrimaryTarget();
      if (!t.baseUrl || !t.apiKey) {
        alert('请先填写接口地址和 API Key');
        return;
      }
      try {
        $('btnFetchModels').textContent = '拉取中...';
        const data = await apiFetch('/v1/catalog/discover', { method: 'POST', body: JSON.stringify(t) });
        const list = $('modelCatalogList');
        list.innerHTML = (data.models || []).map((m) => `<option value="${escapeHtml(m)}"></option>`).join('');
        if (data.models && data.models.length > 0 && !$('inpModel').value) {
          $('inpModel').value = data.models[0];
        }
        $('liveStatusText').textContent = `已发现 ${data.models.length} 个模型 (${data.dialect})`;
      } catch (err) {
        alert(`拉取模型列表失败：${err.message}`);
      } finally {
        $('btnFetchModels').textContent = '拉取列表';
      }
    });

    // Primary audit buttons
    $('btnStartAudit').addEventListener('click', startSingleAudit);
    $('btnAbortAudit').addEventListener('click', abortActiveJob);
    if ($('btnQuickFingerprint')) {
      $('btnQuickFingerprint').addEventListener('click', () => {
        state.selectedProbeSlug = 'token-fingerprint';
        switchTab('probe');
        renderProbePicker();
        runSingleProbe();
      });
    }

    // Custom One-Token Fingerprint Gallery Import / Export (zero server upload, supports 166+ Zenodo archive)
    if ($('btnImportFpGallery')) {
      $('btnImportFpGallery').addEventListener('click', () => $('inpImportFpGallery').click());
      $('inpImportFpGallery').addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          const raw = JSON.parse(await file.text());
          const incoming = [];
          const ingestOne = (id, entry) => {
            if (!entry || typeof entry !== 'object' || !entry.cells) return;
            const cells = {};
            let cnt = 0;
            for (const [k, v] of Object.entries(entry.cells)) {
              const parts = String(k).toLowerCase().split(':');
              if (parts.length !== 2) continue;
              const cid = `${FP_ALIAS_MAP[parts[0]] || parts[0]}:${parts[1]}`;
              if (!v || !v.counts) continue;
              const n = Number(v.n) || Object.values(v.counts).reduce((a, b) => a + Number(b || 0), 0);
              if (n >= 10) {
                cells[cid] = { n, counts: v.counts };
                cnt++;
              }
            }
            if (cnt >= 3) {
              incoming.push({
                model: String(entry.model || id),
                family: String(entry.family || 'imported'),
                collectedAt: String(entry.collectedAt || '2026-07-08'),
                channel: String(entry.channel || 'imported'),
                cells,
              });
            }
          };
          if (Array.isArray(raw)) {
            for (const item of raw) ingestOne(item.model, item);
          } else if (raw && raw.models && typeof raw.models === 'object') {
            for (const [k, v] of Object.entries(raw.models)) ingestOne(k, v);
          } else {
            throw new Error(I18N.t('无法识别指纹 JSON 格式', 'Unrecognized fingerprint JSON format'));
          }
          if (incoming.length === 0) throw new Error(I18N.t('文件中未找到有效模型分布', 'No valid model distributions found'));
          const map = new Map();
          for (const m of loadCustomFpGallery()) map.set(m.model.toLowerCase(), m);
          for (const m of incoming) map.set(m.model.toLowerCase(), m);
          saveCustomFpGallery([...map.values()]);
          if (state.lastProbeReport && state.lastProbeReport.slug === 'token-fingerprint') {
            renderProbeReport(state.lastProbeReport);
          }
          alert(I18N.t(`成功导入 ${incoming.length} 款模型指纹（已立即用于本地离线比对）`, `Imported ${incoming.length} model fingerprints (active locally offline).`));
        } catch (err) {
          alert(`${I18N.t('导入失败：', 'Import failed: ')}${err.message}`);
        }
        e.target.value = '';
      });
    }
    if ($('btnExportFpGallery')) {
      $('btnExportFpGallery').addEventListener('click', () => {
        const custom = loadCustomFpGallery();
        if (custom.length === 0) {
          alert(I18N.t('暂无本地自采/导入指纹可导出，可先用官 Key 跑一次单 Token 指纹并点「存为官方参考指纹」', 'No custom fingerprints saved yet. Run a fingerprint probe against an official endpoint and click "Save as Official Reference" first.'));
          return;
        }
        const payload = {
          formatVersion: 1,
          protocol: 'pamela-v1.0.0',
          models: Object.fromEntries(custom.map((m) => [m.model, m])),
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `prism-one-token-gallery-${Date.now()}.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      });
    }

    // Baseline pin & import/export
    $('btnPinBaseline').addEventListener('click', () => {
      if (!state.lastSingleResult) return;
      const list = loadBaselines();
      list.unshift(state.lastSingleResult.baselineFingerprint);
      saveBaselines(list.slice(0, 30));
      renderBaselines();
      $('liveStatusText').textContent = '已存入纯脱敏官方基线库';
    });
    $('btnExportBaselines').addEventListener('click', () => {
      const data = loadBaselines();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'prism-baselines.prism-baseline.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    $('btnImportBaseline').addEventListener('click', () => $('inpImportFile').click());
    $('inpImportFile').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const arr = JSON.parse(await file.text());
        if (!Array.isArray(arr)) throw new Error('JSON 必须是数组');
        // Strip any accidentally present url/key fields on import
        const clean = arr.map((item) => ({
          id: String(item.id || Math.random().toString(36).slice(2)),
          label: String(item.label || '导入基线'),
          model: String(item.model || 'unknown'),
          dialect: String(item.dialect || 'openai-chat'),
          recordedAt: String(item.recordedAt || new Date().toISOString()),
          zhBpc: typeof item.zhBpc === 'number' ? item.zhBpc : undefined,
          codeBpc: typeof item.codeBpc === 'number' ? item.codeBpc : undefined,
          ttftMs: typeof item.ttftMs === 'number' ? item.ttftMs : undefined,
          tps: typeof item.tps === 'number' ? item.tps : undefined,
          trustGrade: String(item.trustGrade || 'A'),
          usabilityScore: Number(item.usabilityScore || 0),
        }));
        saveBaselines([...clean, ...loadBaselines()].slice(0, 40));
        renderBaselines();
      } catch (err) {
        alert(`导入失败：${err.message}`);
      }
      e.target.value = '';
    });

    // Export actions
    $('btnExportMenu').addEventListener('click', () => {
      if (state.lastSingleResult) window.PrismExport.exportPng(state.lastSingleResult);
    });
    $('btnExpMd').addEventListener('click', () => state.lastSingleResult && window.PrismExport.exportMarkdown(state.lastSingleResult));
    $('btnExpJson').addEventListener('click', () => state.lastSingleResult && window.PrismExport.exportJson(state.lastSingleResult));
    $('btnExpPng').addEventListener('click', () => state.lastSingleResult && window.PrismExport.exportPng(state.lastSingleResult));
    $('btnArenaExportPng').addEventListener('click', () => state.lastArenaResult && window.PrismExport.exportPng(state.lastArenaResult));

    // Arena buttons
    $('btnAddCandidate').addEventListener('click', () => {
      if (state.candidates.length >= 5) return;
      state.candidates.push({
        label: `待测渠道 #${state.candidates.length + 1}`,
        baseUrl: '',
        apiKey: '',
        model: 'claude-sonnet-4-6',
        dialect: 'auto',
      });
      renderArenaCandidates();
    });
    $('btnRunArena').addEventListener('click', runArenaCompare);

    // Probe Lab button
    $('btnRunSingleProbe').addEventListener('click', runSingleProbe);

    // Drawer close
    $('btnCloseDrawer').addEventListener('click', () => $('drawerBackdrop').classList.add('hidden'));
    $('drawerBackdrop').addEventListener('click', (e) => {
      if (e.target === $('drawerBackdrop')) $('drawerBackdrop').classList.add('hidden');
    });

    // Theme toggle
    $('btnThemeToggle').addEventListener('click', () => {
      const html = document.documentElement;
      html.setAttribute('data-theme', html.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
    });

    // Safe shutdown
    $('btnShutdown').addEventListener('click', async () => {
      if (!confirm(I18N.t('确认安全退出「棱镜验真」本地服务进程？', 'Stop the local PrismAudit server safely?'))) return;
      try {
        await apiFetch('/v1/sys/shutdown', { method: 'POST', body: '{}' });
        document.body.innerHTML = `<div style="display:grid;place-items:center;height:100vh;font-family:sans-serif"><h2>${I18N.t('棱镜验真本地服务已安全退出，可直接关闭本标签页。', 'PrismAudit local server stopped safely. You may close this tab.')}</h2></div>`;
      } catch (err) {
        alert(err.message);
      }
    });

    window.addEventListener('prism:langchange', () => {
      renderRadarSvg(state.lastSingleResult ? state.lastSingleResult.verdict.radar : null);
      renderCheckList();
      renderArenaCandidates();
      renderBaselines();
      renderProbePicker();
      refreshFpGalleryBadge();
      if (state.lastProbeReport) renderProbeReport(state.lastProbeReport);
    });
  }

  init();
})();

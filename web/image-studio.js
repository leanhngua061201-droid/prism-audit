(function () {
  const B = window.PrismBridge;
  if (!B) return;
  const I18N = window.PrismI18n || { t: (zh) => zh, isEn: () => false };

  const DOSSIER_KEY = 'prism_audit_img_dossier_v1';
  const $ = (id) => document.getElementById(id);

  const imgState = {
    lastResult: null,
    activeAssetIdx: 0,
    previewBlobUrl: null,
    batchRecords: [],
    blindCandidates: [
      { label: I18N.t('参照渠道 A', 'Reference Relay A'), baseUrl: '', apiKey: '', model: 'gpt-image-1', dialect: 'auto', quality: 'low', unitPrice: 0.3 },
      { label: I18N.t('待测渠道 B', 'Candidate Relay B'), baseUrl: '', apiKey: '', model: 'gpt-image-1', dialect: 'auto', quality: 'high', unitPrice: 0.6 },
    ],
    lastBlindResult: null,
    blindBlobUrls: new Map(),
    blindRevealed: false,
    blindMarks: new Map(), // slotCode -> { usable: boolean, best: boolean }
    curtainZoom: 1,
  };

  function loadDossier() {
    try {
      const raw = localStorage.getItem(DOSSIER_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }

  function saveDossier(entries) {
    localStorage.setItem(DOSSIER_KEY, JSON.stringify(entries.slice(0, 2000)));
  }

  function appendDossierEntry(entry) {
    // Strictly sanitized ledger entry: NO apiKey, NO baseUrl, NO raw image, NO signed download URL
    const now = new Date();
    const hour = now.getHours();
    const record = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      recordedAt: now.toISOString(),
      dateKey: now.toISOString().slice(0, 10),
      timeBand: hour >= 9 && hour <= 23 ? 'peak' : 'offpeak',
      channel: String(entry.channel || '未命名渠道').slice(0, 48),
      model: String(entry.model || 'unknown').slice(0, 48),
      quality: String(entry.quality || 'unknown'),
      unitPrice: typeof entry.unitPrice === 'number' && Number.isFinite(entry.unitPrice) ? entry.unitPrice : null,
      usable: typeof entry.usable === 'boolean' ? entry.usable : null,
      c2paStatus: String(entry.c2paStatus || 'no-credentials'), // trusted-family | untrusted-root | no-credentials | tampered | error
      trustedVendor: entry.trustedVendor ? String(entry.trustedVendor) : null,
      fileSha256Prefix: String(entry.fileSha256 || '').slice(0, 16),
      source: String(entry.source || 'single'),
    };
    const list = loadDossier();
    list.unshift(record);
    saveDossier(list);
    renderDossier();
  }

  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function csvCell(v) {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  // ---------------- SUB 1: Single Probe / Custom Real-Work Prompt ----------------
  function updateCostPill() {
    const q = $('chkImgQuality').checked ? 1 : 0;
    const e = $('chkImgEdit').checked ? 1 : 0;
    const total = 1 + q + e;
    $('imgCostPill').textContent =
      total === 1
        ? '极省：1 次上游请求（1 张原图 = I1+I2+I3+I5）'
        : `扩展：${total} 次上游请求（含 ${q ? 'I4 参数观测 ' : ''}${e ? 'I6 1024 编辑' : ''}）`;
  }

  async function showAssetPreview(asset) {
    const stage = $('imgPreviewStage');
    const dlBtn = $('btnDownloadRawImage');
    if (imgState.previewBlobUrl) {
      URL.revokeObjectURL(imgState.previewBlobUrl);
      imgState.previewBlobUrl = null;
    }
    if (!asset) {
      stage.innerHTML = '<p class="muted-desc">无可用原图预览</p>';
      dlBtn.classList.add('hidden');
      return;
    }
    try {
      const res = await fetch(`/v1/images/${asset.imageId}`, { headers: { 'X-Prism-Token': B.TOKEN } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      imgState.previewBlobUrl = url;
      stage.innerHTML = `<img src="${url}" alt="${B.escapeHtml(asset.filename)}" />`;
      dlBtn.classList.remove('hidden');
      dlBtn.onclick = async () => {
        const dlRes = await fetch(`/v1/images/${asset.imageId}?download=1`, { headers: { 'X-Prism-Token': B.TOKEN } });
        if (!dlRes.ok) return;
        const rawBlob = await dlRes.blob();
        const u = URL.createObjectURL(rawBlob);
        const a = document.createElement('a');
        a.href = u;
        a.download = asset.filename;
        a.click();
        setTimeout(() => URL.revokeObjectURL(u), 1000);
      };
    } catch {
      stage.innerHTML = '<p class="muted-desc">原图预览已过期或不可读取</p>';
      dlBtn.classList.add('hidden');
    }

    const pills = [
      `<span class="muted-tag">${B.escapeHtml(asset.format.toUpperCase())} ${asset.width}×${asset.height}</span>`,
      `<span class="muted-tag">${B.escapeHtml(asset.colorEncoding)}</span>`,
      `<span class="muted-tag">${(asset.fileBytes / 1024).toFixed(1)} KB</span>`,
      `<span class="muted-tag" style="font-family:Consolas,monospace">SHA256: ${B.escapeHtml(String(asset.fileSha256 || '').slice(0, 12))}…</span>`,
    ];
    if (asset.c2paSummary) {
      const cs = asset.c2paSummary;
      pills.push(`<span class="muted-tag">C2PA: ${B.escapeHtml(cs.trustedVendor || cs.integrityStatus)}</span>`);
      if (cs.tsaTimestampUtc) pills.push(`<span class="muted-tag">TSA: ${B.escapeHtml(cs.tsaTimestampUtc.slice(0, 19))}Z</span>`);
      if (cs.assertedActionTimeUtc) pills.push(`<span class="muted-tag">声明时间: ${B.escapeHtml(cs.assertedActionTimeUtc.slice(0, 19))}Z</span>`);
    }
    $('imgMetaPills').innerHTML = pills.join('');
  }

  function renderSingleImageResult(result) {
    imgState.lastResult = result;
    imgState.activeAssetIdx = 0;
    const v = result.verdict;
    const acc = result.accounting;

    $('imgVerdictStrip').classList.remove('hidden');
    $('btnImgExpMd').classList.remove('hidden');
    $('btnImgExpJson').classList.remove('hidden');
    $('btnMarkUsable').classList.remove('hidden');
    $('btnMarkWaste').classList.remove('hidden');

    const badge = $('imgVerdictBadge');
    const gCls = ['S', 'A', 'B', 'C', 'F'].includes(v.trustGrade) ? `grade-${v.trustGrade}` : 'grade-idle';
    badge.textContent = v.trustGrade === 'UNVERIFIED' ? 'UNVERIFIED' : `GRADE ${v.trustGrade}`;
    badge.className = `verdict-badge ${gCls}`;
    $('imgVerdictHeadline').textContent = v.headline;
    $('imgVerdictSub').textContent = `${v.provenanceLabel} · ${v.modelSpecificityNote}`;
    $('imgAccountingTag').textContent = `探针 ${acc.checksRun} · 原图 ${acc.uniqueImagesGenerated} · 请求 ${acc.upstreamRequestsMade}`;
    $('imgSpecificityTag').textContent = `完整性: ${v.integrityStatus}`;

    // Multi-asset switcher (primary / high-quality / edit-output)
    const assets = result.assets || [];
    const tabsEl = $('imgAssetTabs');
    tabsEl.innerHTML =
      assets.length > 1
        ? assets
            .map(
              (a, i) =>
                `<button type="button" class="chip-btn ${i === 0 ? 'primary-chip' : ''} asset-sw-btn" data-i="${i}">${B.escapeHtml(a.role)}</button>`,
            )
            .join('')
        : '';
    tabsEl.querySelectorAll('.asset-sw-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const i = Number(btn.getAttribute('data-i'));
        imgState.activeAssetIdx = i;
        tabsEl.querySelectorAll('.asset-sw-btn').forEach((b, bi) => b.classList.toggle('primary-chip', bi === i));
        void showAssetPreview(assets[i]);
      });
    });

    void showAssetPreview(assets[0] || null);

    const c2paCheck = result.checks.find((c) => c.slug === 'c2pa-crypto');
    const certs = c2paCheck?.metrics?.certificates || [];
    $('imgCertList').innerHTML =
      certs.length > 0
        ? certs
            .map(
              (cert) => `
          <div class="cert-card">
            <div><strong>${B.escapeHtml(cert.subject)}</strong></div>
            <div style="color:var(--ink-muted)">签发者: ${B.escapeHtml(cert.issuer)}</div>
            <div style="color:var(--ink-muted);font-family:Consolas,monospace">SPKI: ${B.escapeHtml(String(cert.spkiSha256 || '').slice(0, 24))}… · ${B.escapeHtml(cert.keyType)}</div>
          </div>
        `,
            )
            .join('')
        : '<div class="muted-desc">未提取到 X.509 C2PA 证书链（证据不足，不直接判假）</div>';

    const listEl = $('imgChecksList');
    listEl.innerHTML = result.checks
      .map((c, idx) => {
        const status = c.outcome === 'unsupported' || c.outcome === 'indeterminate' ? 'warn' : c.outcome;
        const scoreLabel = typeof c.score === 'number' ? String(c.score) : c.outcome.toUpperCase();
        const vetoHtml = c.outcome === 'veto' ? '<span class="veto-pill">篡改否决</span>' : '';
        return `
          <div class="check-row img-check-row" data-idx="${idx}">
            <span class="status-dot ${B.escapeHtml(status)}"></span>
            <div class="check-info">
              <div class="check-title">${B.escapeHtml(c.title)} ${vetoHtml}</div>
              <div class="check-summary">${B.escapeHtml(c.summary)}</div>
            </div>
            <span class="check-score ${B.escapeHtml(status)}">${B.escapeHtml(scoreLabel)}</span>
          </div>
        `;
      })
      .join('');
    listEl.querySelectorAll('.img-check-row').forEach((row) => {
      row.addEventListener('click', () => {
        const item = result.checks[Number(row.getAttribute('data-idx'))];
        if (item) B.openEvidenceDrawer({ ...item, tokensUsed: 0 });
      });
    });

    const noteEl = $('imgScopeNote');
    noteEl.textContent = v.samplingScopeNote;
    noteEl.classList.remove('hidden');
  }

  function archiveSingleOutcome(usable) {
    const r = imgState.lastResult;
    if (!r) return;
    const asset = r.assets?.[0];
    const channel = $('inpImgChannelLabel').value.trim() || r.targetMeta.label || r.targetMeta.host;
    const unitPriceRaw = parseFloat($('inpImgUnitPrice').value);
    appendDossierEntry({
      channel,
      model: r.targetMeta.model,
      quality: $('selImgRunMode').value === 'work' ? $('selWorkQuality').value : 'low',
      unitPrice: Number.isFinite(unitPriceRaw) ? unitPriceRaw : null,
      usable,
      c2paStatus: r.verdict.provenanceStatus,
      trustedVendor: asset?.c2paSummary?.trustedVendor ?? null,
      fileSha256: asset?.fileSha256 ?? '',
      source: r.jobId === 'offline' ? 'offline' : $('selImgRunMode').value,
    });
    B.setRunningUi(false, `已记录为「${usable ? '可用' : '废片'}」并写入渠道信誉档案`);
  }

  async function startSingleImageAudit() {
    const target = B.readPrimaryTarget();
    if (!target.baseUrl || !target.apiKey || !target.model) {
      alert('请先在左侧填写出图接口地址、API Key 和声明模型');
      return;
    }
    const runMode = $('selImgRunMode').value;
    const customPrompt = runMode === 'work' ? $('inpWorkPrompt').value.trim() : '';
    if (runMode === 'work' && !customPrompt) {
      alert('请输入你要画的真实工作提示词');
      return;
    }
    const unitPriceRaw = parseFloat($('inpImgUnitPrice').value);
    const includeQualityLadder = runMode === 'probe' && $('chkImgQuality').checked;
    const includeEditMask = runMode === 'probe' && $('chkImgEdit').checked;
    target.label = $('inpImgChannelLabel').value.trim() || undefined;

    B.setRunningUi(true, runMode === 'work' ? '正在执行干活出图并同步验真...' : '正在启动极省出图验真...');
    try {
      const resp = await B.apiFetch('/v1/audits', {
        method: 'POST',
        body: JSON.stringify({
          mode: 'image',
          target,
          imageOptions: {
            dialect: $('selImageDialect').value,
            customPrompt: customPrompt || undefined,
            quality: runMode === 'work' ? $('selWorkQuality').value : 'low',
            size: runMode === 'work' ? $('selWorkSize').value : '1024x1024',
            background: runMode === 'work' ? $('selWorkBg').value : 'transparent',
            unitPrice: Number.isFinite(unitPriceRaw) ? unitPriceRaw : undefined,
            includeQualityLadder,
            includeEditMask,
            maxPaidRequests: 1 + (includeQualityLadder ? 1 : 0) + (includeEditMask ? 1 : 0),
          },
        }),
      });
      B.attachEventStream(resp.jobId, {
        step: (d) => B.setRunningUi(true, d.title || '出图取证中...'),
        completed: (d) => {
          B.setRunningUi(false, '出图验真完成');
          renderSingleImageResult(d.result);
        },
        aborted: (d) => B.setRunningUi(false, d.reason || '已中止并清理原图缓存'),
        error: (d) => {
          B.setRunningUi(false, '出图验真异常');
          alert(`出图验真失败：${d.message}`);
        },
      });
    } catch (err) {
      B.setRunningUi(false, '启动失败');
      alert(err.message);
    }
  }

  async function inspectOneLocalFile(file) {
    const buf = await file.arrayBuffer();
    const res = await fetch('/v1/image/inspect-local', {
      method: 'POST',
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
        'X-Prism-Token': B.TOKEN,
        'X-Prism-Filename': encodeURIComponent(file.name),
      },
      body: buf,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data.result;
  }

  // ---------------- SUB 2: Batch Folder Offline Scanner (SHA-256 Dedup + CSV/JSON) ----------------
  async function runBatchOfflineScan(fileList) {
    const files = [...fileList].filter((f) => /\.(png|jpe?g|webp)$/i.test(f.name));
    if (files.length === 0) {
      alert('未检测到 PNG / JPG / WebP 图像文件');
      return;
    }
    imgState.batchRecords = [];
    const seenHashes = new Map();
    $('batchKpiGrid').classList.remove('hidden');
    $('batchStatusTag').textContent = `扫描中 0 / ${files.length}...`;

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      $('batchStatusTag').textContent = `离线扫描 ${i + 1} / ${files.length}: ${f.name}`;
      try {
        const result = await inspectOneLocalFile(f);
        const asset = result.assets?.[0];
        const sha = asset?.fileSha256 || result.checks[0]?.metrics?.fileSha256 || `err-${i}`;
        const dupOf = seenHashes.has(sha) ? seenHashes.get(sha) : null;
        if (!dupOf) seenHashes.set(sha, f.name);

        const c2paStatus = result.verdict.provenanceStatus;
        imgState.batchRecords.push({
          filename: f.name,
          dateKey: new Date(f.lastModified || Date.now()).toISOString().slice(0, 10),
          sizeKb: Number((f.size / 1024).toFixed(1)),
          dimensions: asset ? `${asset.width}×${asset.height}` : '-',
          encoding: asset?.colorEncoding || '-',
          sha256: sha,
          isDuplicate: Boolean(dupOf),
          duplicateOf: dupOf,
          c2paStatus,
          trustedVendor: asset?.c2paSummary?.trustedVendor || null,
          softwareAgent: asset?.c2paSummary?.softwareAgent || null,
          tsaTimestampUtc: asset?.c2paSummary?.tsaTimestampUtc || null,
          assertedActionTimeUtc: asset?.c2paSummary?.assertedActionTimeUtc || null,
          integrityStatus: result.verdict.integrityStatus,
          workflowHit: (result.checks.find((c) => c.slug === 'binary-lineage')?.metrics?.workflowIndicators || []).join(','),
          grade: result.verdict.trustGrade,
          rawResult: result,
        });
      } catch (err) {
        imgState.batchRecords.push({
          filename: f.name,
          dateKey: new Date(f.lastModified || Date.now()).toISOString().slice(0, 10),
          sizeKb: Number((f.size / 1024).toFixed(1)),
          dimensions: '-',
          encoding: '-',
          sha256: '',
          isDuplicate: false,
          duplicateOf: null,
          c2paStatus: 'error',
          trustedVendor: null,
          softwareAgent: null,
          tsaTimestampUtc: null,
          assertedActionTimeUtc: null,
          integrityStatus: 'error',
          workflowHit: '',
          grade: 'ERROR',
          error: err.message,
        });
      }
      renderBatchSummary();
    }

    $('batchStatusTag').textContent = `离线扫描完成 (${files.length} 张 · 0 外网)`;
    $('btnBatchArchive').classList.remove('hidden');
    $('btnBatchCsv').classList.remove('hidden');
    $('btnBatchJson').classList.remove('hidden');
  }

  function renderBatchSummary() {
    const rows = imgState.batchRecords;
    const total = rows.length;
    const trusted = rows.filter((r) => r.c2paStatus === 'trusted-family').length;
    const untrusted = rows.filter((r) => r.c2paStatus === 'untrusted-root').length;
    const noCred = rows.filter((r) => r.c2paStatus === 'no-credentials').length;
    const tampered = rows.filter((r) => r.c2paStatus === 'tampered').length;
    const dups = rows.filter((r) => r.isDuplicate).length;
    const coveragePct = total > 0 ? ((trusted / total) * 100).toFixed(1) : '0.0';
    const dupPct = total > 0 ? ((dups / total) * 100).toFixed(1) : '0.0';

    $('batchKpiGrid').innerHTML = `
      <div class="kpi-tile"><span class="kpi-label">官方受信凭证覆盖率</span><strong class="kpi-val">${coveragePct}% (${trusted}/${total})</strong></div>
      <div class="kpi-tile"><span class="kpi-label">无凭证（证据不足，非假图）</span><strong class="kpi-val">${noCred} 张</strong></div>
      <div class="kpi-tile"><span class="kpi-label">未知根 / 篡改异常</span><strong class="kpi-val">${untrusted} / ${tampered}</strong></div>
      <div class="kpi-tile"><span class="kpi-label">SHA-256 重复交付率</span><strong class="kpi-val">${dupPct}% (${dups} 张重复)</strong></div>
    `;

    const labelMap = {
      'trusted-family': '官方受信',
      'untrusted-root': '未知根',
      'no-credentials': '证据不足(无C2PA)',
      tampered: '完整性篡改',
      error: '结构错误',
      'not-applicable': '无法解析',
    };

    $('batchResultTable').innerHTML = `
      <thead>
        <tr><th>文件名</th><th>日期 / 尺寸</th><th>凭证状态</th><th>签发主体 / TSA</th><th>SHA-256 去重</th><th>元数据键</th></tr>
      </thead>
      <tbody>
        ${rows
          .map(
            (r) => `
          <tr>
            <td><strong>${B.escapeHtml(r.filename)}</strong></td>
            <td>${B.escapeHtml(r.dateKey)} · ${B.escapeHtml(r.dimensions)}</td>
            <td><span class="muted-tag">${B.escapeHtml(labelMap[r.c2paStatus] || r.c2paStatus)}</span></td>
            <td>${B.escapeHtml(r.trustedVendor || r.softwareAgent || '-')}${r.tsaTimestampUtc ? `<div style="font-size:10.5px;color:var(--ink-muted)">TSA: ${B.escapeHtml(r.tsaTimestampUtc.slice(0, 19))}Z</div>` : ''}</td>
            <td style="font-family:Consolas,monospace;font-size:11px">${B.escapeHtml(r.sha256.slice(0, 12))}${r.isDuplicate ? ` <span class="veto-pill">重复(${B.escapeHtml(r.duplicateOf)})</span>` : ''}</td>
            <td>${B.escapeHtml(r.workflowHit || '干净')}</td>
          </tr>
        `,
          )
          .join('')}
      </tbody>
    `;
  }

  // ---------------- SUB 3: Shuffled Multi-Channel Blind Compare + Split Curtain ----------------
  function renderBlindCandidates() {
    const wrap = $('blindCandidatesWrap');
    wrap.innerHTML = imgState.blindCandidates
      .map(
        (c, idx) => `
      <div class="cand-card" data-idx="${idx}">
        <div class="cand-head">
          <span>${I18N.t(`盲测槽 #${idx + 1}（出图后匿名洗牌）`, `Blind Slot #${idx + 1} (Shuffled Anonymously)`)}</span>
          ${imgState.blindCandidates.length > 2 ? `<button type="button" class="link-mini rm-blind" data-idx="${idx}" style="color:var(--bad-fg)">${I18N.t('移除', 'Remove')}</button>` : ''}
        </div>
        <input class="b-label" placeholder="${I18N.t('渠道标签 (如 官源 / 中转A / 中转B)', 'Relay Label (e.g. Official / Relay-A)')}" value="${B.escapeHtml(c.label)}" />
        <input class="b-url" placeholder="https://api.example.com/v1" value="${B.escapeHtml(c.baseUrl)}" />
        <input class="b-key" type="password" placeholder="${I18N.t('API Key (仅存内存)', 'API Key (RAM only)')}" value="${B.escapeHtml(c.apiKey)}" />
        <div class="field-row">
          <input class="b-model flex-2" placeholder="${I18N.t('模型名', 'Model ID')}" value="${B.escapeHtml(c.model)}" />
          <select class="b-qual flex-1">
            <option value="low" ${c.quality === 'low' ? 'selected' : ''}>low</option>
            <option value="medium" ${c.quality === 'medium' ? 'selected' : ''}>medium</option>
            <option value="high" ${c.quality === 'high' ? 'selected' : ''}>high</option>
          </select>
          <input class="b-price" type="number" step="0.01" min="0" placeholder="${I18N.t('¥单价', 'Price')}" style="width:72px" value="${c.unitPrice ?? ''}" />
        </div>
      </div>
    `,
      )
      .join('');

    wrap.querySelectorAll('.cand-card').forEach((card) => {
      const idx = Number(card.getAttribute('data-idx'));
      card.querySelector('.b-label').addEventListener('input', (e) => (imgState.blindCandidates[idx].label = e.target.value));
      card.querySelector('.b-url').addEventListener('input', (e) => (imgState.blindCandidates[idx].baseUrl = e.target.value));
      card.querySelector('.b-key').addEventListener('input', (e) => (imgState.blindCandidates[idx].apiKey = e.target.value));
      card.querySelector('.b-model').addEventListener('input', (e) => (imgState.blindCandidates[idx].model = e.target.value));
      card.querySelector('.b-qual').addEventListener('change', (e) => (imgState.blindCandidates[idx].quality = e.target.value));
      card.querySelector('.b-price').addEventListener('input', (e) => {
        const v = parseFloat(e.target.value);
        imgState.blindCandidates[idx].unitPrice = Number.isFinite(v) ? v : undefined;
      });
    });
    wrap.querySelectorAll('.rm-blind').forEach((btn) => {
      btn.addEventListener('click', () => {
        imgState.blindCandidates.splice(Number(btn.getAttribute('data-idx')), 1);
        renderBlindCandidates();
      });
    });
  }

  async function renderBlindResult(result) {
    imgState.lastBlindResult = result;
    imgState.blindRevealed = false;
    imgState.blindMarks.clear();
    for (const u of imgState.blindBlobUrls.values()) URL.revokeObjectURL(u);
    imgState.blindBlobUrls.clear();

    // Load authenticated raw previews into Blob URLs
    for (const slot of result.slots) {
      imgState.blindMarks.set(slot.slotCode, { usable: true, best: false });
      if (slot.ok && slot.asset) {
        try {
          const res = await fetch(`/v1/images/${slot.asset.imageId}`, { headers: { 'X-Prism-Token': B.TOKEN } });
          if (res.ok) {
            imgState.blindBlobUrls.set(slot.slotCode, URL.createObjectURL(await res.blob()));
          }
        } catch {
          // ignore
        }
      }
    }

    $('blindResultStage').classList.remove('hidden');
    $('btnRevealBlind').disabled = false;
    $('btnRevealBlind').textContent = '揭晓底牌并写入信誉档案';
    paintBlindCards();
    setupCurtainSelectors();
  }

  function paintBlindCards() {
    const result = imgState.lastBlindResult;
    if (!result) return;
    $('blindCardsGrid').innerHTML = result.slots
      .map((slot) => {
        const url = imgState.blindBlobUrls.get(slot.slotCode);
        const mark = imgState.blindMarks.get(slot.slotCode) || { usable: true, best: false };
        const revHtml = imgState.blindRevealed
          ? `<div class="cert-card">
               <div><strong>${B.escapeHtml(slot.reveal.label)}</strong> (${B.escapeHtml(slot.reveal.model)} · ${B.escapeHtml(slot.reveal.quality)})</div>
               <div style="color:var(--ink-muted)">C2PA: ${B.escapeHtml(slot.reveal.c2paStatus)} (${B.escapeHtml(slot.reveal.trustedVendor || '-')}) · ${slot.reveal.latencyMs}ms · ¥${slot.reveal.unitPrice ?? '-'}</div>
               <div style="color:var(--ink-muted)">${B.escapeHtml(slot.reveal.modelSpecificityNote)}</div>
             </div>`
          : '<div class="muted-desc">来源已匿名隐藏（点击右上角揭晓底牌）</div>';
        return `
          <div class="blind-slot-card">
            <div class="cand-head">
              <span>匿名方案 ${B.escapeHtml(slot.slotCode)}</span>
              <span class="muted-tag">${slot.asset ? `${slot.asset.width}×${slot.asset.height}` : '失败'}</span>
            </div>
            ${url ? `<img class="blind-slot-img" src="${url}" alt="方案 ${B.escapeHtml(slot.slotCode)}" />` : `<div class="blind-slot-img" style="display:grid;place-items:center;color:var(--bad-fg)">${B.escapeHtml(slot.errorMessage || '生成失败')}</div>`}
            <div class="img-opts-left">
              <label class="inline-check"><input type="checkbox" class="bm-usable" data-slot="${slot.slotCode}" ${mark.usable ? 'checked' : ''} /> ✅ 成图可用</label>
              <label class="inline-check"><input type="radio" name="blindBest" class="bm-best" data-slot="${slot.slotCode}" ${mark.best ? 'checked' : ''} /> 🏆 最佳</label>
            </div>
            ${revHtml}
          </div>
        `;
      })
      .join('');

    $('blindCardsGrid').querySelectorAll('.bm-usable').forEach((cb) => {
      cb.addEventListener('change', (e) => {
        const s = cb.getAttribute('data-slot');
        const m = imgState.blindMarks.get(s) || { usable: true, best: false };
        m.usable = e.target.checked;
        imgState.blindMarks.set(s, m);
      });
    });
    $('blindCardsGrid').querySelectorAll('.bm-best').forEach((rb) => {
      rb.addEventListener('change', () => {
        const chosen = rb.getAttribute('data-slot');
        for (const [k, m] of imgState.blindMarks.entries()) {
          m.best = k === chosen;
        }
      });
    });
  }

  function setupCurtainSelectors() {
    const validSlots = (imgState.lastBlindResult?.slots || []).filter((s) => imgState.blindBlobUrls.has(s.slotCode));
    const leftSel = $('selCurtainLeft');
    const rightSel = $('selCurtainRight');
    const optsHtml = validSlots.map((s) => `<option value="${s.slotCode}">方案 ${s.slotCode}</option>`).join('');
    leftSel.innerHTML = optsHtml;
    rightSel.innerHTML = optsHtml;
    if (validSlots.length >= 2) {
      leftSel.value = validSlots[0].slotCode;
      rightSel.value = validSlots[1].slotCode;
    }
    refreshCurtainImages();
  }

  function refreshCurtainImages() {
    const lUrl = imgState.blindBlobUrls.get($('selCurtainLeft').value) || '';
    const rUrl = imgState.blindBlobUrls.get($('selCurtainRight').value) || '';
    $('curtainImgLeft').src = lUrl;
    $('curtainImgRight').src = rUrl;
    const pct = Number($('curtainSlider').value);
    $('curtainClip').style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
    $('curtainDivider').style.left = `${pct}%`;
    const scale = `scale(${imgState.curtainZoom})`;
    $('curtainImgLeft').style.transform = scale;
    $('curtainImgRight').style.transform = scale;
  }

  async function runBlindTest() {
    const prompt = $('inpBlindPrompt').value.trim();
    if (!prompt) {
      alert('请输入匿名盲测的真实工作提示词');
      return;
    }
    for (const c of imgState.blindCandidates) {
      if (!c.baseUrl.trim() || !c.apiKey.trim() || !c.model.trim()) {
        alert('请完整填写所有盲测槽的接口地址、API Key 和模型名');
        return;
      }
    }
    B.setRunningUi(true, '正在并行执行多渠道匿名盲测...');
    try {
      const resp = await B.apiFetch('/v1/audits', {
        method: 'POST',
        body: JSON.stringify({
          mode: 'image-blind',
          blindPrompt: prompt,
          blindSize: $('selBlindSize').value,
          blindCandidates: imgState.blindCandidates,
        }),
      });
      B.attachEventStream(resp.jobId, {
        progress: (d) => B.setRunningUi(true, d.detail || '匿名盲测生成中...'),
        completed: (d) => {
          B.setRunningUi(false, '匿名盲测完成（来源已隐藏，请先客观评图）');
          void renderBlindResult(d.result);
        },
        aborted: () => B.setRunningUi(false, '匿名盲测已中止'),
        error: (d) => {
          B.setRunningUi(false, '盲测异常');
          alert(`匿名盲测失败：${d.message}`);
        },
      });
    } catch (err) {
      B.setRunningUi(false, '启动失败');
      alert(err.message);
    }
  }

  // ---------------- SUB 4: Long-Term Relay Reputation Dossier & Effective Cost ----------------
  function renderDossier() {
    const entries = loadDossier();
    $('dossierTotalTag').textContent = I18N.t(`${entries.length} 条历史记录`, `${entries.length} records`);
    const cardsEl = $('dossierCardsGrid');
    const tblEl = $('dossierRankTable');

    if (entries.length === 0) {
      cardsEl.innerHTML = `<div class="card-panel"><p class="muted-desc">${I18N.t('暂无渠道信誉记录。完成一次干活出图打标、批量离线归档或匿名盲测揭晓后，将在此自动汇总各渠道长期官方凭证覆盖率与「有效成图成本」。', 'No relay reputation records yet. Rate a real-work image, archive a batch offline scan, or reveal a blind test to build long-term C2PA coverage & effective-cost rankings.')}</p></div>`;
      tblEl.innerHTML = '';
      return;
    }

    const byChannel = new Map();
    for (const e of entries) {
      const list = byChannel.get(e.channel) || [];
      list.push(e);
      byChannel.set(e.channel, list);
    }

    const stats = [];
    for (const [channel, list] of byChannel.entries()) {
      const total = list.length;
      const days = new Set(list.map((x) => x.dateKey)).size;
      const trusted = list.filter((x) => x.c2paStatus === 'trusted-family').length;
      const tampered = list.filter((x) => x.c2paStatus === 'tampered').length;
      const hashes = list.map((x) => x.fileSha256Prefix).filter(Boolean);
      const uniqueHashes = new Set(hashes).size;
      const dupRate = hashes.length > 0 ? ((hashes.length - uniqueHashes) / hashes.length) * 100 : 0;

      const rated = list.filter((x) => typeof x.usable === 'boolean');
      const usableCount = rated.filter((x) => x.usable).length;
      const usableRate = rated.length > 0 ? usableCount / rated.length : null;

      const priced = list.filter((x) => typeof x.unitPrice === 'number' && x.unitPrice > 0);
      const avgPrice = priced.length > 0 ? priced.reduce((a, b) => a + b.unitPrice, 0) / priced.length : null;
      const effectiveCost = avgPrice !== null && usableRate !== null && usableRate > 0 ? avgPrice / usableRate : null;

      const peak = list.filter((x) => x.timeBand === 'peak');
      const offpeak = list.filter((x) => x.timeBand === 'offpeak');
      const peakCov = peak.length > 0 ? `${Math.round((peak.filter((x) => x.c2paStatus === 'trusted-family').length / peak.length) * 100)}%` : '-';
      const offCov = offpeak.length > 0 ? `${Math.round((offpeak.filter((x) => x.c2paStatus === 'trusted-family').length / offpeak.length) * 100)}%` : '-';

      stats.push({
        channel,
        total,
        days,
        coveragePct: Number(((trusted / total) * 100).toFixed(1)),
        tamperPct: Number(((tampered / total) * 100).toFixed(1)),
        dupPct: Number(dupRate.toFixed(1)),
        usablePct: usableRate !== null ? Number((usableRate * 100).toFixed(1)) : null,
        avgPrice: avgPrice !== null ? Number(avgPrice.toFixed(2)) : null,
        effectiveCost: effectiveCost !== null ? Number(effectiveCost.toFixed(2)) : null,
        peakCov,
        offCov,
      });
    }

    stats.sort((a, b) => (a.effectiveCost ?? 9999) - (b.effectiveCost ?? 9999));

    cardsEl.innerHTML = stats
      .map(
        (s) => `
      <div class="dossier-card">
        <div class="cand-head"><span>棱镜验真 · ${B.escapeHtml(s.channel)}</span><span class="muted-tag">${s.total} 张 / ${s.days} 天</span></div>
        <div class="dossier-row"><span>官方凭证覆盖率</span><strong>${s.coveragePct}%</strong></div>
        <div class="dossier-row"><span>完整性异常 / 重复率</span><strong>${s.tamperPct}% / ${s.dupPct}%</strong></div>
        <div class="dossier-row"><span>实测成图可用率</span><strong>${s.usablePct !== null ? `${s.usablePct}%` : '未打标'}</strong></div>
        <div class="dossier-row"><span>有效成图成本 (单价÷可用率)</span><strong style="color:var(--cobalt-500)">${s.effectiveCost !== null ? `¥${s.effectiveCost.toFixed(2)}` : '待补单价/打标'}</strong></div>
        <div class="dossier-row"><span>白天高峰 vs 凌晨覆盖</span><strong>${s.peakCov} / ${s.offCov}</strong></div>
        <div class="dossier-row"><span>精确子型号独立确认</span><strong>未证实</strong></div>
      </div>
    `,
      )
      .join('');

    tblEl.innerHTML = `
      <thead>
        <tr><th>渠道</th><th>样本数</th><th>官方凭证覆盖</th><th>可用率</th><th>单张均价</th><th>有效成图成本</th><th>篡改 / 重复</th></tr>
      </thead>
      <tbody>
        ${stats
          .map(
            (s) => `
          <tr>
            <td><strong>${B.escapeHtml(s.channel)}</strong></td>
            <td>${s.total} 张 (${s.days} 天)</td>
            <td>${s.coveragePct}%</td>
            <td>${s.usablePct !== null ? `${s.usablePct}%` : '-'}</td>
            <td>${s.avgPrice !== null ? `¥${s.avgPrice.toFixed(2)}` : '-'}</td>
            <td><strong>${s.effectiveCost !== null ? `¥${s.effectiveCost.toFixed(2)}` : '-'}</strong></td>
            <td>${s.tamperPct}% / ${s.dupPct}%</td>
          </tr>
        `,
          )
          .join('')}
      </tbody>
    `;
  }

  function initImageStudio() {
    // Subview switcher
    document.querySelectorAll('.subpill').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sub = btn.getAttribute('data-img-sub');
        document.querySelectorAll('.subpill').forEach((b) => b.classList.toggle('active', b === btn));
        document.querySelectorAll('.img-subview').forEach((v) => v.classList.toggle('active', v.id === `imgSub-${sub}`));
        if (sub === 'dossier') renderDossier();
      });
    });

    // Run mode switch (probe vs real-work prompt)
    $('selImgRunMode').addEventListener('change', (e) => {
      const isWork = e.target.value === 'work';
      $('imgWorkPromptBox').classList.toggle('hidden', !isWork);
      $('imgProbeExtrasBar').classList.toggle('hidden', isWork);
    });

    $('chkImgQuality').addEventListener('change', updateCostPill);
    $('chkImgEdit').addEventListener('change', updateCostPill);
    $('btnStartImageAudit').addEventListener('click', startSingleImageAudit);
    $('btnMarkUsable').addEventListener('click', () => archiveSingleOutcome(true));
    $('btnMarkWaste').addEventListener('click', () => archiveSingleOutcome(false));
    $('btnImgExpMd').addEventListener('click', () => imgState.lastResult && window.PrismExport.exportMarkdown(imgState.lastResult));
    $('btnImgExpJson').addEventListener('click', () => imgState.lastResult && window.PrismExport.exportJson(imgState.lastResult));

    // Single offline drop
    const dropSingle = $('dropLocalImage');
    const inpSingle = $('inpLocalImage');
    dropSingle.addEventListener('click', () => inpSingle.click());
    inpSingle.addEventListener('change', async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      B.setRunningUi(true, `离线验真 ${f.name}...`);
      try {
        const r = await inspectOneLocalFile(f);
        B.setRunningUi(false, '离线体检完成（0 外网）');
        renderSingleImageResult(r);
      } catch (err) {
        B.setRunningUi(false, '离线失败');
        alert(err.message);
      }
      e.target.value = '';
    });
    dropSingle.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropSingle.classList.add('drag-over');
    });
    dropSingle.addEventListener('dragleave', () => dropSingle.classList.remove('drag-over'));
    dropSingle.addEventListener('drop', async (e) => {
      e.preventDefault();
      dropSingle.classList.remove('drag-over');
      const f = e.dataTransfer?.files?.[0];
      if (!f) return;
      B.setRunningUi(true, `离线验真 ${f.name}...`);
      try {
        const r = await inspectOneLocalFile(f);
        B.setRunningUi(false, '离线体检完成（0 外网）');
        renderSingleImageResult(r);
      } catch (err) {
        B.setRunningUi(false, '离线失败');
        alert(err.message);
      }
    });

    // Batch offline scanner bindings
    $('btnPickBatchFiles').addEventListener('click', () => $('inpBatchFiles').click());
    $('btnPickBatchFolder').addEventListener('click', () => $('inpBatchFolder').click());
    $('inpBatchFiles').addEventListener('change', (e) => {
      if (e.target.files?.length) void runBatchOfflineScan(e.target.files);
      e.target.value = '';
    });
    $('inpBatchFolder').addEventListener('change', (e) => {
      if (e.target.files?.length) void runBatchOfflineScan(e.target.files);
      e.target.value = '';
    });
    const bDrop = $('batchDropZone');
    bDrop.addEventListener('click', () => $('inpBatchFiles').click());
    bDrop.addEventListener('dragover', (e) => {
      e.preventDefault();
      bDrop.classList.add('drag-over');
    });
    bDrop.addEventListener('dragleave', () => bDrop.classList.remove('drag-over'));
    bDrop.addEventListener('drop', (e) => {
      e.preventDefault();
      bDrop.classList.remove('drag-over');
      if (e.dataTransfer?.files?.length) void runBatchOfflineScan(e.dataTransfer.files);
    });

    $('btnBatchArchive').addEventListener('click', () => {
      const ch = $('inpBatchChannel').value.trim() || '批量离线导入';
      const pr = parseFloat($('inpBatchPrice').value);
      for (const r of imgState.batchRecords) {
        appendDossierEntry({
          channel: ch,
          model: r.softwareAgent || 'offline-batch',
          quality: 'unknown',
          unitPrice: Number.isFinite(pr) ? pr : null,
          usable: null,
          c2paStatus: r.c2paStatus,
          trustedVendor: r.trustedVendor,
          fileSha256: r.sha256,
          source: 'batch-offline',
        });
      }
      alert(`已将 ${imgState.batchRecords.length} 条脱敏结果归档至「渠道信誉档案」`);
    });

    $('btnBatchCsv').addEventListener('click', () => {
      const hdr = ['filename', 'date', 'size_kb', 'dimensions', 'encoding', 'c2pa_status', 'trusted_vendor', 'tsa_utc', 'asserted_utc', 'sha256', 'is_duplicate', 'workflow_keys'];
      const lines = [hdr.join(',')];
      for (const r of imgState.batchRecords) {
        lines.push(
          [r.filename, r.dateKey, r.sizeKb, r.dimensions, r.encoding, r.c2paStatus, r.trustedVendor || '', r.tsaTimestampUtc || '', r.assertedActionTimeUtc || '', r.sha256, r.isDuplicate, r.workflowHit]
            .map(csvCell)
            .join(','),
        );
      }
      downloadFile(`prism-batch-c2pa-${Date.now()}.csv`, `\ufeff${lines.join('\n')}`, 'text/csv;charset=utf-8');
    });

    $('btnBatchJson').addEventListener('click', () => {
      const clean = imgState.batchRecords.map(({ rawResult: _r, ...rest }) => rest);
      downloadFile(`prism-batch-c2pa-${Date.now()}.json`, JSON.stringify(clean, null, 2), 'application/json;charset=utf-8');
    });

    // Blind test bindings + 3 high-discrimination bilingual preset prompts
    const BLIND_PRESETS_ZH = {
      poster: '高端极简手冲咖啡包装海报，磨砂特种纸肌理与柔和自然光影，居中清晰排版中文小字“棱镜烘焙 · 2026 埃塞俄比亚手冲 · 限时 ¥39”，右下角印有清晰编号“NO.2026-8841”，字体笔画工整无错别字。',
      count: '温暖木质餐桌俯拍写实摄影：左侧整齐摆放 3 只青瓷茶杯，右侧放置 2 颗带水珠的红苹果，正中央放 1 本翻开的横线笔记本与 1 支黑色钢笔，构图干净、数量精确、自然窗光。',
      glass: '极简暗蓝棚拍微距商业静物：一枚剔透的钴蓝色水晶三棱镜置于磨砂亚克力台上，表面附着细腻水珠，折射出锐利彩虹色散焦散光斑，超高纹理锐度与真实物理反射。',
    };
    const BLIND_PRESETS_EN = {
      poster: 'Minimalist specialty pour-over coffee packaging poster on matte textured paper with soft natural shadows, crisp centered micro-typography reading "PRISM ROASTERY · ETHIOPIA 2026 · LIMITED $18", sharp bottom-right serial "NO.2026-8841", zero typos.',
      count: 'Top-down realistic studio photograph on warm oak table: exactly 3 celadon teacups neatly aligned on the left, 2 dew-covered red apples on the right, and 1 open lined notebook with 1 black fountain pen centered, clean natural window lighting.',
      glass: 'Minimalist dark cobalt studio macro still-life: a crystal-clear optical glass triangular prism resting on frosted acrylic with tiny water droplets, casting razor-sharp spectral dispersion caustics and authentic physical reflections.',
    };
    document.querySelectorAll('.blind-preset').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-preset');
        const map = I18N.isEn() ? BLIND_PRESETS_EN : BLIND_PRESETS_ZH;
        if (map[key]) $('inpBlindPrompt').value = map[key];
      });
    });

    window.addEventListener('prism:langchange', () => {
      if (imgState.blindCandidates[0]?.label === '参照渠道 A' && I18N.isEn()) imgState.blindCandidates[0].label = 'Reference Relay A';
      if (imgState.blindCandidates[0]?.label === 'Reference Relay A' && !I18N.isEn()) imgState.blindCandidates[0].label = '参照渠道 A';
      if (imgState.blindCandidates[1]?.label === '待测渠道 B' && I18N.isEn()) imgState.blindCandidates[1].label = 'Candidate Relay B';
      if (imgState.blindCandidates[1]?.label === 'Candidate Relay B' && !I18N.isEn()) imgState.blindCandidates[1].label = '待测渠道 B';
      renderBlindCandidates();
      renderDossier();
    });

    renderBlindCandidates();
    $('btnAddBlindCand').addEventListener('click', () => {
      if (imgState.blindCandidates.length >= 3) return;
      imgState.blindCandidates.push({
        label: `待测渠道 #${imgState.blindCandidates.length + 1}`,
        baseUrl: '',
        apiKey: '',
        model: 'gpt-image-1',
        dialect: 'auto',
        quality: 'low',
      });
      renderBlindCandidates();
    });
    $('btnRunBlindTest').addEventListener('click', runBlindTest);
    $('selCurtainLeft').addEventListener('change', refreshCurtainImages);
    $('selCurtainRight').addEventListener('change', refreshCurtainImages);
    $('curtainSlider').addEventListener('input', refreshCurtainImages);
    $('btnCurtainZoom').addEventListener('click', () => {
      imgState.curtainZoom = imgState.curtainZoom === 1 ? 2 : 1;
      $('btnCurtainZoom').textContent = `缩放: ${imgState.curtainZoom}×`;
      refreshCurtainImages();
    });
    $('btnRevealBlind').addEventListener('click', () => {
      if (!imgState.lastBlindResult || imgState.blindRevealed) return;
      imgState.blindRevealed = true;
      $('btnRevealBlind').disabled = true;
      $('btnRevealBlind').textContent = '已揭晓并写入信誉档案';
      paintBlindCards();
      for (const slot of imgState.lastBlindResult.slots) {
        const mark = imgState.blindMarks.get(slot.slotCode) || { usable: false, best: false };
        appendDossierEntry({
          channel: slot.reveal.label,
          model: slot.reveal.model,
          quality: slot.reveal.quality,
          unitPrice: slot.reveal.unitPrice ?? null,
          usable: slot.ok ? mark.usable : false,
          c2paStatus: slot.reveal.c2paStatus,
          trustedVendor: slot.reveal.trustedVendor,
          fileSha256: slot.asset?.fileSha256 ?? '',
          source: 'blind-compare',
        });
      }
    });

    // Dossier import/export
    renderDossier();

    // Optional URL query deep-link for deterministic QA (?tab=image&sub=single|batch|blind|dossier)
    const qp = new URLSearchParams(window.location.search);
    const initTab = qp.get('tab');
    const initSub = qp.get('sub');
    if (initTab) B.switchTab(initTab);
    if (initSub) {
      document.querySelectorAll('.subpill').forEach((b) => b.classList.toggle('active', b.getAttribute('data-img-sub') === initSub));
      document.querySelectorAll('.img-subview').forEach((v) => v.classList.toggle('active', v.id === `imgSub-${initSub}`));
      if (initSub === 'dossier') renderDossier();
    }
    $('btnExportDossierJson').addEventListener('click', () => {
      downloadFile('prism-relay-dossier.prism-dossier.json', JSON.stringify(loadDossier(), null, 2), 'application/json;charset=utf-8');
    });
    $('btnExportDossierCsv').addEventListener('click', () => {
      const hdr = ['recorded_at', 'channel', 'model', 'quality', 'unit_price', 'usable', 'c2pa_status', 'trusted_vendor', 'sha256_prefix', 'time_band', 'source'];
      const lines = [hdr.join(',')];
      for (const e of loadDossier()) {
        lines.push([e.recordedAt, e.channel, e.model, e.quality, e.unitPrice ?? '', e.usable ?? '', e.c2paStatus, e.trustedVendor || '', e.fileSha256Prefix, e.timeBand, e.source].map(csvCell).join(','));
      }
      downloadFile('prism-relay-dossier.csv', `\ufeff${lines.join('\n')}`, 'text/csv;charset=utf-8');
    });
    $('btnImportDossier').addEventListener('click', () => $('inpImportDossier').click());
    $('inpImportDossier').addEventListener('change', async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      try {
        const arr = JSON.parse(await f.text());
        if (!Array.isArray(arr)) throw new Error('JSON 必须是数组');
        saveDossier([...arr, ...loadDossier()]);
        renderDossier();
      } catch (err) {
        alert(`导入失败：${err.message}`);
      }
      e.target.value = '';
    });
    $('btnClearDossier').addEventListener('click', () => {
      if (!confirm('确认清空本地渠道信誉档案？')) return;
      localStorage.removeItem(DOSSIER_KEY);
      renderDossier();
    });
  }

  initImageStudio();
})();

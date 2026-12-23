(function () {
  const STORAGE_KEY = 'prism_audit_lang_v1';

  const CHECK_TITLES_EN = {
    'crypto-handshake': 'Crypto Signature & Parallel Tools',
    'optical-captcha': 'Dynamic Optical Quadrant Vision',
    'codec-ratio': '2D Tokenizer Slope & Prompt Offset',
    'logic-forge': '4D Procedural Reasoning Forge',
    'audit-review': 'Zero-Exec Code Audit Review',
    'effort-ladder': 'Reasoning Effort Elasticity Ladder',
    'temporal-horizon': 'Global Temporal Cutoff & Anti-Hallucination',
    'context-retention': 'Long-Context Multi-Hop Ledger Retention',
    'cohort-telemetry': 'Streaming Telemetry & Bimodal Pool DNA',
    'cache-endurance': 'Multi-Round Prompt Cache Stickiness',
    'token-fingerprint': 'One-Token Behavioral Fingerprint (JSD)',
  };

  const RADAR_LABELS_EN = {
    protocol: 'Protocol',
    tokenizer: 'Tokenizer',
    reasoning: 'Reasoning',
    effort: 'Effort',
    context: 'Context',
    telemetry: 'Telemetry',
  };

  const RADAR_LABELS_ZH = {
    protocol: '协议验签',
    tokenizer: '词表坐标',
    reasoning: '动态推理',
    effort: '思考弹性',
    context: '长文账本',
    telemetry: '混流遥测',
  };

  // Exact selector -> English text / placeholder / title maps (originals cached lazily on first switch)
  const TEXT_MAP_EN = [
    ['.brand-title', 'PrismAudit'],
    ['label[for="inpBaseUrl"]', 'Endpoint Base URL'],
    ['.ram-badge', 'RAM-Only · Zero Disk'],
    ['label[for="inpModel"]', 'Declared Model'],
    ['#btnFetchModels', 'Fetch'],
    ['label[for="selDialect"]', 'Dialect'],
    ['#selDialect option[value="auto"]', 'Auto Detect'],
    ['.depth-btn[data-depth="quick"]', 'Quick 6 Probes'],
    ['.depth-btn[data-depth="deep"]', 'Deep 10 Probes'],
    ['.ctx-label', 'Context Tiers:'],
    ['.budget-line span', 'Est. Usage'],
    ['#btnStartAudit', 'Start Full Audit'],
    ['#btnQuickFingerprint', '🧬 One-Token Model Fingerprint'],
    ['#btnAbortAudit', 'Abort Audit'],
    ['#railScoreCard .score-line:nth-child(1) span', 'Trust Score'],
    ['#railScoreCard .score-line:nth-child(2) span', 'Usability'],
    ['#railOrigin', 'Waiting to start audit...'],
    ['#btnPinBaseline', 'Pin Baseline'],
    ['#btnExportMenu', 'Export Report'],
    ['#liveStatusText', 'Local 127.0.0.1 Isolated Listener'],
    ['.nav-tab[data-tab="audit"]', 'Full Audit'],
    ['.nav-tab[data-tab="image"]', 'Image Forensics'],
    ['.nav-tab[data-tab="arena"]', 'Arena & DNA'],
    ['.nav-tab[data-tab="baseline"]', 'Baselines'],
    ['.nav-tab[data-tab="probe"]', 'Single Probe'],
    ['#verdictHeadline', 'Enter endpoint details on the left and click "Start Full Audit"'],
    ['#verdictSub', 'Dual-track verdict: Authenticity Grade (Hard Veto) separated cleanly from Usability Fitness'],
    ['#btnExpPng', 'HD PNG'],
    ['#tab-audit .checks-panel .panel-head h3', 'Forensic Probe Checklist'],
    ['#tab-audit .radar-panel .panel-head h3', '6-Axis Cobalt Optical Radar'],
    ['#usabilityTag', 'Pending'],
    ['#tab-audit .kpi-tile:nth-child(1) .kpi-label', 'ZH / Code Slope'],
    ['#tab-audit .kpi-tile:nth-child(2) .kpi-label', 'Median TTFT / TPS'],
    ['#tab-audit .kpi-tile:nth-child(3) .kpi-label', 'Effort Scale / Cache'],
    ['#tab-audit .kpi-tile:nth-child(4) .kpi-label', 'Tokens / Elapsed'],

    // TAB 2: Image Forensics
    ['#tab-image .subview-head h2', 'Image Forensics & Relay Quality Center · v1.2'],
    ['#tab-image .subview-head .muted-desc', 'Real-work C2PA verification, zero-cost batch offline folder scan, shuffled split-curtain blind compare, and effective cost per usable image'],
    ['.subpill[data-img-sub="single"]', 'Single / Work Prompt'],
    ['.subpill[data-img-sub="batch"]', 'Batch Offline Scan'],
    ['.subpill[data-img-sub="blind"]', 'Blind Split-Curtain'],
    ['.subpill[data-img-sub="dossier"]', 'Relay Dossier'],
    ['#selImgRunMode option[value="probe"]', 'Thrift Probe (1 img = I1+I2+I3+I5)'],
    ['#selImgRunMode option[value="work"]', 'Real-Work Prompt (Audit While Creating)'],
    ['#selImageDialect option[value="auto"]', 'Protocol: Auto'],
    ['#btnStartImageAudit', 'Run Image Audit'],
    ['#btnImgExpMd', 'Export MD'],
    ['#btnImgExpJson', 'Export JSON'],
    ['#imgCostPill', 'Thrift: 1 upstream call (1 raw image = I1+I2+I3+I5)'],
    ['#dropLocalImage span', '📂 Drop Raw Image for Offline C2PA (0 Network)'],
    ['#selWorkQuality option[value="low"]', 'Quality: low'],
    ['#selWorkQuality option[value="medium"]', 'Quality: medium'],
    ['#selWorkQuality option[value="high"]', 'Quality: high'],
    ['#selWorkSize option[value="1024x1024"]', 'Size: 1024×1024'],
    ['#selWorkSize option[value="1024x1536"]', 'Size: 1024×1536'],
    ['#selWorkSize option[value="1536x1024"]', 'Size: 1536×1024'],
    ['#selWorkBg option[value="opaque"]', 'Background: Opaque'],
    ['#selWorkBg option[value="transparent"]', 'Background: Transparent RGBA'],
    ['#imgVerdictHeadline', 'Ready for image audit or local raw file drop'],
    ['#btnMarkUsable', '✅ Mark Usable & Save'],
    ['#btnMarkWaste', '❌ Mark Waste & Save'],
    ['#imgSub-single .card-panel:nth-child(1) .panel-head h3', 'Raw Preview, Asset Switcher & C2PA Chain'],
    ['#btnDownloadRawImage', 'Download Lossless Raw'],
    ['#imgPreviewStage p', 'Run an online audit or drop a local image here to inspect true Alpha transparency on a checkerboard (zero Canvas re-encoding).'],
    ['#imgSub-single .card-panel:nth-child(2) .panel-head h3', 'Image Forensic Probes (Click for Evidence)'],
    ['#imgSpecificityTag', 'Single Delivery'],
    ['#imgChecksList > p.muted-desc', 'Fill Base URL / API Key / Image Model on the left and click "Run Image Audit", or switch to "Real-Work Prompt" to verify everyday generations seamlessly.'],

    // Batch Scanner
    ['#btnPickBatchFiles', 'Pick Multiple Images'],
    ['#btnPickBatchFolder', 'Scan Entire Folder'],
    ['#btnBatchArchive', 'Archive to Dossier'],
    ['#btnBatchCsv', 'Export CSV'],
    ['#btnBatchJson', 'Export JSON'],
    ['#batchDropZone', '📂 Drop multiple saved images here (100% local offline C2PA scan · 0 network · automatic SHA-256 deduplication & official coverage stats)'],
    ['#imgSub-batch .card-panel .panel-head h3', 'Batch Scan Breakdown (Missing credentials marked "Unverified", never falsely flagged as forged)'],
    ['#batchStatusTag', 'Ready'],

    // Blind Compare
    ['#btnAddBlindCand', '+ Add Slot'],
    ['#btnRunBlindTest', 'Start Blind Test'],
    ['#blindPresetBar .muted-tag', 'Quick Presets:'],
    ['.blind-preset[data-preset="poster"]', '📝 Dense Micro-Text Poster'],
    ['.blind-preset[data-preset="count"]', '🔢 Exact Multi-Object Count'],
    ['.blind-preset[data-preset="glass"]', '🧊 Glass Refraction & Macro'],
    ['#blindResultStage .card-panel:nth-child(1) .panel-head h3', 'Shuffled Anonymous Results (Mark Usable / Best Before Revealing)'],
    ['#btnRevealBlind', 'Reveal Channels & Archive'],
    ['#blindResultStage .card-panel:nth-child(2) .panel-head h3', 'Split-Curtain Loupe · Synced 1× / 2× Zoom'],
    ['#btnCurtainZoom', 'Zoom: 1×'],

    // Dossier
    ['#imgSub-dossier .img-opts-left .muted-tag', 'Stores sanitized statistics & SHA-256 hashes locally only — never persists API keys or raw images'],
    ['#btnImportDossier', 'Import JSON'],
    ['#btnExportDossierJson', 'Export JSON'],
    ['#btnExportDossierCsv', 'Export Rank CSV'],
    ['#btnClearDossier', 'Clear Dossier'],
    ['#imgSub-dossier .card-panel .panel-head h3', 'Effective Cost per Usable Image Leaderboard (Unit Price ÷ Usable Rate)'],

    // TAB 3: Arena
    ['#tab-arena .subview-head h2', 'Multi-Relay Same-Seed Arena & Hellinger DNA Matrix'],
    ['#tab-arena .subview-head .muted-desc', 'Audit 2–5 endpoints in parallel with an identical seed and compute Hellinger similarity & JSD divergence from live top_logprobs / preference distributions'],
    ['#btnAddCandidate', '+ Add Relay'],
    ['#btnRunArena', 'Start Arena'],
    ['#btnArenaExportPng', 'Export PNG'],
    ['#arenaResults .card-panel:nth-child(1) h3', 'Relay Core Metrics Comparison'],
    ['#arenaResults .card-panel:nth-child(2) h3', 'Homology DNA Matrix (Hellinger ≥72% Homologous · <48% Heterologous)'],

    // TAB 4: Baseline
    ['#tab-baseline .subview-head h2', 'Official Baseline Library (Sanitized Statistical Fingerprints)'],
    ['#tab-baseline .subview-head .muted-desc', 'Stores tokenizer slopes, streaming latency, and preference histograms only — zero URLs or API keys. Portable via .prism-baseline.json'],
    ['#btnImportBaseline', 'Import JSON'],
    ['#btnExportBaselines', 'Export All'],

    // TAB 5: Probe Lab
    ['#tab-probe .subview-head h2', 'Single Probe Precision Lab'],
    ['#tab-probe .subview-head .muted-desc', 'Trigger any individual forensic probe on demand against the configured endpoint with fine-grained parameters'],
    ['#btnRunSingleProbe', 'Run Selected Probe'],
    ['#selFpPreset option[value="quick"]', 'Fingerprint: Quick 6×20 (~8K tok)'],
    ['#selFpPreset option[value="standard"]', 'Fingerprint: Standard 8×30 (~16K tok)'],
    ['#btnImportFpGallery', 'Import Gallery'],
    ['#btnExportFpGallery', 'Export Custom'],
    ['#fpGalleryHint', 'Logprob-free single-token JSD attribution across global & Chinese LLMs; import full 166+ Zenodo archive or capture new official models'],
    ['#probeOutput > p.muted-desc', 'Select any probe card above and click "Run Selected Probe" to inspect raw metrics, evidence chains, and generated artifacts.'],

    // Evidence Drawer
    ['#drawerTitle', 'Forensic Evidence'],
  ];

  // Labels containing an <input> child (translate only the leading text node!)
  const INLINE_LABEL_MAP_EN = [
    ['#inpImgChannelLabel', 'Channel '],
    ['#inpImgUnitPrice', 'Price $ '],
    ['#chkImgQuality', ' + I4 Parameter Observation (low vs high, +1 req)'],
    ['#chkImgEdit', ' + I6 1024×1024 Edit Mask Fidelity (+1 edits req)'],
    ['#inpBatchChannel', 'Channel '],
    ['#inpBatchPrice', 'Avg $ '],
    ['#inpProbeCacheRounds', 'Cache Rounds '],
  ];

  const PLACEHOLDER_MAP_EN = [
    ['#inpImgChannelLabel', 'e.g. Relay-A'],
    ['#inpBatchChannel', 'e.g. Daily-Relay'],
    ['#inpWorkPrompt', 'Enter your real everyday image prompt (e.g. product photo / poster / character design) — download the lossless raw image for work while PrismAudit verifies C2PA & integrity in parallel...'],
    ['#inpBlindPrompt', 'Enter a real work prompt for blind comparison (or pick a quick preset below)'],
  ];

  const TITLE_MAP_EN = [
    ['#btnToggleKey', 'Show / Hide API Key'],
    ['#btnThemeToggle', 'Toggle Light / Dark Theme'],
    ['#btnShutdown', 'Safely Stop Local Server'],
  ];

  function detectInitialLang() {
    try {
      const params = new URLSearchParams(window.location.search);
      const q = (params.get('lang') || '').toLowerCase();
      if (q === 'en' || q === 'zh') return q;
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved === 'en' || saved === 'zh') return saved;
      const nav = (navigator.language || 'zh-CN').toLowerCase();
      return nav.startsWith('zh') ? 'zh' : 'en';
    } catch {
      return 'zh';
    }
  }

  let currentLang = detectInitialLang();

  function setTextCached(el, enText) {
    if (!el) return;
    if (el.dataset.i18nZh === undefined) {
      el.dataset.i18nZh = el.textContent;
    }
    el.textContent = currentLang === 'en' ? enText : el.dataset.i18nZh;
  }

  function setInlineLabelCached(inputSel, enText) {
    const inp = document.querySelector(inputSel);
    if (!inp || !inp.parentElement) return;
    const label = inp.parentElement;
    // Find first non-empty text node inside label
    let textNode = null;
    for (const node of label.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && node.textContent.trim().length > 0) {
        textNode = node;
        break;
      }
    }
    if (!textNode) return;
    if (label.dataset.i18nZhLabel === undefined) {
      label.dataset.i18nZhLabel = textNode.textContent;
    }
    textNode.textContent = currentLang === 'en' ? enText : label.dataset.i18nZhLabel;
  }

  function applyDom() {
    document.documentElement.lang = currentLang === 'en' ? 'en' : 'zh-CN';
    document.title = currentLang === 'en' ? 'PrismAudit · API Relay Forensics' : '棱镜验真 · PrismAudit';

    for (const [sel, en] of TEXT_MAP_EN) {
      setTextCached(document.querySelector(sel), en);
    }
    for (const [sel, en] of INLINE_LABEL_MAP_EN) {
      setInlineLabelCached(sel, en);
    }
    for (const [sel, en] of PLACEHOLDER_MAP_EN) {
      const el = document.querySelector(sel);
      if (!el) continue;
      if (el.dataset.i18nZhPh === undefined) el.dataset.i18nZhPh = el.getAttribute('placeholder') || '';
      el.setAttribute('placeholder', currentLang === 'en' ? en : el.dataset.i18nZhPh);
    }
    for (const [sel, en] of TITLE_MAP_EN) {
      const el = document.querySelector(sel);
      if (!el) continue;
      if (el.dataset.i18nZhTitle === undefined) el.dataset.i18nZhTitle = el.getAttribute('title') || '';
      el.setAttribute('title', currentLang === 'en' ? en : el.dataset.i18nZhTitle);
    }

    const btn = document.getElementById('btnLangToggle');
    if (btn) {
      btn.textContent = currentLang === 'en' ? '中文' : 'EN';
    }
  }

  function setLang(lang) {
    currentLang = lang === 'en' ? 'en' : 'zh';
    try {
      localStorage.setItem(STORAGE_KEY, currentLang);
    } catch {}
    applyDom();
    window.dispatchEvent(new CustomEvent('prism:langchange', { detail: { lang: currentLang } }));
  }

  window.PrismI18n = {
    getLang: () => currentLang,
    isEn: () => currentLang === 'en',
    t: (zh, en) => (currentLang === 'en' ? en : zh),
    checkTitle: (slug, fallback) => (currentLang === 'en' ? CHECK_TITLES_EN[slug] || fallback || slug : fallback || slug),
    radarLabel: (key) => (currentLang === 'en' ? RADAR_LABELS_EN[key] || key : RADAR_LABELS_ZH[key] || key),
    setLang,
    applyDom,
  };

  document.addEventListener('DOMContentLoaded', () => {
    applyDom();
    const btn = document.getElementById('btnLangToggle');
    if (btn) {
      btn.addEventListener('click', () => setLang(currentLang === 'en' ? 'zh' : 'en'));
    }
  });
})();

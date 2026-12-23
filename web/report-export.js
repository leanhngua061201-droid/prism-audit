(function () {
  function downloadBlob(filename, blob) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function formatMarkdown(result) {
    if (!result) return '';
    const lines = [];
    if (result.mode === 'single') {
      lines.push(`# 棱镜验真 · PrismAudit 取证报告`);
      lines.push('');
      lines.push(`- **目标站点**: ${result.targetMeta.host} (${result.targetMeta.dialect})`);
      lines.push(`- **声明模型**: ${result.targetMeta.model}`);
      lines.push(`- **真伪信任等级**: **${result.verdict.trustGrade}** (${result.verdict.trustScore}/100)`);
      lines.push(`- **干活适配度**: **${result.verdict.usabilityScore}/100** (${result.verdict.usabilityLabel})`);
      lines.push(`- **词表推断归属**: ${result.verdict.inferredOrigin}`);
      lines.push(`- **耗时 / Token 消耗**: ${(result.durationMs / 1000).toFixed(1)}s / ${result.totalTokens} tokens`);
      lines.push(`- **核心结论**: ${result.verdict.headline}`);
      lines.push('');
      if (result.verdict.hardVetoes.length > 0) {
        lines.push('## 硬伪造一票否决项');
        for (const v of result.verdict.hardVetoes) {
          lines.push(`- **${v.title}**: ${v.reason}`);
        }
        lines.push('');
      }
      lines.push('## 探针明细');
      lines.push('| 探针 | 状态 | 得分 | 摘要 |');
      lines.push('|---|---|---|---|');
      for (const c of result.checks) {
        lines.push(`| ${c.title} | ${c.outcome.toUpperCase()} | ${c.score} | ${c.summary.replace(/\|/g, '/')} |`);
      }
    } else if (result.mode === 'arena') {
      lines.push(`# 棱镜验真 · 多站横评与 DNA 报告`);
      lines.push('');
      lines.push('| 渠道 | 模型 | 真伪等级 | 信任分 | 适配度 | 中文斜率 | TTFT/TPS |');
      lines.push('|---|---|---|---|---|---|---|');
      for (const c of result.candidates) {
        lines.push(`| ${c.label} | ${c.model} | ${c.trustGrade} | ${c.trustScore} | ${c.usabilityScore} | ${c.zhBpc ?? '-'} | ${c.ttftMs ?? '-'}ms / ${c.tps ?? '-'} |`);
      }
      lines.push('');
      lines.push('## Hellinger / JSD 同源矩阵');
      for (const p of result.similarityMatrix) {
        lines.push(`- **${p.leftLabel} ↔ ${p.rightLabel}**: Hellinger **${p.hellingerSim}%** · JSD ${p.jsdDistance} · 判定=${p.verdict} (${p.method})`);
      }
    } else if (result.mode === 'probe') {
      lines.push(`# 棱镜验真 · 专项探针报告 (${result.check.title})`);
      lines.push(`- **目标**: ${result.targetMeta.host} / ${result.targetMeta.model}`);
      lines.push(`- **状态 / 得分**: ${result.check.outcome.toUpperCase()} (${result.check.score}/100)`);
      lines.push(`- **结论**: ${result.check.summary}`);
    } else if (result.mode === 'image') {
      lines.push(`# 棱镜验真 · 出图验真取证报告`);
      lines.push('');
      lines.push(`- **目标站点 / 文件**: ${result.targetMeta.host} · ${result.targetMeta.model}`);
      lines.push(`- **综合等级**: **${result.verdict.trustGrade}**`);
      lines.push(`- **来源归属**: ${result.verdict.provenanceLabel}`);
      lines.push(`- **型号说明**: ${result.verdict.modelSpecificityNote}`);
      lines.push(`- **完整性状态**: ${result.verdict.integrityStatus}`);
      lines.push(`- **任务履约 / 协议分**: ${result.verdict.complianceScore ?? '不适用'} / ${result.verdict.protocolScore ?? '不适用'}`);
      lines.push(`- **计次明细**: 探针数 ${result.accounting.checksRun} · 独立原图数 ${result.accounting.uniqueImagesGenerated} · 上游请求数 ${result.accounting.upstreamRequestsMade}`);
      lines.push(`- **抽样范围**: ${result.verdict.samplingScopeNote}`);
      lines.push('');
      lines.push('## 出图探针明细');
      lines.push('| 探针 | 维度 | 状态 | 得分 | 摘要 |');
      lines.push('|---|---|---|---|---|');
      for (const c of result.checks) {
        lines.push(`| ${c.title} | ${c.axis} | ${c.outcome.toUpperCase()} | ${c.score ?? '-'} | ${c.summary.replace(/\|/g, '/')} |`);
      }
    }
    lines.push('');
    lines.push('> 本报告由 棱镜验真 PrismAudit 生成，不含 API Key、原图字节、签名下载链接或完整工作流。');
    return lines.join('\n');
  }

  function exportMarkdown(result) {
    const md = formatMarkdown(result);
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    downloadBlob(`prism-audit-${result.mode}-${stamp}.md`, new Blob([md], { type: 'text/markdown;charset=utf-8' }));
  }

  function exportJson(result) {
    // Strip any transient preview blobs/data URLs so reports stay lightweight & privacy-clean
    const clean = JSON.parse(
      JSON.stringify(result, (key, val) => (key === 'previewPngDataUrl' ? undefined : val)),
    );
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    downloadBlob(
      `prism-audit-${result.mode}-${stamp}.json`,
      new Blob([JSON.stringify(clean, null, 2)], { type: 'application/json;charset=utf-8' }),
    );
  }

  function drawRadarOnCanvas(ctx, cx, cy, radius, radar) {
    const labels = ['协议验签', '词表坐标', '动态推理', '思考弹性', '长文账本', '混流遥测'];
    const rawValues = [
      radar.protocol,
      radar.tokenizer,
      radar.reasoning,
      radar.effort,
      radar.context,
      radar.telemetry,
    ];
    for (let ring = 1; ring <= 4; ring++) {
      const r = (radius * ring) / 4;
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const angle = -Math.PI / 2 + (i * Math.PI * 2) / 6;
        const x = cx + Math.cos(angle) * r;
        const y = cy + Math.sin(angle) * r;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    ctx.beginPath();
    for (let i = 0; i < 6; i++) {
      const angle = -Math.PI / 2 + (i * Math.PI * 2) / 6;
      const v = rawValues[i];
      const r = typeof v === 'number' ? (radius * Math.max(8, v)) / 100 : 0;
      const x = cx + Math.cos(angle) * r;
      const y = cy + Math.sin(angle) * r;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fillStyle = 'rgba(37, 99, 235, 0.22)';
    ctx.fill();
    ctx.strokeStyle = '#2563eb';
    ctx.lineWidth = 2.5;
    ctx.stroke();

    ctx.font = '600 13px "Segoe UI", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    for (let i = 0; i < 6; i++) {
      const angle = -Math.PI / 2 + (i * Math.PI * 2) / 6;
      const x = cx + Math.cos(angle) * (radius + 26);
      const y = cy + Math.sin(angle) * (radius + 22);
      const v = rawValues[i];
      const measured = typeof v === 'number';
      ctx.fillStyle = measured ? '#1e293b' : '#94a3b8';
      ctx.fillText(`${labels[i]} ${measured ? v : '未测'}`, x, y);
    }
  }

  function exportPng(result) {
    const canvas = document.createElement('canvas');
    canvas.width = 1440;
    canvas.height = 900;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    // Background porcelain
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(0, 0, 1440, 900);

    // Left Cobalt Silk Banner
    const grad = ctx.createLinearGradient(0, 0, 420, 900);
    grad.addColorStop(0, '#07102c');
    grad.addColorStop(0.55, '#0f2b78');
    grad.addColorStop(1, '#081740');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 410, 900);

    ctx.fillStyle = '#ffffff';
    ctx.font = '700 32px "Segoe UI", "Microsoft YaHei", sans-serif';
    ctx.fillText('棱镜验真 · PrismAudit', 36, 78);
    ctx.fillStyle = '#93c5fd';
    ctx.font = '500 13px "Segoe UI", sans-serif';
    ctx.fillText('CLEAN-ROOM FORENSIC REPORT · ZERO KEY LEAK', 36, 106);

    if (result.mode === 'single') {
      ctx.fillStyle = 'rgba(255,255,255,0.1)';
      ctx.fillRect(36, 148, 338, 170);
      ctx.fillStyle = '#93c5fd';
      ctx.font = '600 13px "Segoe UI", "Microsoft YaHei", sans-serif';
      ctx.fillText('真伪信任等级 / 干活适配度', 56, 182);
      ctx.fillStyle = result.verdict.trustGrade === 'F' ? '#fda4af' : '#6ee7b7';
      ctx.font = '800 68px "Segoe UI", sans-serif';
      ctx.fillText(result.verdict.trustGrade, 56, 268);
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 26px "Segoe UI", sans-serif';
      ctx.fillText(`信任 ${result.verdict.trustScore} / 适配 ${result.verdict.usabilityScore}`, 128, 252);
      ctx.fillStyle = '#cbd5e1';
      ctx.font = '500 14px "Segoe UI", "Microsoft YaHei", sans-serif';
      ctx.fillText(result.verdict.usabilityLabel, 128, 282);

      ctx.fillStyle = '#e2e8f0';
      ctx.font = '600 15px "Segoe UI", "Microsoft YaHei", sans-serif';
      ctx.fillText(`目标: ${result.targetMeta.host}`, 36, 376);
      ctx.fillText(`模型: ${result.targetMeta.model}`, 36, 408);
      ctx.fillText(`协议: ${result.targetMeta.dialect}`, 36, 440);
      ctx.fillText(`归属: ${result.verdict.inferredOrigin}`, 36, 472);
      ctx.fillText(`耗时: ${(result.durationMs / 1000).toFixed(1)}s · ${result.totalTokens} tok`, 36, 504);

      // Right side headline + checks + radar
      ctx.fillStyle = '#0f172a';
      ctx.font = '700 22px "Segoe UI", "Microsoft YaHei", sans-serif';
      ctx.fillText(result.verdict.headline.slice(0, 48), 448, 72);

      let y = 132;
      for (const c of result.checks.slice(0, 10)) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(448, y - 24, 540, 62);
        ctx.strokeStyle = '#e2e8f0';
        ctx.strokeRect(448, y - 24, 540, 62);

        ctx.fillStyle = c.outcome === 'pass' ? '#0f766e' : c.outcome === 'warn' ? '#b45309' : '#be123c';
        ctx.beginPath();
        ctx.arc(468, y + 6, 5, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = '#0f172a';
        ctx.font = '700 15px "Segoe UI", "Microsoft YaHei", sans-serif';
        ctx.fillText(c.title, 484, y);
        ctx.fillStyle = '#64748b';
        ctx.font = '400 12.5px "Segoe UI", "Microsoft YaHei", sans-serif';
        ctx.fillText(c.summary.slice(0, 42), 484, y + 22);

        ctx.fillStyle = '#1e3a8a';
        ctx.font = '700 16px "Segoe UI", sans-serif';
        ctx.textAlign = 'right';
        ctx.fillText(String(c.score), 972, y + 10);
        ctx.textAlign = 'left';
        y += 72;
      }

      drawRadarOnCanvas(ctx, 1210, 340, 145, result.verdict.radar);
    } else if (result.mode === 'arena') {
      ctx.fillStyle = '#0f172a';
      ctx.font = '700 24px "Segoe UI", "Microsoft YaHei", sans-serif';
      ctx.fillText('多站同种子横评与 Hellinger DNA 同源矩阵', 448, 74);

      let y = 140;
      for (const c of result.candidates) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(448, y - 22, 950, 64);
        ctx.strokeStyle = '#e2e8f0';
        ctx.strokeRect(448, y - 22, 950, 64);
        ctx.fillStyle = '#0f172a';
        ctx.font = '700 16px "Segoe UI", "Microsoft YaHei", sans-serif';
        ctx.fillText(`${c.label} (${c.model})`, 468, y + 4);
        ctx.fillStyle = '#2563eb';
        ctx.fillText(`Grade ${c.trustGrade} · 信任 ${c.trustScore} · 适配 ${c.usabilityScore} · zh=${c.zhBpc ?? '-'}`, 468, y + 28);
        y += 78;
      }
      y += 26;
      ctx.fillStyle = '#0f172a';
      ctx.font = '700 18px "Segoe UI", "Microsoft YaHei", sans-serif';
      ctx.fillText('同源 DNA 矩阵', 448, y);
      y += 32;
      for (const p of result.similarityMatrix) {
        ctx.fillStyle = '#334155';
        ctx.font = '600 15px "Segoe UI", "Microsoft YaHei", sans-serif';
        ctx.fillText(`${p.leftLabel} ↔ ${p.rightLabel} : Hellinger ${p.hellingerSim}% · JSD ${p.jsdDistance} [${p.verdict}]`, 448, y);
        y += 30;
      }
    }

    canvas.toBlob((blob) => {
      if (!blob) return;
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
      downloadBlob(`prism-audit-${result.mode}-${stamp}.png`, blob);
    }, 'image/png');
  }

  window.PrismExport = { exportMarkdown, exportJson, exportPng };
})();

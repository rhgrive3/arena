/**
 * FORGE ARENA — RANKING Screen (Section 7.1, 8.3, 8.4, 11, CF09, CF14)
 *
 * - Strictly isolates rulesetHash (CF09) and division (OPEN / DESIGN / CONTROL).
 * - Uses exact Section 8.3 lexicographic comparator via `computeCompetitionRanking`.
 * - Displays `未再計算` / `主催者ブラウザ再計算済み` local verification record; NEVER trusts imported `verified: true` (CF14).
 * - Zero `innerHTML` usage; all machine names rendered via `textContent`. All buttons >= 44x44 CSS px.
 */

import {
  computeCompetitionRanking,
  type AppStore,
  type CompetitionDivision,
  type RankingEntry,
  type StoredRunRecord,
} from '../state/app-store';

export interface RankingViewContext {
  readonly store: AppStore;
  readonly onInspectRun?: (runId: string) => void;
  readonly onRecalculateRun?: (run: StoredRunRecord) => void;
}

export interface RankingViewHandle {
  update(): void;
  dispose(): void;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function makeButton(label: string, className = 'btn', onClick?: () => void): HTMLButtonElement {
  const btn = el('button', className, label);
  btn.type = 'button';
  btn.style.minWidth = '44px';
  btn.style.minHeight = '44px';
  if (onClick) btn.addEventListener('click', onClick);
  return btn;
}

function shortHash(h: string): string {
  return h.length > 14 ? `${h.slice(0, 12)}…` : h;
}

export function mountRankingView(
  container: HTMLElement,
  ctx: RankingViewContext,
): RankingViewHandle {
  container.textContent = '';

  let selectedRulesetHash = ctx.store.getState().activeRulesetHash;
  let selectedDivision: CompetitionDivision = 'OPEN';
  let selectedCompetitionId = '';
  let expectedCourses = 5;
  let noticeText = '';

  const root = el('div', 'forge-view forge-ranking-view');
  root.style.display = 'flex';
  root.style.flexDirection = 'column';
  root.style.gap = '12px';

  // Strict Warning Banner (Section 8.4, CF09, CF14)
  const warningBanner = el(
    'div',
    'banner banner-warning',
    '重要 (Section 8.4 / CF09 / CF14): 異なる rulesetHash および異なる部門 (OPEN / DESIGN / CONTROL) の結果は決して合算・混在させません。また、外部からimportしたJSONの verified フラグは一切信用せず常に「未再計算」として扱います。署名がないため第三者への真正性は保証されません。',
  );
  warningBanner.setAttribute('role', 'note');
  warningBanner.style.padding = '10px 14px';
  warningBanner.style.borderRadius = '6px';
  warningBanner.style.border = '1px solid var(--run-border, #84662a)';
  warningBanner.style.background = 'var(--run-bg, #292214)';
  warningBanner.style.color = 'var(--run-text, #f3cd7a)';
  root.appendChild(warningBanner);

  // Filter & Import/Export Card
  const filterCard = el('section', 'card ranking-filter-card');
  filterCard.appendChild(el('h2', 'section-title', 'RANKING 絞り込み・ローカル入出力'));

  const filterRow = el('div', 'controls-row');
  filterRow.style.display = 'flex';
  filterRow.style.flexWrap = 'wrap';
  filterRow.style.gap = '10px';
  filterRow.style.alignItems = 'flex-end';

  // RulesetHash filter (strict single-ruleset)
  const rulesetLabel = el('label', 'field-label');
  rulesetLabel.appendChild(el('span', undefined, 'rulesetHash (単一固定・混在禁止)'));
  const rulesetSelect = el('select', 'field-select');
  rulesetSelect.style.minHeight = '44px';
  rulesetSelect.addEventListener('change', () => {
    selectedRulesetHash = rulesetSelect.value;
    renderTable();
  });
  rulesetLabel.appendChild(rulesetSelect);

  // Division filter
  const divLabel = el('label', 'field-label');
  divLabel.appendChild(el('span', undefined, '部門 (Division)'));
  const divSelect = el('select', 'field-select');
  divSelect.style.minHeight = '44px';
  for (const d of ['OPEN', 'DESIGN', 'CONTROL'] as const) {
    const opt = el('option', undefined, d);
    opt.value = d;
    divSelect.appendChild(opt);
  }
  divSelect.addEventListener('change', () => {
    selectedDivision = divSelect.value as CompetitionDivision;
    renderTable();
  });
  divLabel.appendChild(divSelect);

  // Competition filter
  const compLabel = el('label', 'field-label');
  compLabel.appendChild(el('span', undefined, '大会ID (Competition)'));
  const compSelect = el('select', 'field-select');
  compSelect.style.minHeight = '44px';
  compSelect.addEventListener('change', () => {
    selectedCompetitionId = compSelect.value;
    renderTable();
  });
  compLabel.appendChild(compSelect);

  // Course count selector (1 or 5)
  const coursesLabel = el('label', 'field-label');
  coursesLabel.appendChild(el('span', undefined, '完走基準コース数'));
  const coursesSelect = el('select', 'field-select');
  coursesSelect.style.minHeight = '44px';
  for (const n of [5, 1] as const) {
    const opt = el('option', undefined, `${n} コース`);
    opt.value = String(n);
    coursesSelect.appendChild(opt);
  }
  coursesSelect.addEventListener('change', () => {
    expectedCourses = Number.parseInt(coursesSelect.value, 10) || 5;
    renderTable();
  });
  coursesLabel.appendChild(coursesSelect);

  // Import / Export Local Ranking JSON
  const importInput = el('input');
  importInput.type = 'file';
  importInput.accept = '.json,application/json';
  importInput.hidden = true;
  let disposed = false;

  importInput.addEventListener('change', () => {
    const file = importInput.files?.[0];
    if (!file) return;
    void file
      .text()
      .then((text) => {
        if (disposed) return;
        const res = ctx.store.importRunsFromJson(text);
        if (res.error) {
          noticeText = res.error;
        } else {
          const strippedMsg =
            res.untrustedVerifiedStripped > 0
              ? `（外部の verified / 再計算済み主張 ${res.untrustedVerifiedStripped} 件を強制破棄し「未再計算」へ設定）`
              : '';
          noticeText = `ローカルランキングJSONを ${res.importedCount} 件インポートしました。拒否=${res.rejectedCount}件 ${strippedMsg}`;
        }
        importInput.value = '';
        renderAll();
      })
      .catch((err) => {
        if (disposed) return;
        noticeText = `ランキング JSON 読込エラー: ${err instanceof Error ? err.message : String(err)}`;
        importInput.value = '';
        renderAll();
      });
  });

  const btnImport = makeButton('ランキング JSON 読込', 'btn btn-secondary', () => {
    importInput.click();
  });

  const btnExport = makeButton('ランキング JSON 出力', 'btn btn-primary', () => {
    const json = ctx.store.exportRankingBundleJson();
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `forge-ranking-${selectedDivision.toLowerCase()}-${Date.now().toString(36)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    noticeText = 'ローカルランキングJSONを出力しました（署名なし・verified: false）。';
    noticeEl.textContent = noticeText;
  });

  filterRow.append(rulesetLabel, divLabel, compLabel, coursesLabel, btnImport, btnExport, importInput);
  filterCard.appendChild(filterRow);

  const noticeEl = el('p', 'text-secondary');
  noticeEl.setAttribute('aria-live', 'polite');
  filterCard.appendChild(noticeEl);
  root.appendChild(filterCard);

  // Ranked Table Card
  const tableCard = el('section', 'card ranking-table-card');
  const summaryLine = el('p', 'text-muted');
  tableCard.appendChild(summaryLine);
  const tableWrap = el('div', 'table-wrap');
  tableWrap.style.overflowX = 'auto';
  tableCard.appendChild(tableWrap);
  root.appendChild(tableCard);

  // Pending / Excluded Submissions Card
  const pendingCard = el('section', 'card ranking-pending-card');
  pendingCard.appendChild(
    el('h3', 'section-title', '保留・除外エントリ (異常終了 / INVALID_DESIGN 等 — 平均スコアに0点混入しない)'),
  );
  const pendingListEl = el('div', 'ranking-pending-list');
  pendingCard.appendChild(pendingListEl);
  root.appendChild(pendingCard);

  container.appendChild(root);

  function refreshFilterOptions(): void {
    const st = ctx.store.getState();
    const rulesetHashes = new Set<string>([st.activeRulesetHash]);
    const competitionIds = new Set<string>();
    for (const r of st.runs) {
      if (r.isLab || r.isManualPractice) continue;
      rulesetHashes.add(r.rulesetHash);
      competitionIds.add(r.competitionId);
    }

    rulesetSelect.textContent = '';
    for (const rh of rulesetHashes) {
      const label =
        rh === st.activeRulesetHash
          ? `${shortHash(rh)} (現在のruleset)`
          : `${shortHash(rh)} (別ruleset)`;
      const opt = el('option', undefined, label);
      opt.value = rh;
      if (rh === selectedRulesetHash) opt.selected = true;
      rulesetSelect.appendChild(opt);
    }
    if (!rulesetHashes.has(selectedRulesetHash)) {
      selectedRulesetHash = st.activeRulesetHash;
    }

    compSelect.textContent = '';
    const allOpt = el('option', undefined, 'すべての大会');
    allOpt.value = '';
    if (selectedCompetitionId === '') allOpt.selected = true;
    compSelect.appendChild(allOpt);
    for (const cid of competitionIds) {
      const opt = el('option', undefined, cid);
      opt.value = cid;
      if (cid === selectedCompetitionId) opt.selected = true;
      compSelect.appendChild(opt);
    }
  }

  function renderEntryRow(entry: RankingEntry): HTMLTableRowElement {
    const tr = el('tr');

    const cells: string[] = [
      entry.rank !== null ? `#${entry.rank}` : '保留',
      entry.machineName, // Strictly textContent (XSS-safe!)
      `${entry.finishCount} / ${entry.expectedCourses}`,
      entry.meanScore !== null ? entry.meanScore.toFixed(4) : '—',
      `${(entry.meanProgress * 100).toFixed(2)}%`,
      entry.allFinished ? `${entry.totalTimeS.toFixed(3)} s` : '0 (未完走含む)',
      entry.allFinished ? `${entry.totalEnergyJ.toFixed(1)} J` : '0 (未完走含む)',
      `${entry.trialBudget.modelName} / ${entry.trialBudget.trialId} (${entry.trialBudget.practiceRunsUsed}/${entry.trialBudget.maxPracticeRuns}, 人間介入:${entry.trialBudget.humanIntervention ? '有' : '無'})`,
    ];

    for (const text of cells) {
      const td = el('td', undefined, text);
      td.style.padding = '8px 6px';
      td.style.borderBottom = '1px solid var(--border-subtle, #28303b)';
      tr.appendChild(td);
    }

    // Verification status column (Section 8.4)
    const tdVer = el('td');
    tdVer.style.padding = '8px 6px';
    tdVer.style.borderBottom = '1px solid var(--border-subtle, #28303b)';
    const verLabel =
      entry.verificationStatus === 'host_browser_recalculated'
        ? '主催者ブラウザ再計算済み'
        : '未再計算';
    const verBadge = el(
      'span',
      entry.verificationStatus === 'host_browser_recalculated'
        ? 'badge badge-pass'
        : 'badge badge-neutral',
      verLabel,
    );
    tdVer.appendChild(verBadge);

    // A-H05: Visibly label fixtureMode runs so typed fixtures are never mistaken for live P2/P3 results
    if (entry.runs.some((r) => r.fixtureMode)) {
      const fixtureTag = el('span', 'badge badge-running', 'FIXTURE / 未接続');
      fixtureTag.style.marginLeft = '6px';
      tdVer.appendChild(fixtureTag);
    }

    // A-H05: Never flip host_browser_recalculated without actually re-executing in ARENA via SimRuntimePort
    if (entry.verificationStatus === 'unrecalculated') {
      const btnRecalc = makeButton('ARENAで再計算', 'btn btn-secondary', () => {
        const targetRun = entry.runs[0];
        if (targetRun) {
          ctx.store.selectRun(targetRun.runId);
          if (ctx.onRecalculateRun) {
            ctx.onRecalculateRun(targetRun);
          } else {
            ctx.store.setRoute('arena');
          }
        }
      });
      btnRecalc.style.marginLeft = '6px';
      tdVer.appendChild(btnRecalc);
    }
    tr.appendChild(tdVer);

    // Hashes column (physicsHash / machineHash)
    const tdHash = el('td');
    tdHash.style.padding = '8px 6px';
    tdHash.style.borderBottom = '1px solid var(--border-subtle, #28303b)';
    tdHash.style.fontFamily = 'var(--font-mono, monospace)';
    tdHash.style.fontSize = '12px';
    const pSpan = el('div', undefined, `phys: ${shortHash(entry.physicsHash)}`);
    pSpan.title = `physicsHash: ${entry.physicsHash}`;
    const mSpan = el('div', undefined, `mach: ${shortHash(entry.machineHash)}`);
    mSpan.title = `machineHash: ${entry.machineHash}`;
    tdHash.append(pSpan, mSpan);
    tr.appendChild(tdHash);

    return tr;
  }

  function renderTable(): void {
    const st = ctx.store.getState();
    const evalResult = computeCompetitionRanking(st.runs, {
      rulesetHash: selectedRulesetHash,
      division: selectedDivision,
      competitionId: selectedCompetitionId || undefined,
      expectedCourses,
    });

    summaryLine.textContent =
      `表示中: ruleset=${shortHash(evalResult.rulesetHash)} / 部門=${evalResult.division} | ` +
      `順位確定=${evalResult.ranked.length}件 / 保留=${evalResult.pending.length}件 | ` +
      `別ruleset除外=${evalResult.excludedMixedRulesetCount}件 / LAB・手動練習除外=${evalResult.excludedLabOrManualCount}件`;

    tableWrap.textContent = '';
    if (evalResult.ranked.length === 0) {
      tableWrap.appendChild(
        el(
          'p',
          'text-muted',
          'この条件（rulesetHash・部門）に該当する順位確定エントリはありません。',
        ),
      );
    } else {
      const table = el('table', 'data-table');
      table.style.width = '100%';
      table.style.borderCollapse = 'collapse';
      const thead = el('thead');
      const hr = el('tr');
      const headers = [
        '順位',
        '機体名',
        '完走数',
        '平均スコア',
        '平均進捗',
        '総時間 (全完走のみ)',
        '総消費 (全完走のみ)',
        '試行予算・モデル',
        'ローカル検証状態',
        'physicsHash / machineHash',
      ];
      for (const h of headers) {
        const th = el('th', undefined, h);
        th.style.textAlign = 'left';
        th.style.padding = '8px 6px';
        th.style.borderBottom = '1px solid var(--border-strong, #394454)';
        hr.appendChild(th);
      }
      thead.appendChild(hr);
      table.appendChild(thead);

      const tbody = el('tbody');
      for (const entry of evalResult.ranked) {
        tbody.appendChild(renderEntryRow(entry));
      }
      table.appendChild(tbody);
      tableWrap.appendChild(table);
    }

    // Pending entries
    pendingListEl.textContent = '';
    if (evalResult.pending.length === 0) {
      pendingListEl.appendChild(el('p', 'text-muted', '保留エントリはありません。'));
    } else {
      for (const p of evalResult.pending) {
        const item = el('div', 'ranking-pending-item');
        item.style.padding = '8px 10px';
        item.style.marginTop = '6px';
        item.style.background = 'var(--fail-bg, #2f1519)';
        item.style.border = '1px solid var(--fail-border, #8a323e)';
        item.style.borderRadius = '6px';
        item.textContent =
          `[保留] ${p.machineName} (phys:${shortHash(p.physicsHash)}) — ` +
          `${p.pendingReason ?? '異常コースあり'} / 有効コース=${p.validCourseCount}, 除外コース=${p.excludedCourseCount}`;
        pendingListEl.appendChild(item);
      }
    }
  }

  function renderAll(): void {
    noticeEl.textContent = noticeText;
    refreshFilterOptions();
    renderTable();
  }

  const unsubscribe = ctx.store.subscribe(() => renderAll());
  renderAll();

  return {
    update(): void {
      renderAll();
    },
    dispose(): void {
      disposed = true;
      unsubscribe();
      container.textContent = '';
    },
  };
}

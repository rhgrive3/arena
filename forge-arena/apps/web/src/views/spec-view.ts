/**
 * FORGE ARENA — SPEC Screen (Versions/Hashes, Coordinate & Unit Summary, Error Code Reference & AI Kit ZIP)
 * Conforms to FORGE_ARENA_design_v1.3.md Sections 3, 11, 12.
 *
 * - Zero `innerHTML` usage.
 * - All interactive buttons >= 44x44 CSS px.
 * - 1-click "AI提出キット ZIP ダウンロード" using `spec-zip.ts`, showing full manifest table & overall ZIP SHA-256.
 */

import {
  CATALOG_HASH,
  CATALOG_VERSION,
  TERRAIN_OPEN_1_RULESET,
  TERRAIN_OPEN_1_RULESET_HASH,
} from '@forge-arena/catalog';
import {
  MACHINE_SCHEMA_VERSION,
  VALIDATION_ERROR_CODES,
  type ValidationErrorCode,
} from '@forge-arena/protocol';

import type { AppStore } from '../state/app-store';
import {
  buildAiSubmissionKitZip,
  type AiSubmissionKitOptions,
  type AiSubmissionKitResult,
} from './spec-zip';

export interface SpecViewContext {
  readonly store: AppStore;
  readonly kitOptions?: AiSubmissionKitOptions;
  readonly onKitGenerated?: (kit: AiSubmissionKitResult) => void;
}

export interface SpecViewHandle {
  update(): void;
  dispose(): void;
  getLastKit(): AiSubmissionKitResult | null;
}

const ERROR_CODE_DESCRIPTIONS: Readonly<Partial<Record<ValidationErrorCode, string>>> = {
  JSON_SIZE_LIMIT: '入力JSONが512 KiB上限を超過',
  JSON_UTF8_INVALID: '不正なUTF-8バイト列',
  JSON_BOM_FORBIDDEN: 'UTF-8 BOMは禁止',
  JSON_SURROGATE_INVALID: '孤立サロゲート文字を検出',
  JSON_DEPTH_LIMIT: 'JSONネスト深度が上限(32)超過',
  JSON_NODE_LIMIT: 'JSONノード数が上限(20,000)超過',
  JSON_DUPLICATE_KEY: '同一オブジェクト内の重複キー',
  JSON_NUMBER_LENGTH_LIMIT: '数値トークンが64文字超過',
  JSON_NUMBER_EXPONENT_LIMIT: '指数部絶対値が100超過',
  JSON_PARSE_ERROR: 'JSON構文エラー',
  SCHEMA_INVALID: 'machine.schema.json契約違反',
  UNKNOWN_KEY: '未定義プロパティを検出',
  ID_INVALID: 'ID形式 ^[A-Za-z][A-Za-z0-9_-]{0,31}$ 違反',
  ID_DUPLICATE: '重複する部品/関節/アクチュエータ/センサーID',
  REF_UNKNOWN: '存在しない参照先ID',
  DIMENSION_RANGE: '製造寸法または関節制限の範囲外',
  QUAT_INVALID: '単位四元数のノルム異常または非有限値',
  BATTERY_REQUIRED: '必須の電池部品が未配置',
  COMPUTER_REQUIRED: '必須の制御コンピュータ(C1)が未配置',
  MASS_LIMIT: '総質量が50kg上限を超過',
  COST_LIMIT: '総コストが1000cr上限を超過',
  POWER_LIMIT: 'モーター定格合計が2000W上限を超過',
  ENVELOPE_LIMIT: '初期外接寸法(1.5×1.2×1.8m)超過',
  DYNAMIC_RADIUS_LIMIT: '動的外形半径(1.75m)超過',
  DISCONNECTED: 'rootから到達不能な分離部品が存在',
  JOINT_CYCLE: '関節グラフに閉路(サイクル)が存在',
  ANCHOR_MISMATCH: 'anchorA/anchorBの世界座標が1mm超で不一致',
  AXIS_MISMATCH: '関節軸ベクトルが無効または不一致',
  OVERLAP: '非接続部品間の初期干渉(重なり)',
  ACTUATOR_DUPLICATE: '同一アクチュエータへの重複output/brake指定',
  CONTROLLER_INVALID: 'Controller VMプログラムの静的契約違反',
  VM_ERROR: 'VM内部実行エラー',
  INVALID_DESIGN: '入力検証または整定フェーズ不合格',
  NUMERICAL_FAILURE: '物理/センサーの非有限値・数値異常',
  CATALOG_HASH_MISMATCH: 'カタログハッシュ不一致',
  RULESET_UNSUPPORTED: '未対応のルールセットID',
};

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

export function mountSpecView(
  container: HTMLElement,
  ctx: SpecViewContext,
): SpecViewHandle {
  container.textContent = '';

  // Build kit once eagerly so manifest table & overall ZIP SHA-256 are immediately inspectable
  let currentKit: AiSubmissionKitResult = buildAiSubmissionKitZip(ctx.kitOptions);
  ctx.onKitGenerated?.(currentKit);

  const root = el('div', 'forge-view forge-spec-view');
  root.style.display = 'flex';
  root.style.flexDirection = 'column';
  root.style.gap = '12px';

  // 1. AI Submission Kit Download & Manifest Card (Section 12)
  const kitCard = el('section', 'card spec-kit-card');
  kitCard.appendChild(el('h2', 'section-title', 'SPEC — AI提出者向け配布キット (Section 12)'));
  kitCard.appendChild(
    el(
      'p',
      'text-secondary',
      'V1設計提出物は単一JSONです。以下のZIPには参加AIへ渡す仕様・スキーマ・カタログ・ルールセット・参照機体・失敗例・練習コース・state-layout・manifest一式が含まれます。',
    ),
  );

  const kitActions = el('div', 'controls-row');
  kitActions.style.display = 'flex';
  kitActions.style.flexWrap = 'wrap';
  kitActions.style.gap = '10px';
  kitActions.style.alignItems = 'center';

  const btnDownloadZip = makeButton('AI提出キット ZIP ダウンロード', 'btn btn-primary', () => {
    currentKit = buildAiSubmissionKitZip(ctx.kitOptions);
    ctx.onKitGenerated?.(currentKit);
    const blob = new Blob([currentKit.zipBytes.buffer as ArrayBuffer], {
      type: 'application/zip',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = currentKit.fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    renderManifestTable();
  });

  const zipShaBox = el('div', 'spec-zip-sha');
  zipShaBox.style.fontFamily = 'var(--font-mono, monospace)';
  zipShaBox.style.fontSize = '12px';
  zipShaBox.style.padding = '8px 10px';
  zipShaBox.style.background = 'var(--bg-surface-alt, #1b2028)';
  zipShaBox.style.borderRadius = '6px';
  zipShaBox.style.wordBreak = 'break-all';

  kitActions.append(btnDownloadZip, zipShaBox);
  kitCard.appendChild(kitActions);

  const manifestWrap = el('div', 'table-wrap');
  manifestWrap.style.marginTop = '10px';
  manifestWrap.style.overflowX = 'auto';
  kitCard.appendChild(manifestWrap);
  root.appendChild(kitCard);

  // 2. Versions & Hashes Card
  const versionCard = el('section', 'card spec-versions-card');
  versionCard.appendChild(el('h3', 'section-title', '現在のバージョン・固定ハッシュ'));
  const versionTableWrap = el('div', 'table-wrap');
  versionTableWrap.style.overflowX = 'auto';
  versionCard.appendChild(versionTableWrap);
  root.appendChild(versionCard);

  // 3. Coordinate System & Units Summary Card (Section 3)
  const coordCard = el('section', 'card spec-coord-card');
  coordCard.appendChild(el('h3', 'section-title', '座標系・SI単位・シミュレーション周期 (Section 3 / 6)'));
  const coordList = el('ul');
  coordList.style.margin = '6px 0';
  coordList.style.paddingLeft = '20px';
  const coordItems = [
    '右手直交座標系: +X = 右, +Y = 上 (重力 [0, -9.80665, 0] m/s²), -Z = 進行方向 (コース進捗距離 s = -Z)',
    '四元数: [x, y, z, w] 単位四元数。ドメイン正規化で 1e-12 格子量子化 + (w,x,y,z) 最初の非ゼロ成分を正に正規化',
    '単位系 (SI): 長さ m / 質量 kg / 時間 s / 角度 rad / 力 N / トルク N·m / エネルギー J / 電力 W / 電圧 V / 電流 A / 価格 cr',
    '時間刻み: 物理外側 120 Hz (dt = 1/120 s), 内部2サブステップ 240 Hz (δ = 1/240 s), 制御VM 30 Hz (4外側tick毎)',
    '制限値 (terrain-open-1): 質量 <= 50 kg, 初期外接 <= 1.5×1.2×1.8 m, 動的外形半径 <= 1.75 m, 部品 <= 128, 動的剛体 <= 48, コスト <= 1000 cr, JSON <= 512 KiB',
  ];
  for (const text of coordItems) {
    coordList.appendChild(el('li', undefined, text));
  }
  coordCard.appendChild(coordList);
  root.appendChild(coordCard);

  // 4. Stable Error Code Reference Table (Section 12)
  const errCard = el('section', 'card spec-errors-card');
  errCard.appendChild(
    el(
      'h3',
      'section-title',
      `安定エラーコード一覧 (${VALIDATION_ERROR_CODES.length} コード / 上限100件返却)`,
    ),
  );
  const errWrap = el('div', 'table-wrap');
  errWrap.style.maxHeight = '320px';
  errWrap.style.overflowY = 'auto';
  const errTable = el('table', 'data-table');
  errTable.style.width = '100%';
  errTable.style.borderCollapse = 'collapse';
  const errHead = el('thead');
  const errHr = el('tr');
  for (const h of ['コード (code)', '概要']) {
    const th = el('th', undefined, h);
    th.style.textAlign = 'left';
    th.style.padding = '6px 8px';
    th.style.borderBottom = '1px solid var(--border-strong, #394454)';
    errHr.appendChild(th);
  }
  errHead.appendChild(errHr);
  errTable.appendChild(errHead);

  const errBody = el('tbody');
  for (const code of VALIDATION_ERROR_CODES) {
    const tr = el('tr');
    const tdCode = el('td', undefined, code);
    tdCode.style.fontFamily = 'var(--font-mono, monospace)';
    tdCode.style.padding = '5px 8px';
    tdCode.style.borderBottom = '1px solid var(--border-subtle, #28303b)';
    const tdDesc = el(
      'td',
      undefined,
      ERROR_CODE_DESCRIPTIONS[code] ?? 'プロトコル / 組立 / VM 検証エラー',
    );
    tdDesc.style.padding = '5px 8px';
    tdDesc.style.borderBottom = '1px solid var(--border-subtle, #28303b)';
    tr.append(tdCode, tdDesc);
    errBody.appendChild(tr);
  }
  errTable.appendChild(errBody);
  errWrap.appendChild(errTable);
  errCard.appendChild(errWrap);
  root.appendChild(errCard);

  container.appendChild(root);

  function renderVersions(): void {
    const st = ctx.store.getState();
    versionTableWrap.textContent = '';
    const table = el('table', 'data-table');
    table.style.width = '100%';
    table.style.borderCollapse = 'collapse';
    const tbody = el('tbody');
    const rows: readonly [string, string, string][] = [
      ['Machine Schema', MACHINE_SCHEMA_VERSION, 'packages/protocol/machine.schema.json'],
      ['Catalog', CATALOG_VERSION, CATALOG_HASH],
      ['Ruleset', `${TERRAIN_OPEN_1_RULESET.id} v${TERRAIN_OPEN_1_RULESET.version}`, TERRAIN_OPEN_1_RULESET_HASH],
      ['Engine', currentKit.manifest.versions.engineVersion, st.activeEngineHash],
      ['Sim Core', currentKit.manifest.versions.simCoreVersion, st.activeSimCoreHash],
      ['Course Generator', currentKit.manifest.versions.courseGeneratorVersion, 'xorshift32 (Section 8.2 / 9)'],
    ];
    for (const [k, v, h] of rows) {
      const tr = el('tr');
      for (const cell of [k, v, h]) {
        const td = el('td', undefined, cell);
        td.style.padding = '6px 8px';
        td.style.borderBottom = '1px solid var(--border-subtle, #28303b)';
        td.style.fontFamily = 'var(--font-mono, monospace)';
        td.style.fontSize = '12px';
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    versionTableWrap.appendChild(table);
  }

  function renderManifestTable(): void {
    zipShaBox.textContent = `ZIP全体 SHA-256: ${currentKit.zipSha256} (${currentKit.zipBytes.byteLength.toLocaleString()} bytes / ${currentKit.manifest.files.length} files + manifest.json)`;
    manifestWrap.textContent = '';

    const table = el('table', 'data-table');
    table.style.width = '100%';
    table.style.borderCollapse = 'collapse';
    const thead = el('thead');
    const hr = el('tr');
    for (const h of ['相対パス (manifest.json除外)', 'バイト長', 'SHA-256']) {
      const th = el('th', undefined, h);
      th.style.textAlign = 'left';
      th.style.padding = '6px 8px';
      th.style.borderBottom = '1px solid var(--border-strong, #394454)';
      hr.appendChild(th);
    }
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = el('tbody');
    for (const f of currentKit.manifest.files) {
      const tr = el('tr');
      const tdPath = el('td', undefined, f.path);
      const tdLen = el('td', undefined, `${f.byteLength.toLocaleString()} B`);
      const tdSha = el('td', undefined, f.sha256);
      for (const td of [tdPath, tdLen, tdSha]) {
        td.style.padding = '5px 8px';
        td.style.borderBottom = '1px solid var(--border-subtle, #28303b)';
        td.style.fontFamily = 'var(--font-mono, monospace)';
        td.style.fontSize = '12px';
      }
      tr.append(tdPath, tdLen, tdSha);
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    manifestWrap.appendChild(table);
  }

  renderVersions();
  renderManifestTable();

  const unsubscribe = ctx.store.subscribe(() => {
    renderVersions();
  });

  return {
    update(): void {
      renderVersions();
      renderManifestTable();
    },
    dispose(): void {
      unsubscribe();
      container.textContent = '';
    },
    getLastKit(): AiSubmissionKitResult | null {
      return currentKit;
    },
  };
}

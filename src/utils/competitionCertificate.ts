// 創星季參賽證明／獲獎證書：在瀏覽器以 Canvas 繪製 A4 橫式證書並下載為 PNG
// 證書資料一律來自伺服器（伺服器判定資格），前端只負責排版輸出。

export interface CertificateData {
  certNo: string;
  kind: 'participation' | 'award';
  awardKey?: string;
  title: string;
  recipientName: string;
  teamName?: string;
  userId: string;
  proposalId?: string;
  proposalTitle?: string;
  relatedProposalTitle?: string;
  finalRank?: number;
  rewardText?: string;
  entries?: string[];
  teamMemberCount?: number;
}

const W = 1654; // A4 直式 200dpi
const H = 2339;
const SERIF = '"Noto Serif TC","Source Han Serif TC","PingFang TC","Microsoft JhengHei",serif';
const SANS = '"Noto Sans TC","PingFang TC","Microsoft JhengHei",system-ui,sans-serif';
const INK = '#1c1917';
const GOLD = '#a16207';
const GOLD_LIGHT = '#d4a24c';
const MUTED = '#78716c';

export const CERT_VERIFY_BASE = 'https://www.ideax.tw/api/competition/certificates/verify/';

function toRocDate(iso?: string): string {
  const d = iso ? new Date(iso) : new Date();
  const t = new Date(d.toLocaleString('en-US', { timeZone: 'Asia/Taipei' }));
  return `中華民國 ${t.getFullYear() - 1911} 年 ${t.getMonth() + 1} 月 ${t.getDate()} 日`;
}

// 中英文混排斷行：中文逐字、英數以單字為單位
function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const tokens = text.match(/[A-Za-z0-9$,.%\-+/:]+|\s+|./gu) || [];
  const lines: string[] = [];
  let line = '';
  const noLineStart = /^[，。、；：！？」』）,.;:!?)]$/;
  for (const tk of tokens) {
    const next = line + tk;
    // 標點不放行首：超出寬度時仍黏在上一行行尾
    if (ctx.measureText(next).width > maxWidth && line.trim() && !noLineStart.test(tk)) {
      lines.push(line.trimEnd());
      line = tk.trimStart();
    } else {
      line = next;
    }
  }
  if (line.trim()) lines.push(line.trimEnd());
  return lines;
}


// 細紋飾邊：沿內框重複排列的小菱形
function drawPatternBand(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) {
  ctx.save();
  ctx.fillStyle = '#9a7b3c';
  const step = 26;
  const dot = (cx: number, cy: number) => {
    ctx.beginPath();
    ctx.moveTo(cx, cy - 6);
    ctx.lineTo(cx + 6, cy);
    ctx.lineTo(cx, cy + 6);
    ctx.lineTo(cx - 6, cy);
    ctx.closePath();
    ctx.fill();
  };
  for (let cx = x + step; cx < x + w - step / 2; cx += step) {
    dot(cx, y);
    dot(cx, y + h);
  }
  for (let cy = y + step; cy < y + h - step / 2; cy += step) {
    dot(x, cy);
    dot(x + w, cy);
  }
  ctx.restore();
}

// 框角：方形回紋
function drawFormalCorner(ctx: CanvasRenderingContext2D, x: number, y: number, sx: number, sy: number) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(sx, sy);
  ctx.strokeStyle = '#7a5c22';
  ctx.lineWidth = 3;
  ctx.strokeRect(0, 0, 56, 56);
  ctx.strokeRect(12, 12, 32, 32);
  ctx.fillStyle = '#7a5c22';
  ctx.fillRect(22, 22, 12, 12);
  ctx.restore();
}

// 主辦單位朱紅方印
function drawRedSeal(ctx: CanvasRenderingContext2D, cx: number, cy: number, size: number) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(-0.03);
  ctx.globalAlpha = 0.88;
  ctx.strokeStyle = '#b91c1c';
  ctx.fillStyle = '#b91c1c';
  ctx.lineWidth = size * 0.05;
  ctx.strokeRect(-size / 2, -size / 2, size, size);
  ctx.lineWidth = size * 0.015;
  ctx.strokeRect(-size / 2 + size * 0.07, -size / 2 + size * 0.07, size * 0.86, size * 0.86);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `900 ${Math.round(size * 0.3)}px ${SERIF}`;
  // 2x2 印文：由右而左直讀「創點子印」
  const g = size * 0.21;
  ctx.fillText('創', g, -g);
  ctx.fillText('點', g, g);
  ctx.fillText('子', -g, -g);
  ctx.fillText('印', -g, g);
  ctx.restore();
}

function formalBody(c: CertificateData): string {
  const contest = '「IdeaX 創點子・創星季 2026」創新競賽';
  if (c.kind === 'participation') {
    const entries = (c.entries || []).filter(Boolean);
    const list = entries.length ? `，參賽項目為${entries.join('、')}` : '';
    return `參加本團隊所舉辦之${contest}${list}，全程參與，表現認真。特頒此證，以資證明。`;
  }
  switch (c.awardKey) {
    case 'pain_point_adoption_top3':
    case 'pain_point_adoption_top10':
      return `於本團隊所舉辦之${contest}中，所提出之痛點「${c.proposalTitle || ''}」經決選得獎作品「${c.relatedProposalTitle || ''}」採用，成績優異，榮獲「${c.title}」。特頒此狀，以資鼓勵。`;
    case 'pain_point_submit':
      return `於本團隊所舉辦之${contest}中，所提出之痛點「${c.proposalTitle || ''}」經審核通過，榮獲「${c.title}」。特頒此狀，以資鼓勵。`;
    default:
      return `參加本團隊所舉辦之${contest}，以作品「${c.proposalTitle || ''}」經評審團決選，成績優異，榮獲「${c.title}」。特頒此狀，以資鼓勵。`;
  }
}

export const CERT_BG_URL = '/certificate/star-season-bg.jpg';
let bgPromise: Promise<HTMLImageElement | null> | null = null;
/** 載入證書背景圖（創星季主視覺）；載入失敗時以素色底繼續產生 */
export function loadCertificateBackground(src = CERT_BG_URL): Promise<HTMLImageElement | null> {
  if (!bgPromise) {
    bgPromise = new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => {
        bgPromise = null;
        resolve(null);
      };
      img.src = src;
    });
  }
  return bgPromise;
}

export function renderCertificateCanvas(c: CertificateData, issuedAt?: string, bg?: HTMLImageElement | null): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  const isAward = c.kind === 'award';
  const FRAME = '#7a5c22';

  // 底圖：創星季主視覺淡化處理，上覆米白半透明層保持正式與易讀
  ctx.fillStyle = '#fdfaf2';
  ctx.fillRect(0, 0, W, H);
  if (bg) {
    const scale = Math.max(W / bg.width, H / bg.height);
    const dw = bg.width * scale;
    const dh = bg.height * scale;
    ctx.drawImage(bg, (W - dw) / 2, (H - dh) / 2, dw, dh);
    ctx.fillStyle = 'rgba(253,250,242,0.78)';
    ctx.fillRect(0, 0, W, H);
  }

  // 正式雙框＋紋飾帶＋框角
  ctx.strokeStyle = FRAME;
  ctx.lineWidth = 12;
  ctx.strokeRect(70, 70, W - 140, H - 140);
  ctx.lineWidth = 2;
  ctx.strokeRect(92, 92, W - 184, H - 184);
  drawPatternBand(ctx, 118, 118, W - 236, H - 236);
  ctx.lineWidth = 2;
  ctx.strokeRect(144, 144, W - 288, H - 288);
  drawFormalCorner(ctx, 92, 92, 1, 1);
  drawFormalCorner(ctx, W - 92, 92, -1, 1);
  drawFormalCorner(ctx, 92, H - 92, 1, -1);
  drawFormalCorner(ctx, W - 92, H - 92, -1, -1);

  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'center';

  // 頂部文字 logo：Idea（深色）＋ X（琥珀），下方「— 創點子 —」
  ctx.font = `900 92px ${SANS}`;
  const ideaW = ctx.measureText('Idea').width;
  const xW = ctx.measureText('X').width;
  const logoLeft = W / 2 - (ideaW + xW) / 2;
  ctx.textAlign = 'left';
  ctx.fillStyle = INK;
  ctx.fillText('Idea', logoLeft, 262);
  ctx.fillStyle = '#e0a106';
  ctx.fillText('X', logoLeft + ideaW, 262);
  ctx.textAlign = 'center';
  ctx.fillStyle = '#5b4a2a';
  ctx.font = `600 30px ${SANS}`;
  (ctx as any).letterSpacing = '14px';
  ctx.fillText('創點子', W / 2 + 7, 312);
  (ctx as any).letterSpacing = '0px';
  ctx.strokeStyle = '#9a7b3c';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(W / 2 - 170, 302);
  ctx.lineTo(W / 2 - 85, 302);
  ctx.moveTo(W / 2 + 85, 302);
  ctx.lineTo(W / 2 + 170, 302);
  ctx.stroke();

  // 抬頭：競賽名稱
  ctx.fillStyle = '#5b4a2a';
  ctx.font = `600 44px ${SERIF}`;
  ctx.fillText('創星季 2026 創新競賽', W / 2, 395);

  // 標題
  ctx.fillStyle = INK;
  ctx.font = `900 ${isAward ? 220 : 180}px ${SERIF}`;
  (ctx as any).letterSpacing = isAward ? '60px' : '24px';
  ctx.fillText(isAward ? '獎狀' : '參賽證明', W / 2 + (isAward ? 30 : 12), 660);
  (ctx as any).letterSpacing = '0px';

  // 字號（證書編號）
  ctx.fillStyle = MUTED;
  ctx.font = `500 30px ${SERIF}`;
  ctx.fillText(`創星字第 ${c.certNo} 號`, W / 2, 745);

  // 獎項名稱
  let y = isAward ? 745 : 845; // 參賽證明內容較少，本文下移使版面平衡
  if (isAward) {
    y += 150;
    ctx.fillStyle = '#7a5c22';
    ctx.font = `800 80px ${SERIF}`;
    ctx.fillText(c.title, W / 2, y);
  }

  // 本文：茲證明 ○○○ 君（團隊）……，左對齊段落
  y += 170;
  const left = 250;
  const maxW = W - 500;
  ctx.textAlign = 'left';
  ctx.fillStyle = INK;
  ctx.font = `600 56px ${SERIF}`;
  ctx.fillText('茲證明', left, y);
  // 受證人：有團隊名稱時以團隊為主，下方註明（隊長 等人）；個人參賽則以姓名加「君」
  y += 120;
  const person = c.recipientName || '參賽者';
  const team = c.teamName && c.teamName !== person ? c.teamName : '';
  ctx.textAlign = 'center';
  ctx.fillStyle = INK;
  if (team) {
    let size = 110;
    ctx.font = `800 ${size}px ${SERIF}`;
    while (ctx.measureText(team).width > W - 420 && size > 60) {
      size -= 6;
      ctx.font = `800 ${size}px ${SERIF}`;
    }
    ctx.fillText(team, W / 2, y);
    y += 100;
    ctx.fillStyle = '#3f3a30';
    ctx.font = `600 50px ${SERIF}`;
    const solo = c.teamMemberCount === 0;
    ctx.fillText(`（${person}${solo ? '' : ' 等人'}）`, W / 2, y);
  } else {
    ctx.font = `800 110px ${SERIF}`;
    ctx.fillText(person, W / 2 - 40, y);
    const nw = ctx.measureText(person).width;
    ctx.font = `600 56px ${SERIF}`;
    ctx.textAlign = 'left';
    ctx.fillText('君', W / 2 - 40 + nw / 2 + 30, y);
  }
  y += 30;

  y += 130;
  ctx.textAlign = 'left';
  ctx.fillStyle = INK;
  ctx.font = `500 54px ${SERIF}`;
  const lines = wrapLines(ctx, '　　' + formalBody(c), maxW).slice(0, 9);
  for (const ln of lines) {
    ctx.fillText(ln, left, y);
    y += 96;
  }

  // 落款：主辦單位、朱印與日期（置中）
  const footY = H - 470;
  ctx.textAlign = 'center';
  ctx.fillStyle = INK;
  ctx.font = `700 62px ${SERIF}`;
  ctx.fillText('IdeaX 創點子團隊', W / 2, footY);
  const orgW = ctx.measureText('IdeaX 創點子團隊').width;
  drawRedSeal(ctx, W / 2 + orgW / 2 + 110, footY - 22, 160);
  ctx.font = `600 48px ${SERIF}`;
  (ctx as any).letterSpacing = '6px';
  ctx.fillText(toRocDate(issuedAt), W / 2, footY + 170);
  (ctx as any).letterSpacing = '0px';

  return canvas;
}

export function certificateFileName(c: CertificateData): string {
  const safe = (s: string) => s.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40);
  return `創星季_${c.kind === 'award' ? '獎狀_' + safe(c.title) : '參賽證明'}_${safe(c.recipientName || '')}_${c.certNo}.png`;
}

export async function downloadCertificate(c: CertificateData, issuedAt?: string): Promise<void> {
  try {
    await (document as any).fonts?.ready;
  } catch {}
  const bg = await loadCertificateBackground();
  const canvas = renderCertificateCanvas(c, issuedAt, bg);
  const blob: Blob | null = await new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/png'));
  if (!blob) throw new Error('證書產生失敗，請再試一次');
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = certificateFileName(c);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** 產生 JPEG（base64，不含前綴）供郵件附件；過大時自動縮小 */
export async function renderCertificateJpegBase64(c: CertificateData, issuedAt?: string): Promise<string> {
  try {
    await (document as any).fonts?.ready;
  } catch {}
  const bg = await loadCertificateBackground();
  const full = renderCertificateCanvas(c, issuedAt, bg);
  for (const [scale, q] of [[1, 0.82], [0.8, 0.8], [0.65, 0.78], [0.5, 0.75]] as const) {
    let canvas = full;
    if (scale < 1) {
      canvas = document.createElement('canvas');
      canvas.width = Math.round(full.width * scale);
      canvas.height = Math.round(full.height * scale);
      canvas.getContext('2d')!.drawImage(full, 0, 0, canvas.width, canvas.height);
    }
    const b64 = canvas.toDataURL('image/jpeg', q).split(',')[1] || '';
    if (b64.length <= 900_000) return b64;
  }
  throw new Error('證書圖檔過大');
}

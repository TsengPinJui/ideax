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

function bodyText(c: CertificateData): string {
  const contest = '「IdeaX 創點子・創星季 2026」創新競賽';
  if (c.kind === 'participation') {
    const entries = (c.entries || []).filter(Boolean);
    const list = entries.length ? `，參賽項目：${entries.join('；')}` : '';
    return `參加${contest}${list}。熱忱投入、積極參與，特頒此證，以資證明。`;
  }
  switch (c.awardKey) {
    case 'pain_point_adoption_top3':
    case 'pain_point_adoption_top10':
      return `於${contest}中所提出之痛點「${c.proposalTitle || ''}」，經決選得獎作品「${c.relatedProposalTitle || ''}」採用，榮獲${c.title}。特頒此狀，以資表揚。`;
    case 'pain_point_submit':
      return `於${contest}中所提出之痛點「${c.proposalTitle || ''}」經審核通過，榮獲${c.title}。特頒此狀，以資表揚。`;
    default:
      return `於${contest}中，以作品「${c.proposalTitle || ''}」經評審團決選，榮獲${c.title}。特頒此狀，以資表揚。`;
  }
}

function goldGradient(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number) {
  const g = ctx.createLinearGradient(x0, y0, x1, y1);
  g.addColorStop(0, '#8a5a12');
  g.addColorStop(0.35, '#d9a944');
  g.addColorStop(0.5, '#f3d488');
  g.addColorStop(0.65, '#d9a944');
  g.addColorStop(1, '#8a5a12');
  return g;
}

function drawStar(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number, inner = 0.45) {
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const rr = i % 2 === 0 ? r : r * inner;
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const x = cx + rr * Math.cos(a);
    const y = cy + rr * Math.sin(a);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fill();
}

function drawDivider(ctx: CanvasRenderingContext2D, cx: number, y: number, half: number) {
  ctx.save();
  ctx.strokeStyle = goldGradient(ctx, cx - half, y, cx + half, y);
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(cx - half, y);
  ctx.lineTo(cx - 34, y);
  ctx.moveTo(cx + 34, y);
  ctx.lineTo(cx + half, y);
  ctx.stroke();
  ctx.fillStyle = GOLD;
  drawStar(ctx, cx, y, 20);
  ctx.beginPath();
  for (const dx of [-half - 14, half + 14]) {
    ctx.moveTo(cx + dx, y - 7);
    ctx.lineTo(cx + dx + 7, y);
    ctx.lineTo(cx + dx, y + 7);
    ctx.lineTo(cx + dx - 7, y);
    ctx.closePath();
  }
  ctx.fill();
  ctx.restore();
}

// 角落裝飾：雙線 L 形框角＋星點
function drawCorner(ctx: CanvasRenderingContext2D, x: number, y: number, sx: number, sy: number) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(sx, sy);
  ctx.strokeStyle = GOLD;
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(0, 150);
  ctx.lineTo(0, 0);
  ctx.lineTo(150, 0);
  ctx.stroke();
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(22, 110);
  ctx.lineTo(22, 22);
  ctx.lineTo(110, 22);
  ctx.stroke();
  ctx.fillStyle = GOLD;
  drawStar(ctx, 46, 46, 13);
  ctx.restore();
}

// 金色印章：外圈、虛線內圈、中央星與「創星季 2026」
function drawSeal(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number, label: string) {
  ctx.save();
  // 緞帶尾
  ctx.fillStyle = '#9a3412';
  for (const dir of [-1, 1]) {
    ctx.beginPath();
    ctx.moveTo(cx + dir * r * 0.25, cy + r * 0.6);
    ctx.lineTo(cx + dir * r * 0.75, cy + r * 1.55);
    ctx.lineTo(cx + dir * r * 0.5, cy + r * 1.4);
    ctx.lineTo(cx + dir * r * 0.35, cy + r * 1.65);
    ctx.lineTo(cx + dir * r * 0.0, cy + r * 0.75);
    ctx.closePath();
    ctx.fill();
  }
  // 鋸齒外緣
  ctx.fillStyle = goldGradient(ctx, cx - r, cy - r, cx + r, cy + r);
  ctx.beginPath();
  const teeth = 36;
  for (let i = 0; i < teeth * 2; i++) {
    const rr = i % 2 === 0 ? r : r * 0.93;
    const a = (i * Math.PI) / teeth;
    const x = cx + rr * Math.cos(a);
    const y = cy + rr * Math.sin(a);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,248,225,0.9)';
  ctx.lineWidth = 3;
  ctx.setLineDash([8, 8]);
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.78, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = '#fff8e1';
  drawStar(ctx, cx, cy - r * 0.18, r * 0.26);
  ctx.textAlign = 'center';
  ctx.font = `900 ${Math.round(r * 0.22)}px ${SERIF}`;
  ctx.fillText(label, cx, cy + r * 0.32);
  ctx.font = `700 ${Math.round(r * 0.14)}px ${SANS}`;
  ctx.fillText('2026', cx, cy + r * 0.54);
  ctx.restore();
}

// 緞帶橫幅（獎項名稱）
function drawRibbon(ctx: CanvasRenderingContext2D, cx: number, cy: number, text: string) {
  ctx.save();
  ctx.font = `900 64px ${SERIF}`;
  const spaced = text.length <= 3 ? text.split('').join('　') : text;
  const tw = ctx.measureText(spaced).width;
  const w = Math.max(tw + 160, 420);
  const h = 104;
  const x0 = cx - w / 2;
  const y0 = cy - h / 2;
  // 兩側燕尾
  ctx.fillStyle = '#7c2d12';
  for (const dir of [-1, 1]) {
    const ex = dir < 0 ? x0 : x0 + w;
    ctx.beginPath();
    ctx.moveTo(ex, y0 + 18);
    ctx.lineTo(ex + dir * 70, y0 + 18);
    ctx.lineTo(ex + dir * 44, y0 + 18 + h / 2);
    ctx.lineTo(ex + dir * 70, y0 + 18 + h);
    ctx.lineTo(ex, y0 + 18 + h);
    ctx.closePath();
    ctx.fill();
  }
  const g = ctx.createLinearGradient(x0, y0, x0, y0 + h);
  g.addColorStop(0, '#c2410c');
  g.addColorStop(1, '#9a3412');
  ctx.fillStyle = g;
  ctx.fillRect(x0, y0, w, h);
  ctx.strokeStyle = '#f3d488';
  ctx.lineWidth = 3;
  ctx.strokeRect(x0 + 10, y0 + 10, w - 20, h - 20);
  ctx.fillStyle = '#fff8e1';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(spaced, cx, cy + 3);
  ctx.restore();
}

export function renderCertificateCanvas(c: CertificateData, issuedAt?: string): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  const isAward = c.kind === 'award';

  // 底色：暖米色放射漸層
  const bg = ctx.createRadialGradient(W / 2, H * 0.42, 120, W / 2, H / 2, H * 0.75);
  bg.addColorStop(0, '#fffdf6');
  bg.addColorStop(1, '#f4e6c8');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // 浮水印：品牌交會的 X
  ctx.save();
  ctx.globalAlpha = 0.035;
  ctx.strokeStyle = '#b45309';
  ctx.lineCap = 'round';
  ctx.lineWidth = 150;
  ctx.beginPath();
  ctx.moveTo(W * 0.22, H * 0.3);
  ctx.lineTo(W * 0.78, H * 0.78);
  ctx.moveTo(W * 0.78, H * 0.3);
  ctx.lineTo(W * 0.22, H * 0.78);
  ctx.stroke();
  ctx.restore();

  // 外框：金色漸層粗框＋細內框＋框角
  ctx.strokeStyle = goldGradient(ctx, 0, 0, W, H);
  ctx.lineWidth = 18;
  ctx.strokeRect(54, 54, W - 108, H - 108);
  ctx.strokeStyle = GOLD_LIGHT;
  ctx.lineWidth = 2;
  ctx.strokeRect(86, 86, W - 172, H - 172);
  drawCorner(ctx, 110, 110, 1, 1);
  drawCorner(ctx, W - 110, 110, -1, 1);
  drawCorner(ctx, 110, H - 110, 1, -1);
  drawCorner(ctx, W - 110, H - 110, -1, -1);

  ctx.textBaseline = 'alphabetic';

  // 品牌字標：Idea（深色）＋ X（琥珀）
  ctx.font = `900 72px ${SANS}`;
  const ideaW = ctx.measureText('Idea').width;
  const xW = ctx.measureText('X').width;
  const brandLeft = W / 2 - (ideaW + xW) / 2;
  ctx.textAlign = 'left';
  ctx.fillStyle = INK;
  ctx.fillText('Idea', brandLeft, 300);
  ctx.fillStyle = '#d97706';
  ctx.fillText('X', brandLeft + ideaW, 300);
  ctx.textAlign = 'center';
  ctx.fillStyle = MUTED;
  ctx.font = `600 26px ${SANS}`;
  (ctx as any).letterSpacing = '8px';
  ctx.fillText('STAR SEASON 2026 · INNOVATION CHALLENGE', W / 2, 360);
  (ctx as any).letterSpacing = '0px';
  ctx.font = `500 32px ${SANS}`;
  ctx.fillText('IdeaX 創點子・創星季 2026 創新競賽', W / 2, 412);

  // 標題
  let y = isAward ? 650 : 690;
  ctx.font = `900 ${isAward ? 200 : 168}px ${SERIF}`;
  ctx.fillStyle = isAward ? goldGradient(ctx, W / 2 - 300, y - 180, W / 2 + 300, y) : INK;
  ctx.fillText(isAward ? '獎　狀' : '參賽證明', W / 2, y);
  if (isAward) {
    y += 135;
    drawRibbon(ctx, W / 2, y, c.title);
    y += 40;
  } else {
    y += 40;
  }
  y += 70;
  drawDivider(ctx, W / 2, y, 260);

  // 受證人
  y += 130;
  ctx.fillStyle = MUTED;
  ctx.font = `500 44px ${SERIF}`;
  ctx.fillText('茲證明', W / 2, y);
  y += 140;
  ctx.fillStyle = INK;
  ctx.font = `800 110px ${SERIF}`;
  const name = c.recipientName || '參賽者';
  ctx.fillText(name, W / 2, y);
  const nameW = Math.min(ctx.measureText(name).width + 200, W - 400);
  ctx.strokeStyle = goldGradient(ctx, W / 2 - nameW / 2, 0, W / 2 + nameW / 2, 0);
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(W / 2 - nameW / 2, y + 38);
  ctx.lineTo(W / 2 + nameW / 2, y + 38);
  ctx.stroke();
  y += 38;
  if (c.teamName && c.teamName !== c.recipientName) {
    y += 75;
    ctx.fillStyle = MUTED;
    ctx.font = `500 42px ${SERIF}`;
    ctx.fillText(`團隊：${c.teamName}`, W / 2, y);
  }

  // 內文（不列獎品內容）
  y += 140;
  ctx.fillStyle = INK;
  ctx.font = `500 50px ${SERIF}`;
  const lines = wrapLines(ctx, bodyText(c), W - 440).slice(0, 8);
  for (const ln of lines) {
    ctx.fillText(ln, W / 2, y);
    y += 92;
  }

  // 頁尾：左側主辦與日期、右側金色印章
  const footY = H - 400;
  ctx.textAlign = 'left';
  ctx.fillStyle = INK;
  ctx.font = `700 44px ${SERIF}`;
  ctx.fillText('主辦單位', 230, footY);
  ctx.font = `800 52px ${SERIF}`;
  ctx.fillText('IdeaX 創點子團隊', 230, footY + 76);
  ctx.fillStyle = MUTED;
  ctx.font = `500 38px ${SERIF}`;
  ctx.fillText(toRocDate(issuedAt), 230, footY + 146);
  drawSeal(ctx, W - 380, footY + 20, isAward ? 150 : 120, '創星季');

  // 證書編號（小字）
  ctx.textAlign = 'center';
  ctx.fillStyle = '#a8a29e';
  ctx.font = `500 24px ${SANS}`;
  ctx.fillText(`No. ${c.certNo}`, W / 2, H - 140);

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
  const canvas = renderCertificateCanvas(c, issuedAt);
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

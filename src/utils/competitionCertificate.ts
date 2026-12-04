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

const W = 2339; // A4 橫式 200dpi
const H = 1654;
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
  for (const tk of tokens) {
    const next = line + tk;
    if (ctx.measureText(next).width > maxWidth && line.trim()) {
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

export function renderCertificateCanvas(c: CertificateData, issuedAt?: string): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  const isAward = c.kind === 'award';

  // 底色與邊框
  ctx.fillStyle = '#fffbf2';
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = GOLD;
  ctx.lineWidth = 10;
  ctx.strokeRect(60, 60, W - 120, H - 120);
  ctx.strokeStyle = GOLD_LIGHT;
  ctx.lineWidth = 3;
  ctx.strokeRect(90, 90, W - 180, H - 180);
  // 四角裝飾
  ctx.fillStyle = GOLD;
  for (const [x, y] of [[90, 90], [W - 90, 90], [90, H - 90], [W - 90, H - 90]]) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(Math.PI / 4);
    ctx.fillRect(-16, -16, 32, 32);
    ctx.restore();
  }

  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';

  // 品牌字標：Idea（深色）＋ X（琥珀）
  ctx.font = `900 64px ${SANS}`;
  const ideaW = ctx.measureText('Idea').width;
  const xW = ctx.measureText('X').width;
  const brandLeft = W / 2 - (ideaW + xW) / 2;
  ctx.textAlign = 'left';
  ctx.fillStyle = INK;
  ctx.fillText('Idea', brandLeft, 230);
  ctx.fillStyle = '#d97706';
  ctx.fillText('X', brandLeft + ideaW, 230);
  ctx.textAlign = 'center';
  ctx.fillStyle = MUTED;
  ctx.font = `500 30px ${SANS}`;
  ctx.fillText('IdeaX 創點子・創星季 2026 創新競賽', W / 2, 285);

  // 標題
  ctx.fillStyle = INK;
  ctx.font = `900 150px ${SERIF}`;
  const titleY = isAward ? 470 : 560; // 參賽證明內容較少，整體往下置中
  ctx.fillText(isAward ? '獎　狀' : '參賽證明', W / 2, titleY);

  let y = titleY;
  if (isAward) {
    ctx.fillStyle = GOLD;
    ctx.font = `800 64px ${SERIF}`;
    ctx.fillText(c.title, W / 2, 575);
    y = 575;
  }

  // 受證人
  ctx.fillStyle = MUTED;
  ctx.font = `500 40px ${SERIF}`;
  ctx.fillText('茲證明', W / 2, y + 105);
  ctx.fillStyle = INK;
  ctx.font = `800 92px ${SERIF}`;
  ctx.fillText(c.recipientName || '參賽者', W / 2, y + 215);
  const nameW = Math.min(ctx.measureText(c.recipientName || '參賽者').width + 160, W - 600);
  ctx.strokeStyle = GOLD_LIGHT;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(W / 2 - nameW / 2, y + 245);
  ctx.lineTo(W / 2 + nameW / 2, y + 245);
  ctx.stroke();
  y += 245;
  if (c.teamName && c.teamName !== c.recipientName) {
    ctx.fillStyle = MUTED;
    ctx.font = `500 38px ${SERIF}`;
    ctx.fillText(`團隊：${c.teamName}`, W / 2, y + 60);
    y += 60;
  }

  // 內文
  ctx.fillStyle = INK;
  ctx.font = `500 44px ${SERIF}`;
  const maxW = W - 560;
  const lines = wrapLines(ctx, bodyText(c), maxW).slice(0, 5);
  y += 95;
  for (const ln of lines) {
    ctx.fillText(ln, W / 2, y);
    y += 68;
  }

  if (isAward && c.rewardText) {
    ctx.fillStyle = GOLD;
    ctx.font = `700 38px ${SERIF}`;
    const rl = wrapLines(ctx, `獎勵內容：${c.rewardText}`, maxW).slice(0, 2);
    y += 10;
    for (const ln of rl) {
      ctx.fillText(ln, W / 2, y);
      y += 58;
    }
  }

  // 頁尾：主辦單位、日期、證書編號與查驗網址
  ctx.textAlign = 'left';
  ctx.fillStyle = INK;
  ctx.font = `700 38px ${SERIF}`;
  ctx.fillText('主辦單位：IdeaX 創點子團隊', 200, H - 230);
  ctx.font = `500 34px ${SERIF}`;
  ctx.fillStyle = MUTED;
  ctx.fillText(toRocDate(issuedAt), 200, H - 170);

  ctx.textAlign = 'right';
  ctx.fillStyle = MUTED;
  ctx.font = `600 30px ${SANS}`;
  ctx.fillText(`證書編號：${c.certNo}`, W - 200, H - 230);
  ctx.font = `400 24px ${SANS}`;
  ctx.fillText(`查驗：${CERT_VERIFY_BASE}${c.certNo}`, W - 200, H - 175);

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

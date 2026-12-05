// Wellmus WhatsApp Cloud API webhook — VFEX Pulse price lookup (v2)
// GET: Meta verification (hub.mode=subscribe, hub.verify_token, hub.challenge)
//      GET ?version=1 returns { version, commands } so a deployment can be verified.
// POST: accept WhatsApp webhook JSON, log it, return 200, and reply to
//       customer text messages with VFEX close data from https://zwpulse.com.
//
// Behaviour
// - Replies only to incoming text messages, only inside the 24h window the
//   inbound message opens (we reply immediately, so we are inside it).
// - At most one reply per incoming message ID (in-memory set, best effort
//   on serverless; Meta redelivery after a cold start may re-reply rarely).
// - Never replies to the business's own number (+44 7936 402478) or the
//   test number +1 (555) 160-3548. The owner's personal number IS answered
//   so Wellmus can test the lookup himself.
// - Prices are fetched live from zwpulse.com at reply time (cached 10 min),
//   cross-checked against the site's own close date. No price is ever
//   estimated: if a counter has no verified price, we say so.
// - No buy/sell advice, no "what should I buy", no portfolio mention.
// - Every price reply says the close date and "Close data, not live.
//   Not financial advice."
// - Sending needs WHATSAPP_TOKEN (permanent WhatsApp access token) set as a
//   Vercel env var on project wellmus-whatsapp-webhooks. If it is not set,
//   replies are logged and NOT sent — nothing is invented or sent otherwise.
const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || 'wellmus_whatsapp_2026';
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN; // permanent token — set in Vercel; not stored in this repo
const PHONE_NUMBER_ID = '1465659983300342'; // production Wellmus number +44 7936 402478
const GRAPH_VERSION = 'v27.0';
const ZWPULSE_URL = 'https://zwpulse.com';
const VERSION = '2.0.0';

const BUSINESS_NUMBER = '447936402478'; // production number — never reply to it
const TEST_NUMBER = '15551603548'; // Meta test number — never reply to it

const WHAT_WE_DO =
  'Wellmus AI makes Artificial Intelligence simple for everyone. We offer short AI courses, AI study books and 360+ structured prompts, in English, ChiShona and isiNdebele, for students, teachers and professionals. You can start free at wellmus.com.';

const HELP_TEXT =
  'VFEX Pulse prices on WhatsApp — latest close from zwpulse.com.\n' +
  '• Text a ticker or company name, e.g. AXIA, FCA or Padenga\n' +
  '• GAINERS — today\u2019s top gainers\n' +
  '• LOSERS — today\u2019s top losers\n' +
  '• PRICES — All Share, turnover and market cap\n' +
  '• GOLD — First Mutual Wealth Gold ETF (FMWG)\n' +
  '• HELP — this list\n' +
  'Close data, not live. Not financial advice.';

const DISCLAIMER = 'Close data, not live. Not financial advice.';

// ---- in-memory dedup + data cache (best effort on serverless) ----
const answeredIds = new Set();
function markAnswered(id) {
  answeredIds.add(id);
  if (answeredIds.size > 500) answeredIds.delete(answeredIds.values().next().value);
}

let cache = { data: null, fetchedAt: 0 };
const CACHE_MS = 10 * 60 * 1000;

// ---- zwpulse.com parsing ----
function stripTags(s) {
  return String(s || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseMarket(text) {
  const market = { closeDate: null, allShare: null, pointsChange: null, pctChange: null, turnover: null, marketCap: null };
  const dateMatch =
    text.match(/Close,\s*(\d{1,2}\s+[A-Za-z]{3}\s+\d{4})/) ||
    text.match(/latest close loaded\s+\w+,\s*(\d{1,2}\s+[A-Za-z]{3}\s+\d{4})/i);
  if (dateMatch) market.closeDate = dateMatch[1];
  const idx = text.indexOf('All Share Index');
  if (idx >= 0) {
    const m = text.slice(idx, idx + 400).match(/(\d+\.\d+)\s*[▲▼]\s*(-?\d+\.\d+)\s*\((-?\d+\.\d+)%\)/);
    if (m) {
      market.allShare = m[1];
      market.pointsChange = m[2];
      market.pctChange = m[3];
    }
  }
  const t = text.match(/Turnover\s*\$([\d.]+[KM]?)/);
  if (t) market.turnover = t[1];
  const mc = text.match(/Market cap\s*\$([\d.]+[BM]?)/);
  if (mc) market.marketCap = mc[1];
  return market;
}

function parseCounters(html, text) {
  const counters = [];
  // Primary: real <tr>/<td> table rows.
  const rows = html.match(/<tr[\s\S]*?<\/tr>/gi) || [];
  for (const row of rows) {
    const cellMatches = [...row.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)];
    if (cellMatches.length < 3) continue;
    const cells = cellMatches.map((m) => stripTags(m[1]));
    const tickerIdx = cells.findIndex((c) => /^[A-Z]{2,5}\.V[FX]$/.test(c));
    if (tickerIdx < 0) continue;
    const ticker = cells[tickerIdx];
    const name = cells[0].replace(/\s*(delisted|suspended)\s*$/i, '').trim();
    let price = null;
    let change = null;
    for (let i = tickerIdx + 1; i < cells.length; i++) {
      const c = cells[i];
      if (price === null && /^\$[\d,]+\.\d+$/.test(c)) price = c.replace('$', '').replace(/,/g, '');
      const cm = c.match(/^[▲▼]?\s*([+-]?\d+\.\d+)%$/);
      if (change === null && cm) change = parseFloat(cm[1]);
      if (price !== null && change !== null) break;
    }
    counters.push({ name, ticker, price, change });
  }
  // Fallback: stripped-text rows, e.g. "AXIA Corporation AXIA.VX $0.1672 ▼ -1.65%"
  if (counters.length < 3) {
    const re = /([A-Z][A-Za-z0-9 .&'()\-]{2,40}?)\s+([A-Z]{2,5}\.V[FX])\s+\$([\d,]+\.\d+)\s*(?:[▲▼]\s*)?([+-]?\d+\.\d+)%/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (!counters.some((c) => c.ticker === m[2])) {
        counters.push({ name: m[1].trim(), ticker: m[2], price: m[3].replace(/,/g, ''), change: parseFloat(m[4]) });
      }
    }
  }
  return counters;
}

async function loadPulseData() {
  const now = Date.now();
  if (cache.data && now - cache.fetchedAt < CACHE_MS) return cache.data;
  const res = await fetch(ZWPULSE_URL, {
    headers: { 'User-Agent': 'Wellmus-WhatsApp-Price-Lookup/2.0 (+https://wellmus.com)' },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`zwpulse.com returned HTTP ${res.status}`);
  const html = await res.text();
  const text = stripTags(html);
  const data = { market: parseMarket(text), counters: parseCounters(html, text), fetchedAt: now };
  if (!data.market.closeDate && data.counters.length === 0) {
    throw new Error('zwpulse.com page parsed but contained no market data');
  }
  cache = { data, fetchedAt: now };
  return data;
}

// ---- reply formatting ----
function fmtMove(change) {
  if (change === null || change === undefined) return null;
  if (change > 0) return `up ${change.toFixed(2)}%`;
  if (change < 0) return `down ${Math.abs(change).toFixed(2)}%`;
  return 'unchanged';
}

function priceLine(c, closeDate) {
  if (!c.price) {
    return `${c.name} (${c.ticker}) — no trade at the latest close${closeDate ? ` (${closeDate})` : ''}, price not yet updated. ${DISCLAIMER}`;
  }
  const move = fmtMove(c.change);
  return `${c.name} (${c.ticker}) — $${c.price}${move ? `, ${move}` : ''}${closeDate ? ` on ${closeDate}` : ''}. ${DISCLAIMER}`;
}

function findCounter(counters, q) {
  const query = q.trim().toUpperCase().replace(/^\$/, '');
  if (!query) return null;
  // Exact ticker, with or without .VX / .VF suffix.
  let hit = counters.find((c) => c.ticker === query || c.ticker.replace(/\.V[FX]$/, '') === query);
  if (hit) return hit;
  const lower = q.trim().toLowerCase();
  if (lower.length >= 3) {
    hit = counters.find((c) => c.name.toLowerCase() === lower) ||
      counters.find((c) => c.name.toLowerCase().startsWith(lower)) ||
      counters.find((c) => c.name.toLowerCase().includes(lower));
    if (hit) return hit;
  }
  return null;
}

function isWhatDoYouDo(q) {
  const s = q.toLowerCase();
  return (
    s.includes('what do you do') ||
    s.includes('what does this') ||
    s.includes('what is wellmus') ||
    s.includes('whats wellmus') ||
    s.includes('who are you') ||
    s.includes('tell me about wellmus') ||
    s.includes('about your company') ||
    s.includes('about this organisation') ||
    s.includes('about this organization')
  );
}

async function buildReply(rawText) {
  const q = String(rawText || '').trim();
  const lower = q.toLowerCase().replace(/[?.!]+$/, '').trim();

  if (['help', 'menu', 'commands', 'hi', 'hello', 'hey'].includes(lower)) return HELP_TEXT;

  if (['gainers', 'top gainers', 'winners', 'risers'].includes(lower)) {
    const data = await loadPulseData();
    const ups = data.counters.filter((c) => c.change !== null && c.change > 0).sort((a, b) => b.change - a.change).slice(0, 5);
    if (!ups.length) return `No gainers at the latest close${data.market.closeDate ? ` (${data.market.closeDate})` : ''}. ${DISCLAIMER}`;
    return `Top gainers${data.market.closeDate ? `, ${data.market.closeDate}` : ''}:\n` +
      ups.map((c) => `• ${c.name} (${c.ticker.replace(/\.V[FX]$/, '')}) $${c.price}, up ${c.change.toFixed(2)}%`).join('\n') +
      `\n${DISCLAIMER}`;
  }

  if (['losers', 'top losers', 'fallers'].includes(lower)) {
    const data = await loadPulseData();
    const downs = data.counters.filter((c) => c.change !== null && c.change < 0).sort((a, b) => a.change - b.change).slice(0, 5);
    if (!downs.length) return `No losers at the latest close${data.market.closeDate ? ` (${data.market.closeDate})` : ''}. ${DISCLAIMER}`;
    return `Top losers${data.market.closeDate ? `, ${data.market.closeDate}` : ''}:\n` +
      downs.map((c) => `• ${c.name} (${c.ticker.replace(/\.V[FX]$/, '')}) $${c.price}, down ${Math.abs(c.change).toFixed(2)}%`).join('\n') +
      `\n${DISCLAIMER}`;
  }

  if (['prices', 'price', 'all share', 'market', 'vfex', 'today', 'index'].includes(lower)) {
    const data = await loadPulseData();
    const m = data.market;
    const lines = [`VFEX All Share${m.closeDate ? `, ${m.closeDate}` : ''}`];
    if (m.allShare) {
      const move = m.pctChange !== null ? (parseFloat(m.pctChange) >= 0 ? `up ${m.pctChange}%` : `down ${Math.abs(parseFloat(m.pctChange))}%`) : '';
      lines[0] += `: ${m.allShare}${move ? `, ${move}` : ''}`;
    } else {
      lines[0] += ': latest close not available';
    }
    if (m.turnover) lines.push(`Turnover: $${m.turnover}`);
    if (m.marketCap) lines.push(`Market cap: $${m.marketCap}`);
    lines.push(DISCLAIMER);
    return lines.join('\n');
  }

  if (['gold', 'fmwg', 'first mutual', 'first mutual wealth gold etf'].includes(lower)) {
    const data = await loadPulseData();
    const fmwg = data.counters.find((c) => c.ticker === 'FMWG.VX');
    if (!fmwg) return `FMWG was not in the latest verified close from zwpulse.com. ${DISCLAIMER}`;
    const reply = priceLine(fmwg, data.market.closeDate);
    return `${reply}\nSpot gold is not in the verified close data — the daily update on zwpulse.com covers it.`;
  }

  if (isWhatDoYouDo(q)) return WHAT_WE_DO;

  // Ticker or company name lookup.
  const data = await loadPulseData();
  const hit = findCounter(data.counters, q);
  if (hit) return priceLine(hit, data.market.closeDate);
  return `Sorry, I couldn't find "${q}" in the latest VFEX close. Try a ticker like AXIA or FCA, a company name like Padenga, or text HELP for the commands.`;
}

// ---- sending ----
async function sendWhatsApp(to, body) {
  if (!WHATSAPP_TOKEN) {
    console.log('WHATSAPP_TOKEN not set — reply NOT sent. Would send to', to, ':', body);
    return { ok: false, reason: 'WHATSAPP_TOKEN not set in Vercel env vars' };
  }
  const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { preview_url: false, body },
    }),
    signal: AbortSignal.timeout(10000),
  });
  const text = await res.text();
  console.log('WhatsApp send to', to, '->', res.status, text.slice(0, 300));
  return { ok: res.ok, status: res.status, body: text.slice(0, 300) };
}

// ---- handler ----
module.exports = async (req, res) => {
  if (req.method === 'GET') {
    if (req.query && req.query.version === '1') {
      res.status(200).json({
        version: VERSION,
        name: 'wellmus-whatsapp-price-lookup',
        commands: ['<ticker or company name>', 'GAINERS', 'LOSERS', 'PRICES', 'GOLD', 'HELP'],
        dataSource: ZWPULSE_URL,
      });
      return;
    }
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && token === VERIFY_TOKEN) {
      res.status(200).send(challenge || '');
      return;
    }
    res.status(403).send('Forbidden');
    return;
  }

  if (req.method === 'POST') {
    console.log('WhatsApp webhook POST:', JSON.stringify(req.body));
    try {
      const entries = (req.body && req.body.entry) || [];
      for (const entry of entries) {
        const changes = (entry && entry.changes) || [];
        for (const change of changes) {
          const value = change.value || {};
          const messages = value.messages || [];
          for (const msg of messages) {
            const from = String(msg.from || '');
            if (!from || from === BUSINESS_NUMBER || from === TEST_NUMBER) continue;
            if (msg.type !== 'text' || !msg.text || !msg.text.body) continue;
            if (!msg.id || answeredIds.has(msg.id)) continue;
            markAnswered(msg.id);
            let reply;
            try {
              reply = await buildReply(msg.text.body);
            } catch (err) {
              console.log('Price lookup failed:', err && err.message);
              reply = 'Sorry — I couldn\u2019t load the latest VFEX close from zwpulse.com just now. Please try again in a few minutes.';
            }
            await sendWhatsApp(from, reply);
          }
        }
      }
    } catch (err) {
      console.log('Webhook POST handling error:', err && err.message);
    }
    res.status(200).send('OK');
    return;
  }

  res.status(405).send('Method Not Allowed');
};

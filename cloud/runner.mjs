import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { loadKey, encrypt, decrypt } from './lib/crypto.mjs';

const SITE = 'https://fish.pipiwangcom.com/';
const OUT_DIR = path.resolve('out');
const MAX_MINUTES = Number(process.env.MAX_MINUTES || 240);
const WRAP_UP_BEFORE_MIN = 12;
const PAGE_LOG = process.env.PAGE_LOG === '1';

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 可外置配置: GitHub Variables(LOCK_TOP_MAP/LOW_MAP_MIN_CAP/MAX_CASTS_PER_DAY/DAILY_RUNTIME_MIN/REED_BAIT_MIN)
// 改参数不用再重新加密推送脚本
function cfgOverrides() {
  const o = {};
  const num = (k, name) => { const v = process.env[name]; if (v !== undefined && !isNaN(Number(v))) o[k] = Number(v); };
  if (process.env.LOCK_TOP_MAP !== undefined) o.lockTopMap = process.env.LOCK_TOP_MAP === 'true';
  num('lowMapMinCap', 'LOW_MAP_MIN_CAP');
  num('maxCastsPerDay', 'MAX_CASTS_PER_DAY');
  num('dailyRuntimeMin', 'DAILY_RUNTIME_MIN');
  num('reedBaitMin', 'REED_BAIT_MIN');
  return o;
}

// 主站 API 域名: 根域优先, img 兜底 (2026-12-14 域名迁移兼容)
const PAPIS = ['https://pipiwangcom.com', 'https://img.pipiwangcom.com'];
const PUA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const hex = n => Array.from({ length: n }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');

async function papi(token, path, method = 'GET', body, _i = 0) {
  const base = PAPIS[_i % PAPIS.length];
  let r, text = '';
  try {
    r = await fetch(base + path, {
      method,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'User-Agent': PUA },
      body: body ? JSON.stringify(body) : undefined,
    });
    text = await r.text();
  } catch (e) {
    if (_i + 1 < PAPIS.length) return papi(token, path, method, body, _i + 1);
    return { status: 0, json: null, text: String(e.message || e) };
  }
  // 404/5xx 且还有备用域名时切换重试 (签到/draw 有幂等键, 安全)
  if ((r.status === 404 || r.status >= 500) && _i + 1 < PAPIS.length) {
    return papi(token, path, method, body, _i + 1);
  }
  let json = null;
  try { json = JSON.parse(text); } catch { }
  return { status: r.status, json, text, base };
}

async function dailyTasks(token) {
  try {
    const c = await papi(token, '/api/v1/pc/checkin', 'POST', {});
    if (c.status === 200 && c.json) log('task checkin already=' + c.json.already + ' granted=' + c.json.grantedPoints + ' total=' + c.json.checkinPoints);
    else log('task checkin http=' + c.status);
  } catch (e) { log('task checkin err ' + String(e.message).slice(0, 60)); }

  try {
    const st = await papi(token, '/api/v1/games/fruit-slots/state');
    if (st.status !== 200 || !st.json) { log('task slots state http=' + st.status); return; }
    let d = st.json;
    const before = d.points;
    let spins = 0, net = 0;
    while (d.remainingToday > 0 && spins < 20 && d.nextRound) {
      const round = d.nextRound;
      const body = {
        roundId: round.id, requestId: hex(32), clientSeed: hex(64),
        commitment: round.commitment, rulesHash: round.rulesHash, signature: round.signature,
      };
      let r = await papi(token, '/api/v1/games/fruit-slots/draw', 'POST', body);
      if (r.status === 429) { await sleep(4000); r = await papi(token, '/api/v1/games/fruit-slots/draw', 'POST', body); }
      if (r.status !== 200 || !r.json) { log('task slots draw http=' + r.status); break; }
      d = r.json;
      const pts = d.result?.prize?.points ?? 0;
      spins++; net += pts - 20;
      if (d.remainingToday > 0) await sleep(2200);
    }
    log('task slots spins=' + spins + ' net=' + net + ' left=' + d.remainingToday + ' pts=' + before + '->' + d.points);
  } catch (e) { log('task slots err ' + String(e.message).slice(0, 60)); }
}

function must(name) {
  const v = process.env[name];
  if (!v) throw new Error('missing env ' + name);
  return v;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const key = loadKey(must('FISH_BOT_KEY'));
  const botEnc = process.env.FISH_BOT_ENC || fs.readFileSync(path.resolve('assets', 'bot.enc'), 'utf8');
  const botSource = decrypt(botEnc.trim(), key);
  if (!botSource.includes('__fishBot')) throw new Error('payload check failed');
  log('payload ok', botSource.length);

  let stateBlob = '';
  let stateFrom = 'none';
  try {
    stateBlob = fs.readFileSync(path.resolve('out', 'state.enc'), 'utf8');
    stateFrom = 'cache';
  } catch {
    if (process.env.FISH_STATE_ENC) { stateBlob = process.env.FISH_STATE_ENC; stateFrom = 'seed'; }
  }
  let state = null;
  try {
    if (!stateBlob) throw new Error('no state');
    state = JSON.parse(decrypt(stateBlob.trim(), key));
    if (state && state.ok === false) { log('state stale, ignore'); state = null; stateFrom = 'stale'; }
    else log('state ok (' + stateFrom + ') cookies ' + (state.cookies || []).length + ' origins ' + (state.origins || []).length);
  } catch (e) {
    log('state unusable', e.message);
  }

  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
      '--mute-audio', '--enable-unsafe-swiftshader',
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows', '--disable-features=CalculateNativeWinOcclusion',
      '--disable-blink-features=AutomationControlled',
    ],
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    storageState: state || undefined,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browser.version()} Safari/537.36`,
  });

  await context.route('**/*', route => {
    const type = route.request().resourceType();
    if (type === 'media' || type === 'font') return route.abort().catch(() => {});
    return route.continue().catch(() => {});
  });

  const page = await context.newPage();
  context.on('page', p => { try { log('new page ' + new URL(p.url()).href.slice(0, 90)); } catch { } });
  page.on('request', r => {
    try {
      const u = r.url();
      if (/oauth|passport|\/login|\/sso|authorize/i.test(u)) log('req ' + r.method() + ' ' + u.slice(0, 110));
    } catch { }
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  }).catch(() => {});

  if (PAGE_LOG) {
    page.on('console', msg => {
      const t = msg.text();
      log('page', t.replace(/%c/g, '').replace(/color:[^;]*;?/g, '').trim());
    });
  }
  page.on('pageerror', () => log('page error'));

  const apiStatus = async p => page.evaluate(async pathname => {
    try {
      const r = await fetch('/api/' + pathname, { credentials: 'same-origin', cache: 'no-store' });
      return r.status;
    } catch { return 0; }
  }, p).catch(() => 0);

  let cdp = await context.newCDPSession(page);
  const ensureCdp = async () => {
    try { await cdp.send('Runtime.enable'); } catch {
      try { cdp = await context.newCDPSession(page); await cdp.send('Runtime.enable'); } catch { }
    }
    return cdp;
  };

  const inject = async why => {
    try {
      const s = await ensureCdp();
      const has = await s.send('Runtime.evaluate', {
        expression: 'typeof window.__fishBot === "object" && !!window.__fishBot',
        returnByValue: true,
      });
      if (has?.result?.value) { log('inject(' + why + ') already'); return true; }
      await s.send('Runtime.evaluate', {
        expression: 'if(window.__fishBot){try{window.__fishBot.forceStop("reload")}catch(e){}delete window.__fishBot;}',
        returnByValue: true,
      });
      await sleep(800);
      const r = await s.send('Runtime.evaluate', {
        expression: botSource,
        returnByValue: false,
        awaitPromise: false,
        userGesture: true,
      });
      const err = r?.exceptionDetails;
      if (err) { log('inject(' + why + ') failed', String(err.text || '').slice(0, 120)); return false; }
      log('inject(' + why + ') ok');
      const _ov = cfgOverrides();
      if (Object.keys(_ov).length) {
        await s.send('Runtime.evaluate', {
          expression: 'try{Object.assign(window.__fishBot.CFG,' + JSON.stringify(_ov) + ')}catch(e){}',
          returnByValue: true,
        });
        log('cfg overrides applied', JSON.stringify(_ov));
      }
      return true;
    } catch (e) {
      log('inject(' + why + ') error', String(e.message).slice(0, 120));
      return false;
    }
  };

  const dumpAuth = async () => {
    try {
      const info = await page.evaluate(() => {
        const els = [...document.querySelectorAll('button,a,[role="button"],input[type="submit"]')];
        return els.map(e => ({
          t: String(e.innerText || e.value || '').trim().slice(0, 16),
          tag: e.tagName,
          href: String(e.getAttribute('href') || '').slice(0, 80),
          oc: String(e.getAttribute('onclick') || '').slice(0, 40),
        })).filter(x => x.t).slice(0, 10);
      });
      log('dom ' + JSON.stringify(info));
    } catch { log('dom fail'); }
  };

  const clickAuth = async () => {
    const order = [/重新授权/, /授权/, /同意|允许/, /继续|确认/, /登录/];
    for (const re of order) {
      try {
        const loc = page.getByRole('button', { name: re }).or(page.getByRole('link', { name: re })).first();
        if (await loc.count()) {
          const label = String(await loc.innerText().catch(() => '')).slice(0, 20);
          await loc.click({ timeout: 6000 }).catch(() => { });
          log('click pw ' + label);
          return true;
        }
      } catch { }
    }
    const t = await page.evaluate(() => {
      const w = [/重新授权/, /授权/, /同意|允许/, /进入|继续|确认/, /登录/];
      const els = [...document.querySelectorAll('button,a,[role="button"],input[type="submit"]')];
      for (const re of w) {
        for (const e of els) {
          const s = String(e.innerText || e.value || '').trim();
          if (s && re.test(s)) { e.click(); return s.slice(0, 20); }
        }
      }
      return '';
    }).catch(() => '');
    log('click js ' + (t || 'none'));
    return !!t;
  };

  const ensureLogin = async why => {
    if (await apiStatus('fishing/current') === 200) return true;
    log('session lost (' + why + ')');
    for (let round = 0; round < 2; round++) {
      await page.goto(SITE.replace(/\/$/, '') + '/auth/start', { waitUntil: 'domcontentloaded' }).catch(() => {});
      await sleep(2500);
      const host = (() => { try { return new URL(page.url()).host; } catch { return '?'; } })();
      log('login page host=' + host);
      if (host !== 'fish.pipiwangcom.com') {
        await dumpAuth();
        await clickAuth();
        await sleep(4000);
      }
      for (let i = 0; i < 12; i++) {
        await sleep(3000);
        if (await apiStatus('fishing/current') === 200) { log('session restored'); return true; }
      }
      log('retry login ' + (round + 1));
    }
    // linux.do OAuth 兜底已移除: connect.linux.do 被 CF 挡死(2026-11-18 实测), 每次失败白等 2 分钟
    log('login unrecoverable this round');
    return false;
  };

  log('open');
  await page.goto(SITE, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => log('goto failed', e.message));
  await sleep(6000);

  if (!(await ensureLogin('boot'))) {
    log('abort');
    await browser.close();
    process.exit(2);
  }

  await inject('boot');
  await sleep(5000);

  // 令牌查找兼容主站域名迁移: img.pipiwangcom.com -> pipiwangcom.com (2026-12-14)
  // 遍历所有 origin 找 pipi_pc_token, 优先根域, 兼容旧 img; 不再写死 includes('img')
  const findParentToken = () => {
    const origins = state?.origins || [];
    const pick = o => (o?.localStorage || []).find(i => i.name === 'pipi_pc_token')?.value || '';
    const root = origins.find(o => /^https:\/\/pipiwangcom\.com\/?$/.test(o.origin));
    let tok = pick(root);
    if (tok) { log('token from root origin'); return tok; }
    const img = origins.find(o => o.origin.includes('img.pipiwangcom.com'));
    tok = pick(img);
    if (tok) { log('token from img origin (legacy)'); return tok; }
    for (const o of origins) { tok = pick(o); if (tok) { log('token from ' + o.origin); return tok; } }
    return '';
  };
  const ptoken = findParentToken();
  if (ptoken) await dailyTasks(ptoken);
  else log('no parent token, skip tasks');

  const deadline = Date.now() + MAX_MINUTES * 60000;
  const wrapUpMin = Math.max(1, Math.min(WRAP_UP_BEFORE_MIN, Math.floor(MAX_MINUTES / 3)));
  const wrapAt = deadline - wrapUpMin * 60000;
  let reloads = 0;
  let lastCasts = -1;
  let stallSince = 0;
  let lastAuthCheck = Date.now();
  let lastRenew = Date.now();
  let loginOk = true;

  while (Date.now() < wrapAt) {
    await sleep(60000);

    if (Date.now() - lastAuthCheck > 10 * 60000) {
      lastAuthCheck = Date.now();
      if (await apiStatus('fishing/current') !== 200) {
        if (!(await ensureLogin('hb'))) { loginOk = false; log('login unrecoverable'); break; }
        await inject('after-login');
        continue;
      }
    }

    const st = await page.evaluate(() => {
      const b = window.__fishBot;
      if (!b) return 'missing';
      return JSON.stringify({
        running: b.stats.running,
        inCast: b.inCast === true,
        stopType: b.stats.stopType || '',
        casts: b.stats.casts,
        caught: b.stats.caught,
        lost: b.stats.escaped,
        today: Number(localStorage.getItem('fwb_castsToday') || 0),
        rt: localStorage.getItem('fwb_runtimeToday'),
      });
    }).catch(() => 'fail');

    if (st === 'missing' || st === 'fail') {
      log('hb', st);
      const ok = await inject('hb');
      if (!ok && ++reloads >= 2) {
        await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await sleep(8000);
        if (await ensureLogin('reload')) await inject('reload');
        reloads = 0;
      }
      continue;
    }

    let info = {};
    try { info = JSON.parse(st); } catch { }
    log('hb run=' + info.running + ' today=' + info.today + ' sess=' + info.casts + ' ok=' + info.caught + ' lost=' + info.lost + ' t=' + info.rt);

    // 会话主动续期: 渔场会话约 3h 过期, bridge 只在会话仍有效时才能续。
    // 每 2h 用独立后台页访问 /auth/start, 在到期前续上, 断链就不会发生。
    // 时机安全: 只在未处于搏鱼(inCast=false)时执行; 续期后校验会话有效性。
    if (Date.now() - lastRenew > 120 * 60000) {
      if (info.inCast) { log('renew deferred (in cast)'); }
      else {
        lastRenew = Date.now();
        try {
          const p2 = await context.newPage();
          await p2.goto(SITE.replace(/\/$/, '') + '/auth/start', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
          await sleep(9000);
          await p2.close().catch(() => {});
          const v = await apiStatus('fishing/current');
          if (v === 200) log('session renewed (proactive), verified');
          else { log('renew verify failed, status=' + v); await ensureLogin('after-renew'); }
        } catch (e) { log('renew fail ' + String(e.message).slice(0, 60)); }
      }
    }

    if (info.running === false) {
      if (info.stopType === 'final') {
        log('finished');
        break;
      }
      log('stopped, retry in 5m');
      await sleep(5 * 60000);
      if (Date.now() < wrapAt) await inject('retry');
      continue;
    }

    if (info.today === lastCasts) {
      if (!stallSince) stallSince = Date.now();
      else if (Date.now() - stallSince > 40 * 60000) {
        log('stall, reload');
        await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await sleep(8000);
        if (!(await ensureLogin('reload'))) break;
        await inject('reload');
        stallSince = 0;
        lastCasts = -1;
      }
    } else {
      lastCasts = info.today;
      stallSince = 0;
    }
  }

  log('wrap up');
  if (await apiStatus('fishing/current') !== 200) loginOk = false;
  await page.evaluate(() => { try { window.__fishBot?.stop('done'); } catch { } }).catch(() => {});
  await sleep(25000);

  const summary = await page.evaluate(() => {
    const s = window.__fishBot?.stats;
    let cl = [];
    try { cl = JSON.parse(localStorage.getItem('fwb_catchLog') || '[]'); } catch { }
    const byRarity = {};
    const byName = {};
    for (const e of cl) {
      const r = Number(e.rarity || 0);
      byRarity[r] = (byRarity[r] || 0) + 1;
      const n = String(e.name || '?');
      byName[n] = (byName[n] || 0) + 1;
    }
    const top = Object.entries(byName).sort((a, b) => b[1] - a[1]).slice(0, 10);
    const out = {
      catchN: cl.length,
      byRarity,
      top,
      today: Number(localStorage.getItem('fwb_castsToday') || 0),
      rt: localStorage.getItem('fwb_runtimeToday'),
    };
    if (s) Object.assign(out, {
      casts: s.casts, caught: s.caught, lost: s.escaped, coins: s.coins,
      stocked: s.stocked, released: s.released, bred: s.bred, errors: s.errors,
      lastError: s.lastError, peak: s.peak || 0, diffPeak: s.diffPeak || {},
      diffCount: s.diffCount || {}, errKinds: s.errKinds || {}, escapeLog: s.escapeLog || [],
    });
    return out;
  }).catch(() => null);
  fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify({ summary, at: new Date().toISOString() }, null, 2));
  log('summary', JSON.stringify(summary));

  if (!loginOk) {
    // 登录失败的 run 不写缓存: 坏缓存会挡住好的 Secret 种子(2026-11-21 实锤)
    log('skip save (login failed, cache/seed untouched)');
  } else try {
    const newState = await context.storageState();
    if (Array.isArray(newState.cookies)) {
      newState.cookies = newState.cookies.filter(c => /pipiwang|linux\.do/.test(c.domain));
    }
    const enc = encrypt(JSON.stringify({ ...newState, ok: loginOk }), key);
    fs.writeFileSync(path.join(OUT_DIR, 'state.enc'), enc);
    log('state saved', enc.length);

    const repo = process.env.FISH_REPO;
    const pat = process.env.GH_PAT;
    if (repo && pat && enc.length < 48000) {
      execFileSync('gh', ['secret', 'set', 'FISH_STATE_ENC', '--repo', repo, '--body', enc], {
        env: { ...process.env, GH_TOKEN: pat }, stdio: 'inherit',
      });
      log('state pushed');
    }
  } catch (e) {
    log('state export failed', e.message);
  }

  await browser.close();
  if (summary && summary.bagStuck) { log('done, bag stuck (manual action needed)'); process.exit(3); }
  if (!loginOk) { log('done, login lost'); process.exit(2); }
  log('done');
}

main().catch(e => { console.error('failed', e); process.exit(1); });

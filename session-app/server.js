// 서바이벌 세션 서버. 의존성 없음(Node 18+). 딜러 노트북에서 실행하고 같은 와이파이의 폰으로 접속한다.
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const R = require("./public/rules.js");

const PORT = Number(process.env.PORT || 3000);
const DATA = process.env.DATA_FILE || path.join(__dirname, "state.json");
const DEALER_PIN = process.env.DEALER_PIN || String(Math.floor(1000 + Math.random() * 9000));
const MAX_GROUP = 3;

// ---------- 상태 ----------
function freshState() {
  return { phase: "lobby", players: {}, order: [], purchases: [], buyCount: {}, log: [], game: null, gameHistory: [], startedAt: Date.now() };
}
let S = freshState();
try { if (fs.existsSync(DATA)) S = Object.assign(freshState(), JSON.parse(fs.readFileSync(DATA, "utf8"))); } catch (e) { console.error("state.json 읽기 실패, 새로 시작:", e.message); }
let saveTimer = null;
function save() { clearTimeout(saveTimer); saveTimer = setTimeout(() => fs.writeFile(DATA, JSON.stringify(S), () => {}), 200); }

const byToken = t => Object.values(S.players).find(p => p.token === t);
const name = id => S.players[id]?.name || "?";
function log(text, pub = true) { S.log.push({ t: Date.now(), text, pub }); if (S.log.length > 300) S.log.shift(); }
function addChips(p, d, why) { p.chips = Math.max(0, p.chips + d); p.chipLog.push({ t: Date.now(), d, why }); }
const chipRange = c => { const lo = Math.floor(c / 5) * 5; return `${lo}~${lo + 4}칩`; };
function infoValue(p, item) {
  if (item === "chips") return chipRange(p.chips);
  if (item === "skill") return p.skill;
  if (item === "companion") return p.group ? `동행 있음` : "혼자 옴";
  return `${p.stats[item]}점`;
}

// ---------- 화면별 데이터 ----------
function publicPlayer(p) {
  const revealed = {};
  for (const k of Object.keys(p.revealed)) revealed[k] = infoValue(p, k);
  return {
    id: p.id, name: p.name, alive: p.alive, tested: p.tested, revival: p.revival, care: p.care,
    pub: p.tested ? { brain: p.stats.brain, guts: p.stats.guts, trust: p.stats.trust, svoType: p.svoType } : null,
    revealed,
  };
}
function publicGame(g, viewerId) {
  if (!g) return null;
  if (g.type === "majority") {
    return { type: g.type, round: g.round, rounds: g.rounds, open: g.open, submitted: Object.keys(g.choices).length,
      eligible: g.eligible.length, mine: viewerId ? g.choices[viewerId] || null : undefined,
      canPlay: viewerId ? g.eligible.includes(viewerId) : false, history: g.history };
  }
  if (g.type === "blackwhite") {
    const side = viewerId === g.a ? "a" : viewerId === g.b ? "b" : null;
    return { type: g.type, a: g.a, b: g.b, aName: name(g.a), bName: name(g.b), round: g.round, score: g.score, over: g.over, winner: g.winner,
      history: g.history.map(h => ({ aColor: h.aColor, bColor: h.bColor, win: h.win })),
      submitted: { a: g.sub.a !== undefined, b: g.sub.b !== undefined },
      side, myTiles: side ? g.tiles[side] : undefined, myHistory: side ? g.history.map(h => h[side]) : undefined };
  }
  return null;
}
function publicView(viewerId) {
  return {
    phase: S.phase, phaseLabel: R.PHASES[S.phase],
    players: S.order.map(id => publicPlayer(S.players[id])),
    log: S.log.filter(l => l.pub).slice(-30),
    game: publicGame(S.game, viewerId),
    reveal: S.phase === "reveal" ? revealData() : null,
  };
}
function playerView(p) {
  const v = publicView(p.id);
  v.me = {
    id: p.id, name: p.name, alive: p.alive, tested: p.tested, chips: p.chips, stats: p.stats, svoType: p.svoType,
    skill: p.skill, mission: p.mission, sold: p.sold, revival: p.revival, chipLog: p.chipLog.slice(-20),
    group: p.group ? true : false,
    bought: S.purchases.filter(x => x.buyer === p.id).map(x => ({ target: name(x.target), item: R.INFO[x.item].label, value: x.value, price: x.price })),
    sellPrice: Object.fromEntries(Object.keys(R.INFO).map(k => [k, 1 + (S.buyCount[p.id]?.[k] || 0)])),
  };
  return v;
}
function dealerView() {
  const v = publicView(null);
  v.all = S.order.map(id => { const p = S.players[id]; return { ...p, token: undefined, groupMates: groupMates(p).map(name) }; });
  v.purchases = S.purchases.map(x => ({ ...x, buyer: name(x.buyer), target: name(x.target), item: R.INFO[x.item].label }));
  v.fullLog = S.log.slice(-80);
  v.rawGame = S.game;
  return v;
}
function groupMates(p) { return p.group ? S.order.filter(id => id !== p.id && S.players[id].group === p.group) : []; }
function revealData() {
  return {
    players: S.order.map(id => { const p = S.players[id]; return { name: p.name, chips: p.chips, stats: p.stats, skill: p.skill, mission: p.mission, mates: groupMates(p).map(name), alive: p.alive }; }),
    purchases: S.purchases.map(x => ({ buyer: name(x.buyer), target: name(x.target), item: R.INFO[x.item].label })),
  };
}

// ---------- 실시간 전송(SSE) ----------
const clients = new Set(); // {res, kind, id}
function send(c) {
  let v;
  if (c.kind === "dealer") v = dealerView();
  else if (c.kind === "player") { const p = S.players[c.id]; if (!p) return; v = playerView(p); }
  else v = publicView(null);
  c.res.write(`data: ${JSON.stringify(v)}\n\n`);
}
function broadcast() { save(); for (const c of clients) send(c); }
setInterval(() => { for (const c of clients) c.res.write(": ping\n\n"); }, 20000);

// ---------- 게임 ----------
// 다수결 협력: 과반이 협력하면 협력 +2, 독식 +4. 과반이 안 되면 협력 -1, 독식 0.
function startMajority(rounds) {
  S.game = { type: "majority", rounds: rounds || 3, round: 1, open: true, choices: {}, history: [],
    eligible: S.order.filter(id => S.players[id].alive && S.players[id].tested) };
  log(`메인게임 '다수결 협력' 시작 (${S.game.rounds}라운드)`);
}
function resolveMajority() {
  const g = S.game; if (!g || g.type !== "majority" || !g.open) return "진행 중인 라운드가 없습니다.";
  const coop = g.eligible.filter(id => g.choices[id] === "coop"), take = g.eligible.filter(id => g.choices[id] === "take");
  const none = g.eligible.filter(id => !g.choices[id]);
  const success = coop.length > g.eligible.length / 2;
  for (const id of coop) addChips(S.players[id], success ? 2 : -1, `다수결 협력 ${g.round}R 협력`);
  for (const id of take) addChips(S.players[id], success ? 4 : 0, `다수결 협력 ${g.round}R 독식`);
  for (const id of none) addChips(S.players[id], -1, `다수결 협력 ${g.round}R 미제출`);
  g.history.push({ round: g.round, coop: coop.length, take: take.length, none: none.length, success });
  log(`다수결 협력 ${g.round}R: 협력 ${coop.length} / 독식 ${take.length}${none.length ? ` / 미제출 ${none.length}` : ""} → ${success ? "과반 협력 성공" : "과반 실패"}`);
  if (g.round >= g.rounds) { g.open = false; g.done = true; log("다수결 협력 종료"); }
  else { g.round++; g.choices = {}; }
  return "";
}
// 흑과 백: 각자 0~8 타일을 한 번씩 낸다. 큰 수가 1점. 상대에게는 흑(짝수)/백(홀수)만 공개. 5점 선취 또는 9라운드 후 다득점 승.
function startBW(a, b) {
  if (!S.players[a] || !S.players[b] || a === b) return "두 참가자를 골라주세요.";
  S.game = { type: "blackwhite", a, b, round: 1, tiles: { a: [0,1,2,3,4,5,6,7,8], b: [0,1,2,3,4,5,6,7,8] }, sub: {}, score: { a: 0, b: 0 }, history: [], over: false, winner: null };
  log(`데스매치 '흑과 백': ${name(a)} vs ${name(b)}`);
  return "";
}
function bwSubmit(p, tile) {
  const g = S.game; if (!g || g.type !== "blackwhite" || g.over) return "진행 중인 흑과 백이 없습니다.";
  const side = p.id === g.a ? "a" : p.id === g.b ? "b" : null;
  if (!side) return "이 게임의 참가자가 아닙니다.";
  if (g.sub[side] !== undefined) return "이번 라운드는 이미 냈습니다.";
  if (!g.tiles[side].includes(tile)) return "이미 쓴 타일입니다.";
  g.sub[side] = tile;
  if (g.sub.a !== undefined && g.sub.b !== undefined) {
    const A = g.sub.a, B = g.sub.b, win = A > B ? "a" : B > A ? "b" : "draw";
    g.tiles.a = g.tiles.a.filter(x => x !== A); g.tiles.b = g.tiles.b.filter(x => x !== B);
    if (win !== "draw") g.score[win]++;
    const color = x => x % 2 === 0 ? "흑" : "백";
    g.history.push({ a: A, b: B, aColor: color(A), bColor: color(B), win });
    log(`흑과 백 ${g.round}R: ${name(g.a)} ${color(A)} / ${name(g.b)} ${color(B)} → ${win === "draw" ? "무승부" : name(g[win]) + " 승"}`);
    g.sub = {};
    const left = 9 - g.round;
    if (g.score.a >= 5 || g.score.b >= 5 || g.score.a > g.score.b + left || g.score.b > g.score.a + left || g.round >= 9) {
      g.over = true; g.winner = g.score.a > g.score.b ? g.a : g.score.b > g.score.a ? g.b : null;
      log(`흑과 백 종료: ${g.winner ? name(g.winner) + " 승리" : "무승부"} (${g.score.a}:${g.score.b})`);
    } else g.round++;
  }
  return "";
}

// ---------- 참가자 행동 ----------
const actions = {
  join({ name: nm, group }) {
    nm = String(nm || "").trim().slice(0, 12);
    if (!nm) return { error: "닉네임을 입력하세요." };
    if (S.order.some(id => S.players[id].name === nm)) return { error: "이미 있는 닉네임입니다." };
    group = String(group || "").trim().slice(0, 20) || null;
    if (group && S.order.filter(id => S.players[id].group === group).length >= MAX_GROUP) return { error: `동행 그룹은 ${MAX_GROUP}명까지입니다.` };
    const id = crypto.randomBytes(4).toString("hex"), token = crypto.randomBytes(16).toString("hex");
    S.players[id] = { id, token, name: nm, group, alive: true, tested: false, stats: null, svoType: null, angle: null, chips: 0, skill: null, mission: null,
      sold: {}, revealed: {}, revival: false, care: 0, chipLog: [], joinedAt: Date.now() };
    S.order.push(id);
    log(`${nm} 입장`);
    return { token };
  },
  test(p, { answers }) {
    if (p.tested) return { error: "이미 검사를 마쳤습니다." };
    const err = R.validate(answers); if (err) return { error: err };
    const r = R.score(answers);
    Object.assign(p, { tested: true, stats: r.stats, svoType: r.svoType, angle: r.angle, skill: r.skill, mission: r.mission, answers });
    addChips(p, r.chips, "시작 칩(핸디캡+무작위)");
    log(`${p.name} 검사 완료`);
    return {};
  },
  buy(p, { target, item }) {
    if (S.phase !== "trade") return { error: "거래 시간에만 살 수 있습니다." };
    const t = S.players[target]; if (!t || t.id === p.id) return { error: "대상을 고르세요." };
    if (!t.tested) return { error: "아직 검사를 안 한 사람입니다." };
    const info = R.INFO[item]; if (!info) return { error: "살 수 없는 정보입니다." };
    if (S.purchases.some(x => x.buyer === p.id && x.target === t.id && x.item === item)) return { error: "이미 산 정보입니다." };
    if (p.chips < info.price) return { error: `칩이 부족합니다 (${info.price}칩 필요).` };
    addChips(p, -info.price, `정보 구매: ${t.name}의 ${info.label}`);
    const value = infoValue(t, item);
    S.purchases.push({ buyer: p.id, target: t.id, item, price: info.price, value, t: Date.now() });
    S.buyCount[t.id] = S.buyCount[t.id] || {}; S.buyCount[t.id][item] = (S.buyCount[t.id][item] || 0) + 1;
    log(`${p.name} → 딜러: ${t.name}의 ${info.label} 구매 (${info.price}칩)`, false);
    return { value };
  },
  sell(p, { item }) {
    if (S.phase !== "trade") return { error: "거래 시간에만 팔 수 있습니다." };
    const info = R.INFO[item]; if (!info) return { error: "팔 수 없는 정보입니다." };
    if (!p.tested) return { error: "검사를 먼저 하세요." };
    if (p.sold[item]) return { error: "이미 공개한 정보입니다." };
    const price = 1 + (S.buyCount[p.id]?.[item] || 0);
    p.sold[item] = true; p.revealed[item] = true;
    const value = infoValue(p, item);
    addChips(p, price, `내 ${info.label} 공개 판매`);
    log(`${p.name}이(가) 자신의 ${info.label}을(를) 공개했습니다: ${value}`);
    return { price };
  },
  donate(p, { amount, stat }) {
    amount = Number(amount);
    if (!Number.isInteger(amount) || amount < 1) return { error: "1칩 이상 기부하세요." };
    if (p.chips < amount) return { error: "칩이 부족합니다." };
    if (!["social", "scheme", "mental"].includes(stat)) return { error: "올릴 스탯을 고르세요." };
    if (!p.tested) return { error: "검사를 먼저 하세요." };
    const pool = S.order.filter(id => id !== p.id && S.players[id].tested && S.players[id].alive);
    if (!pool.length) return { error: "받을 사람이 없습니다." };
    const to = S.players[pool[Math.floor(Math.random() * pool.length)]];
    addChips(p, -amount, "무작위 기부"); addChips(to, amount, "누군가의 무작위 기부");
    p.stats[stat] = Math.min(100, p.stats[stat] + 5 * amount); p.care += amount;
    log(`${p.name}이(가) 누군가에게 ${amount}칩을 기부했습니다 (배려 +${amount})`);
    log(`기부: ${p.name} → ${to.name} ${amount}칩`, false);
    return {};
  },
  revive(p) {
    if (S.phase !== "revival") return { error: "부활전 시간이 아닙니다." };
    if (p.alive) return { error: "탈락자만 신청할 수 있습니다." };
    if (p.revival) return { error: "이미 신청했습니다." };
    if (p.chips < R.REVIVAL_FEE) return { error: `칩이 부족합니다 (${R.REVIVAL_FEE}칩).` };
    addChips(p, -R.REVIVAL_FEE, "부활전 참가비"); p.revival = true;
    log(`${p.name} 부활전 신청`);
    return {};
  },
  majority(p, { choice }) {
    const g = S.game; if (!g || g.type !== "majority" || !g.open) return { error: "진행 중인 다수결 게임이 없습니다." };
    if (!g.eligible.includes(p.id)) return { error: "이 게임 참가자가 아닙니다." };
    if (!["coop", "take"].includes(choice)) return { error: "선택이 올바르지 않습니다." };
    g.choices[p.id] = choice;
    return {};
  },
  bw(p, { tile }) { const e = bwSubmit(p, Number(tile)); return e ? { error: e } : {}; },
};
const dealerActions = {
  phase({ phase }) { if (!R.PHASES[phase]) return "없는 단계입니다."; S.phase = phase; log(`단계 전환: ${R.PHASES[phase]}`); },
  chips({ id, delta, why }) { const p = S.players[id]; if (!p) return "없는 참가자"; delta = Number(delta); if (!Number.isInteger(delta)) return "정수를 입력하세요."; addChips(p, delta, why || "딜러 조정"); log(`딜러: ${p.name} 칩 ${delta > 0 ? "+" : ""}${delta} (${why || "조정"})`, false); },
  alive({ id, alive }) { const p = S.players[id]; if (!p) return "없는 참가자"; p.alive = !!alive; if (alive) p.revival = false; log(`${p.name} ${alive ? "생존/부활" : "탈락"}`); },
  kick({ id }) { const p = S.players[id]; if (!p) return "없는 참가자"; delete S.players[id]; S.order = S.order.filter(x => x !== id); log(`${p.name} 퇴장 처리`, false); },
  startMajority({ rounds }) { startMajority(Number(rounds) || 3); },
  resolveMajority() { return resolveMajority(); },
  startBW({ a, b }) { return startBW(a, b); },
  endGame() { if (S.game) { S.gameHistory.push(S.game); log("메인게임 종료"); } S.game = null; },
  reset({ confirm }) { if (confirm !== "RESET") return "확인 문구가 필요합니다."; S = freshState(); },
};

// ---------- HTTP ----------
function body(req) {
  return new Promise((ok, no) => { let b = ""; req.on("data", c => { b += c; if (b.length > 1e5) req.destroy(); }); req.on("end", () => { try { ok(b ? JSON.parse(b) : {}); } catch (e) { no(e); } }); });
}
function json(res, code, obj) { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(obj)); }
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
const PAGES = { "/": "player.html", "/dealer": "dealer.html", "/board": "board.html" };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (req.method === "GET" && url.pathname === "/api/events") {
      const kind = url.searchParams.get("kind");
      let c;
      if (kind === "dealer") { if (url.searchParams.get("pin") !== DEALER_PIN) return json(res, 403, { error: "PIN이 틀렸습니다." }); c = { kind }; }
      else if (kind === "player") { const p = byToken(url.searchParams.get("token")); if (!p) return json(res, 404, { error: "참가자를 찾을 수 없습니다." }); c = { kind, id: p.id }; }
      else c = { kind: "board" };
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      c.res = res; clients.add(c); send(c);
      req.on("close", () => clients.delete(c));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/join") { const r = actions.join(await body(req)); if (!r.error) broadcast(); return json(res, r.error ? 400 : 200, r); }
    if (req.method === "POST" && url.pathname === "/api/act") {
      const b = await body(req); const p = byToken(b.token); if (!p) return json(res, 404, { error: "참가자를 찾을 수 없습니다." });
      const fn = actions[b.action]; if (!fn || b.action === "join") return json(res, 400, { error: "알 수 없는 행동" });
      const r = fn(p, b) || {}; if (!r.error) broadcast(); return json(res, r.error ? 400 : 200, r);
    }
    if (req.method === "POST" && url.pathname === "/api/dealer") {
      const b = await body(req); if (b.pin !== DEALER_PIN) return json(res, 403, { error: "PIN이 틀렸습니다." });
      const fn = dealerActions[b.action]; if (!fn) return json(res, 400, { error: "알 수 없는 명령" });
      const err = fn(b); if (err) return json(res, 400, { error: err }); broadcast(); return json(res, 200, {});
    }
    if (req.method === "GET") {
      const file = PAGES[url.pathname] || (url.pathname.match(/^\/[\w.-]+\.(js|css|html)$/) ? url.pathname.slice(1) : null);
      if (file) { const fp = path.join(__dirname, "public", file); if (fs.existsSync(fp)) { res.writeHead(200, { "Content-Type": MIME[path.extname(fp)] }); return fs.createReadStream(fp).pipe(res); } }
    }
    res.writeHead(404); res.end("not found");
  } catch (e) { json(res, 400, { error: "잘못된 요청" }); }
});

if (require.main === module) {
  server.listen(PORT, () => {
    const ips = Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === "IPv4" && !i.internal).map(i => i.address);
    console.log(`\n서바이벌 세션 서버 실행 중 (포트 ${PORT})`);
    for (const ip of ips.length ? ips : ["localhost"]) {
      console.log(`  참가자 접속: http://${ip}:${PORT}`);
      console.log(`  공개 보드:   http://${ip}:${PORT}/board`);
      console.log(`  딜러 화면:   http://${ip}:${PORT}/dealer`);
    }
    console.log(`  딜러 PIN: ${DEALER_PIN}\n`);
  });
}
module.exports = { server, DEALER_PIN };

// API 흐름 점검: 6명 입장 → 검사 → 다수결 2라운드 → 거래 → 흑과 백 → 부활전 → 공개
const assert = require("assert");
const path = require("path"), os = require("os"), fs = require("fs");
process.env.DATA_FILE = path.join(os.tmpdir(), `sv-test-${Date.now()}.json`);
process.env.DEALER_PIN = "1234";
const { server } = require("../server.js");
const R = require("../public/rules.js");

(async () => {
  await new Promise(r => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (u, b) => fetch(base + u, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) }).then(r => r.json());
  const dealer = (action, x = {}) => post("/api/dealer", { pin: "1234", action, ...x });
  const act = (t, action, x = {}) => post("/api/act", { token: t, action, ...x });
  async function view(t) {
    const ctrl = new AbortController();
    const res = await fetch(`${base}/api/events?kind=${t ? "player&token=" + t : "dealer&pin=1234"}`, { signal: ctrl.signal });
    const reader = res.body.getReader(); let buf = "";
    while (!buf.includes("\n\n")) buf += new TextDecoder().decode((await reader.read()).value);
    ctrl.abort(); return JSON.parse(buf.slice(buf.indexOf("data: ") + 6, buf.indexOf("\n\n")));
  }
  const names = ["민지", "준호", "서연", "도윤", "하은", "지후"];
  const tokens = [];
  for (const [i, n] of names.entries()) {
    const r = await post("/api/join", { name: n, group: i < 3 ? "셋이서" : "" });
    assert(r.token, JSON.stringify(r)); tokens.push(r.token);
  }
  assert((await post("/api/join", { name: "넷째", group: "셋이서" })).error, "동행 4명 차단");
  assert((await post("/api/join", { name: "민지" })).error, "닉네임 중복 차단");

  for (const [i, t] of tokens.entries()) {
    const answers = { brain: ["250", i % 2 ? "100" : "5", "9", "2", "42", "D"], risk: ["safe", "gamble", i % 2 ? "gamble" : "safe", "safe", "gamble"],
      svo: [i % 9, 4, 4, 4, 4, 4], self: Array(12).fill(1 + (i % 5)) };
    const r = await act(t, "test", { answers }); assert(!r.error, r.error);
  }
  let me = (await view(tokens[0])).me;
  assert(me.chips >= 5 && me.chips <= 15, "시작 칩 5~15: " + me.chips);
  const startChips = me.chips;

  // 다수결 협력
  await dealer("phase", { phase: "round" });
  await dealer("startMajority", { rounds: 2 });
  for (const [i, t] of tokens.entries()) await act(t, "majority", { choice: i < 4 ? "coop" : "take" });
  assert(!(await dealer("resolveMajority")).error);
  me = (await view(tokens[0])).me; assert.equal(me.chips, startChips + 2, "협력 성공 +2");
  const take = (await view(tokens[5])).me; assert(take.chipLog.some(c => c.d === 4), "독식 +4");
  await dealer("resolveMajority"); // 2R 전원 미제출 → -1
  await dealer("endGame");

  // 거래
  const v0 = await view(tokens[0]);
  const target = v0.players.find(p => p.name === "준호").id;
  assert((await act(tokens[0], "buy", { target, item: "social" })).error, "거래 시간 아니면 구매 불가");
  await dealer("phase", { phase: "trade" });
  const b = await act(tokens[0], "buy", { target, item: "social" }); assert(b.value, JSON.stringify(b));
  await act(tokens[2], "buy", { target, item: "social" });
  const tokJ = tokens[1];
  const s = await act(tokJ, "sell", { item: "social" }); assert.equal(s.price, 3, "공개 판매가 = 1 + 구매자 2명");
  assert((await act(tokJ, "sell", { item: "social" })).error, "같은 항목 재판매 불가");
  const bv = await view(null); assert(bv.players.find(p => p.name === "준호").revealed.social, "공개 정보 보드 반영");
  const d = await act(tokens[3], "donate", { amount: 1, stat: "mental" }); assert(!d.error, d.error);

  // 흑과 백
  const ids = (await view(null)).all.map(p => p.id);
  await dealer("startBW", { a: ids[4], b: ids[5] });
  for (let r = 0; r < 9; r++) {
    const g = (await view(null)).rawGame; if (g.over) break;
    await act(tokens[4], "bw", { tile: (r + 1) % 9 }); await act(tokens[5], "bw", { tile: r });
  }
  const g = (await view(null)).rawGame; assert(g.over && g.winner === ids[4], "흑과 백 승자: " + JSON.stringify(g.score));
  const pv = await view(tokens[3]); assert(pv.game.myTiles === undefined && pv.game.history[0].a === undefined, "관전자에게 숫자 숨김");
  await dealer("alive", { id: ids[5], alive: false });

  // 부활전
  await dealer("phase", { phase: "revival" });
  const rv = await act(tokens[5], "revive"); assert(!rv.error || rv.error.includes("칩이 부족"), rv.error);
  await dealer("phase", { phase: "reveal" });
  const fin = await view(null); assert(fin.reveal.players.length === 6 && fin.reveal.purchases.length === 2);
  assert.deepEqual(fin.reveal.players[0].mates.sort(), ["서연", "준호"]);
  console.log("smoke test 통과");
  server.close(); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });

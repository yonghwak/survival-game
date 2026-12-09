// 검사 문항과 게임 규칙. 브라우저와 서버가 같이 쓴다.
(function (root) {
  const BRAIN = [
    { q: "펜과 지우개를 합쳐 1,500원입니다. 펜이 지우개보다 1,000원 비쌉니다. 지우개는 얼마인가요? (원)", a: "250" },
    { q: "5명이 5분 동안 상자 5개를 포장합니다. 100명이 상자 100개를 포장하려면 몇 분이 걸릴까요?", a: "5" },
    { q: "어떤 소문을 아는 사람이 1시간마다 두 배가 되어, 10시간 만에 학교 전체가 알게 됐습니다. 학교의 절반이 알게 된 건 몇 시간째일까요?", a: "9" },
    { q: "달리기 경주에서 2등을 추월했습니다. 지금 몇 등인가요?", a: "2" },
    { q: "다음 수열의 빈칸은? 2, 6, 12, 20, 30, ( )", a: "42" },
    { q: "A는 B보다 키가 크고, C는 A보다 크며, D는 B보다 작습니다. 가장 작은 사람은? (알파벳 한 글자)", a: "D" },
  ];
  // 배짱: 확정 칩 vs 50% 확률로 20칩
  const RISK = [4, 6, 8, 10, 12];
  // 신뢰: SVO Slider 기본 6문항 (Murphy, Ackermann & Handgraaf, 2011) 양 끝값을 9단계로 보간
  const SVO_ENDS = [
    [[85, 85], [85, 15]], [[85, 15], [100, 50]], [[50, 100], [85, 85]],
    [[50, 100], [85, 15]], [[100, 50], [50, 100]], [[100, 50], [85, 85]],
  ];
  const SVO = SVO_ENDS.map(([[s1, o1], [s2, o2]]) =>
    Array.from({ length: 9 }, (_, i) => [Math.round(s1 + (s2 - s1) * i / 8), Math.round(o1 + (o2 - o1) * i / 8)]));
  // 자기보고 1~5, r = 역채점. 사교·멘탈은 IPIP 공개 문항(Mini-IPIP) 번역, 책략은 새로 작성.
  const SELF = [
    { k: "social", t: "모임에서 분위기를 띄우는 편이다." },
    { k: "social", t: "말을 많이 하지 않는 편이다.", r: 1 },
    { k: "social", t: "모임에서 여러 사람과 두루 이야기한다." },
    { k: "social", t: "사람들 사이에서 뒤에 물러나 있는 편이다.", r: 1 },
    { k: "scheme", t: "목표를 위해서라면 잠깐 손해 보는 척도 할 수 있다." },
    { k: "scheme", t: "내 진짜 계획은 끝까지 숨기는 편이다." },
    { k: "scheme", t: "상대에 따라 다른 말을 해서 원하는 걸 얻은 적이 있다." },
    { k: "scheme", t: "규칙에 빈틈이 보이면 쓰는 편이다." },
    { k: "mental", t: "기분이 자주 오르락내리락한다.", r: 1 },
    { k: "mental", t: "대부분의 시간 동안 마음이 편안하다." },
    { k: "mental", t: "쉽게 속상해진다.", r: 1 },
    { k: "mental", t: "우울한 기분을 느끼는 일이 드물다." },
  ];
  const STATS = [
    { key: "brain", label: "두뇌", pub: true },
    { key: "guts", label: "배짱", pub: true },
    { key: "trust", label: "신뢰", pub: true },
    { key: "social", label: "사교", pub: false },
    { key: "scheme", label: "책략", pub: false },
    { key: "mental", label: "멘탈", pub: false },
  ];
  const SKILLS = {
    brain: ["룰 선공개: 다음 게임 규칙을 5분 먼저 본다", "룰 선공개+: 다음 게임 규칙을 10분 먼저 보고 딜러에게 질문 1개"],
    guts: ["올인: 한 게임의 칩 베팅 결과를 2배로", "올인+: 한 게임의 칩 베팅 결과를 3배로"],
    trust: ["보증: 다른 참가자와의 약속 1개를 딜러가 강제로 지키게 한다", "보증+: 약속 2개를 강제로 지키게 한다"],
  };
  const MISSIONS = [
    "동행이 있는 사람 2명을 맞히면 +3칩 (딜러에게 제출)",
    "게임 종료 때 칩이 가장 많은 사람과 같은 편이면 +2칩",
    "책략 점수가 가장 높은 사람을 탈락시키는 투표에 참여하면 +2칩",
    "스킬 카드가 '보증'인 사람과 약속을 맺으면 +2칩",
  ];
  // 살 수 있는 정보와 가격(칩). 미션은 거래 불가.
  const INFO = {
    social: { label: "사교 점수", price: 2 },
    scheme: { label: "책략 점수", price: 2 },
    mental: { label: "멘탈 점수", price: 2 },
    chips: { label: "칩 범위(5단위)", price: 2 },
    skill: { label: "스킬 카드", price: 3 },
    companion: { label: "동행 여부", price: 3 },
  };
  const REVIVAL_FEE = 3;
  const PHASES = {
    lobby: "입장 대기", test: "능력치 검사", round: "라운드 진행", trade: "거래 시간",
    revival: "부활전", final: "결승", reveal: "비밀 공개 쇼",
  };

  const clamp = v => Math.max(0, Math.min(100, v));
  const norm = v => String(v ?? "").replace(/[^0-9a-zA-Z]/g, "").toUpperCase();

  // answers = { brain:[6], risk:["safe"|"gamble" x5], svo:[0..8 x6], self:[1..5 x12] }
  function validate(a) {
    if (!a || !Array.isArray(a.brain) || a.brain.length !== BRAIN.length) return "두뇌 문항 수가 맞지 않습니다.";
    if (!Array.isArray(a.risk) || a.risk.length !== RISK.length || !a.risk.every(x => x === "safe" || x === "gamble")) return "배짱 문항이 비었습니다.";
    if (!Array.isArray(a.svo) || a.svo.length !== SVO.length || !a.svo.every(x => Number.isInteger(x) && x >= 0 && x <= 8)) return "신뢰 문항이 비었습니다.";
    if (!Array.isArray(a.self) || a.self.length !== SELF.length || !a.self.every(x => Number.isInteger(x) && x >= 1 && x <= 5)) return "자기보고 문항이 비었습니다.";
    return "";
  }

  function score(a, rand = Math.random) {
    const brainRaw = BRAIN.filter((b, i) => norm(a.brain[i]) === b.a).length;
    const gambles = a.risk.filter(x => x === "gamble").length;
    const picks = SVO.map((opts, i) => opts[a.svo[i]]);
    const ms = picks.reduce((s, p) => s + p[0], 0) / 6, mo = picks.reduce((s, p) => s + p[1], 0) / 6;
    const angle = Math.atan2(mo - 50, ms - 50) * 180 / Math.PI;
    const svoType = angle > 57.15 ? "이타형" : angle > 22.45 ? "협력형" : angle > -12.04 ? "실리형" : "경쟁형";
    const selfAvg = k => {
      const items = SELF.map((s, i) => [s, i]).filter(([s]) => s.k === k);
      const avg = items.reduce((s, [it, i]) => s + (it.r ? 6 - a.self[i] : a.self[i]), 0) / items.length;
      return clamp(Math.round((avg - 1) / 4 * 100));
    };
    const stats = {
      brain: Math.round(brainRaw / BRAIN.length * 100),
      guts: Math.round(gambles / RISK.length * 100),
      trust: clamp(Math.round((angle + 16.26) / (61.39 + 16.26) * 100)),
      social: selfAvg("social"), scheme: selfAvg("scheme"), mental: selfAvg("mental"),
    };
    // 핸디캡: 공개 스탯 합이 높을수록 칩은 적게, 무작위 0~4를 섞어 역산을 막음 (5~15칩)
    const pubSum = stats.brain + stats.guts + stats.trust;
    const chips = 5 + Math.round((300 - pubSum) / 50) + Math.floor(rand() * 5);
    const top = ["brain", "guts", "trust"].reduce((x, y) => stats[y] > stats[x] ? y : x);
    const skill = SKILLS[top][stats[top] >= 70 ? 1 : 0];
    const mission = MISSIONS[Math.floor(rand() * MISSIONS.length)];
    return { stats, angle: Math.round(angle * 10) / 10, svoType, chips, skill, mission };
  }

  const api = { BRAIN, RISK, SVO, SELF, STATS, SKILLS, MISSIONS, INFO, REVIVAL_FEE, PHASES, validate, score };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.RULES = api;
})(typeof self !== "undefined" ? self : this);

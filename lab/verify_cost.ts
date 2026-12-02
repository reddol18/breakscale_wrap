/*
 * 비용 추산(lab/core/cost.ts) 검증. 노드 종류와 상관없이 과금 단위별로 수작업 계산과 맞는지 본다.
 *  A. 계측기를 걸어도 엔진 결과가 바뀌지 않는다(공식 응답 형식 본문이 글자 단위로 같음).
 *  B. 점유 시간(Lambda GB-초) = 호출 수 × 처리 시간 + 콜드 스타트 수 × 콜드 스타트 시간 (serviceCv 0, 끝나기 전에 트래픽 0)
 *     비용 = 호출 × 요청 단가 + GB-s × GB-초 단가.
 *  C. 처리 시간이 7배면 같은 트래픽에서 GB-s도 7배. 최대 동시 실행 수는 비용을 정하지 않는다.
 *  D. 자기 거절(throttled)은 그 노드 요청 과금에서 빠지고(billThrottled면 포함), 앞단(CDN) 요청 과금에는 들어간다.
 *  E. 대수 × 시간: 고정 instances 3대 × 60초 = 180 대·초. 요청 단가(per10k·perMillion)·고정 월액(730시간 비례)·전송량.
 *  F. 원본 오토스케일러: 대수 × 시간 = ∫(엔진 대수) + 증설분 × warmupMs(부팅 중도 과금).
 *  G. lab fleet: 켜진 VM만 센 대·초가 sim.ts의 VM-초(프레임마다 켜진 VM 수)와 같다.
 *  H. 무료 구간: 사용량이 적으면 0, 넘으면 넘은 만큼만. 같은 group끼리 무료 구간을 같이 쓴다. 단가 없는 항목은 합계에서 빠진다.
 * 실행: bun lab/verify_cost.ts
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runLab, type Controller } from './core/run';
import { fromScenarioFile, type ScenarioFile } from './core/scenario-file';
import { combine } from './core/combine';
import { Fleet } from './core/fleet';
import { BillingMeter, computeBill, totals, type NodeBill, type Pricing } from './core/cost';

let fail = 0;
const check = (ok: boolean, msg: string) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`);
  if (!ok) fail++;
};
const near = (a: number, b: number, rel: number) => Math.abs(a - b) <= rel * Math.max(Math.abs(a), Math.abs(b), 1e-12);
const lineOf = (bills: NodeBill[], node: string, label: string) => bills.find((b) => b.node === node)!.lines.find((l) => l.label === label)!;

const LAMBDA: Pricing = {
  source: '검증용',
  kinds: {
    lambda: { memoryGb: 1, perGbSecond: 0.0000166667, perMillionRequests: 0.2, free: { gbSeconds: 400000, requests: 1000000 } },
    cdn: { per10kRequests: 0.012, perGb: 0.12, avgResponseKB: 20 },
  },
};

function lambdaDesign(fn: Record<string, unknown>, rps = 10) {
  return {
    name: 'cost check',
    nodes: [
      { id: 'users', kind: 'client', label: 'users', config: { rps, timeoutMs: 60000, retries: 0 } },
      { id: 'cdn', kind: 'cdn', label: 'cdn', config: { capacity: 100000, serviceMs: 2, serviceCv: 0, queueLimit: 100000, hitRate: 0 } },
      { id: 'fn', kind: 'lambda', label: 'fn',
        config: { serviceMs: 1000, serviceCv: 0, coldStartMs: 500, keepWarmMs: 300000, maxConcurrency: 1000, timeoutMs: 60000, retries: 0, ...fn } },
    ],
    edges: [{ from: 'users', to: 'cdn' }, { from: 'cdn', to: 'fn' }],
  };
}

interface RunOpts {
  meter?: boolean;
  extra?: Controller | null;
  units?: (id: string) => number | undefined;
  onFrame?: Parameters<typeof runLab>[1] extends infer O ? O extends { onFrame?: infer F } ? F : never : never;
}
async function run(f: ScenarioFile, o: RunOpts = {}) {
  const scn = fromScenarioFile(f);
  const billing = o.meter === false ? null : new BillingMeter({ marks: scn.marks, units: o.units });
  const r = await runLab(scn.design, {
    seconds: scn.seconds, seed: 1, budgetMs: 600_000, tickMs: 50,
    controller: combine(o.extra, billing),
    onFrame(e, t) {
      scn.step(e, t);
      o.onFrame?.(e, t);
    },
  });
  billing?.finish(r.snapshot, r.simulatedMs);
  const bills = billing && f.pricing ? computeBill({ pricing: f.pricing, topology: r.topology, meter: billing, simulatedMs: r.simulatedMs }) : [];
  return { r, billing, bills };
}
/** 트래픽을 stopAt초에 0으로 내려, 끝날 때 실행 중인 호출이 없게 한다 */
const lambdaScn = (fn: Record<string, unknown>, seconds: number, stopAt: number): ScenarioFile => ({
  seconds, design: lambdaDesign(fn), timeline: [{ at: stopAt, set: { users: { rps: 0 } } }], pricing: LAMBDA,
});

// ---------- A ----------
{
  const a = await run(lambdaScn({}, 40, 30), { meter: false });
  const b = await run(lambdaScn({}, 40, 30));
  const mixed = JSON.parse(readFileSync(join(import.meta.dir, 'scenarios', 'example_cost_mixed.json'), 'utf8'));
  const c = await run({ ...mixed, seconds: 60 }, { meter: false });
  const d = await run({ ...mixed, seconds: 60 });
  check(a.r.text === b.r.text && c.r.text === d.r.text, 'A  계측기를 걸어도 엔진 결과(본문)가 같다 (Lambda 구성, 혼합 구성)');
}

// ---------- B ----------
let baseGbs = 0;
let basePeak = 0;
{
  const { r, billing, bills } = await run(lambdaScn({}, 45, 30));
  const u = billing!.usage.fn;
  const n = u.cold + u.warm;
  const handSec = n * 1.0 + u.cold * 0.5;
  const gotSec = u.busyMs / 1000;
  check(n === r.snapshot.nodes.fn.totalCompleted && u.throttled === 0 && lineOf(bills, 'fn', '요청').qty === n,
    `B1 과금 요청 ${n}건 = 엔진 완료 ${r.snapshot.nodes.fn.totalCompleted}건 = cold ${u.cold} + warm ${u.warm}`);
  check(near(gotSec, handSec, 0.005),
    `B2 점유 ${gotSec.toFixed(2)}s ≈ 수작업 ${n}×1.0s + ${u.cold}×0.5s = ${handSec.toFixed(2)}s (허용 0.5%, tick 50ms 적분 오차)`);
  const fn = bills.find((b) => b.node === 'fn')!;
  const got = fn.lines.reduce((s, l) => s + l.qty * (l.price ?? 0), 0);
  const hand = (n * 0.2) / 1e6 + gotSec * 1 * 0.0000166667;
  check(near(got, hand, 1e-9), `B3 비용 $${got.toFixed(8)} = ${n}×$0.2/1M + ${gotSec.toFixed(2)}GB-s×$0.0000166667`);
  baseGbs = gotSec;
  basePeak = u.peakInFlight;
}

// ---------- C ----------
{
  const { billing } = await run(lambdaScn({ serviceMs: 7000 }, 60, 30));
  const u = billing!.usage.fn;
  const n = u.cold + u.warm;
  const ownPer = (u.busyMs - u.cold * 500) / n;
  check(near(ownPer, 7000, 0.005), `C1 처리 시간 7배 → 호출당 점유 ${ownPer.toFixed(0)}ms ≈ 7×1000ms (콜드 스타트 제외)`);
  check(near(u.busyMs / 1000 / baseGbs, 7, 0.05), `C2 같은 트래픽에서 GB-s ${baseGbs.toFixed(0)} → ${(u.busyMs / 1000).toFixed(0)} (×${(u.busyMs / 1000 / baseGbs).toFixed(2)})`);
  console.log(`      참고: 최대 동시 실행 ${basePeak} → ${u.peakInFlight}. 비용은 동시 실행 수가 아니라 점유 시간 합으로 정해진다`);
}

// ---------- D ----------
{
  const f = lambdaScn({ maxConcurrency: 5 }, 45, 30);
  const { r, billing, bills } = await run(f);
  const u = billing!.usage.fn;
  const n = u.cold + u.warm;
  const cdnReq = r.snapshot.nodes.cdn.totalCompleted + r.snapshot.nodes.cdn.totalFailed;
  check(u.throttled > 0 && u.peakInFlight <= 5 && n + u.throttled === cdnReq,
    `D1 한도 5: Lambda 호출 ${n} + throttled ${u.throttled} = CDN 요청 ${cdnReq}`);
  check(lineOf(bills, 'fn', '요청').qty === n && lineOf(bills, 'cdn', '요청').qty === cdnReq,
    `D2 Lambda 요청 과금 ${lineOf(bills, 'fn', '요청').qty}건(throttled 제외), CDN 요청 과금 ${lineOf(bills, 'cdn', '요청').qty}건(포함)`);
  check(near(u.busyMs / 1000, n * 1.0 + u.cold * 0.5, 0.005), `D3 throttled는 점유 시간에도 없음: ${(u.busyMs / 1000).toFixed(1)}s ≈ ${n}×1.0 + ${u.cold}×0.5`);
  const g = await run({ ...f, pricing: { kinds: { lambda: { ...LAMBDA.kinds!.lambda, billThrottled: true } } } });
  check(lineOf(g.bills, 'fn', '요청').qty === n + u.throttled, `D4 billThrottled: true면 거절도 요청 과금: ${lineOf(g.bills, 'fn', '요청').qty}건`);
}

// ---------- E ----------
{
  const pricing: Pricing = {
    kinds: {
      lb: { perHour: 0.0225, perMillionRequests: 0.5 },
      service: { perHour: 0.096 },
      db: { perHour: 0.236, perMonth: 13.1 },
      queue: { per10kRequests: 0.004 },
      cdn: { perGb: 0.12, avgResponseKB: 100 },
    },
  };
  const f: ScenarioFile = {
    seconds: 60,
    design: {
      name: 'fixed',
      nodes: [
        { id: 'users', kind: 'client', config: { rps: 100, timeoutMs: 3000, retries: 0 } },
        { id: 'cdn', kind: 'cdn', config: { capacity: 10000, serviceMs: 1, serviceCv: 0, queueLimit: 10000, hitRate: 0 } },
        { id: 'lb', kind: 'lb', config: { capacity: 1024, serviceMs: 0.5, serviceCv: 0, queueLimit: 1024 } },
        { id: 'api', kind: 'service', config: { instances: 3, capacity: 8, serviceMs: 20, serviceCv: 0, queueLimit: 64 } },
        { id: 'db', kind: 'db', config: { capacity: 16, serviceMs: 5, serviceCv: 0, queueLimit: 64, lockMs: 0 } },
        { id: 'queue', kind: 'queue', config: { serviceMs: 1, serviceCv: 0, queueLimit: 5000 } },
        { id: 'worker', kind: 'worker', config: { capacity: 4, serviceMs: 10, serviceCv: 0 } },
      ],
      edges: [
        { from: 'users', to: 'cdn' }, { from: 'cdn', to: 'lb' }, { from: 'lb', to: 'api' },
        { from: 'api', to: 'db' }, { from: 'api', to: 'queue' }, { from: 'queue', to: 'worker' },
      ],
    },
    pricing,
  };
  const { r, billing, bills } = await run(f);
  const T = r.simulatedMs;
  const api = billing!.usage.api;
  check(near(api.unitMs, 3 * T, 1e-9) && api.peakUnits === 3, `E1 instances 3 × ${(T / 1000).toFixed(1)}s = ${(api.unitMs / 1000).toFixed(1)} 대·초`);
  const apiCost = lineOf(bills, 'api', '대수×시간');
  check(near(apiCost.qty * apiCost.price!, (3 * T / 3_600_000) * 0.096, 1e-12), `E2 API 비용 $${(apiCost.qty * apiCost.price!).toFixed(6)} = 3대 × ${(T / 3_600_000).toFixed(5)}h × $0.096`);
  const s = r.snapshot.nodes;
  const lbReq = s.lb.totalCompleted + s.lb.totalFailed + s.lb.inFlight;
  const qReq = s.queue.totalCompleted + s.queue.totalFailed + s.queue.inFlight;
  const lbL = lineOf(bills, 'lb', '요청'), qL = lineOf(bills, 'queue', '요청');
  check(lbL.qty === lbReq && near(lbL.qty * lbL.price!, (lbReq * 0.5) / 1e6, 1e-12) && qL.qty === qReq && near(qL.qty * qL.price!, (qReq * 0.004) / 1e4, 1e-12),
    `E3 요청 단가: LB ${lbReq}건 × $0.5/1M, 큐 ${qReq}건 × $0.004/10k (엔진 완료+실패+끝날 때 처리 중)`);
  const dbM = lineOf(bills, 'db', '고정 월액');
  check(near(dbM.qty * dbM.price!, (13.1 * T) / (730 * 3_600_000), 1e-12), `E4 고정 월액 $13.1 × ${(T / 1000).toFixed(1)}s / 730h = $${(dbM.qty * dbM.price!).toFixed(8)}`);
  const cdnReq = s.cdn.totalCompleted + s.cdn.totalFailed + s.cdn.inFlight;
  const tr = lineOf(bills, 'cdn', '전송');
  check(near(tr.qty, (cdnReq * 100) / 1048576, 1e-12), `E5 전송량 ${cdnReq}건 × 100KB = ${tr.qty.toFixed(4)}GB`);
  const nop = bills.find((b) => b.node === 'worker');
  check(!!nop && !nop.priced && nop.lines.length === 0, 'E6 단가 없는 노드(worker)는 사용량만 있고 비용 항목이 없다');
}

// ---------- F ----------
{
  const warmupMs = 4000;
  const f: ScenarioFile = {
    seconds: 60,
    design: {
      name: 'asg',
      nodes: [
        { id: 'users', kind: 'client', config: { rps: 200, timeoutMs: 3000, retries: 0 } },
        { id: 'api', kind: 'service', config: { instances: 2, capacity: 4, serviceMs: 20, serviceCv: 0.3, queueLimit: 256 } },
        { id: 'scaler', kind: 'autoscaler', config: { targetUtil: 0.6, minCapacity: 2, maxCapacity: 8, cooldownMs: 3000, scaleStepPct: 0.5, warmupMs } },
      ],
      edges: [{ from: 'users', to: 'api' }, { from: 'scaler', to: 'api' }],
    },
    timeline: [{ at: 10, set: { users: { rps: 900 } } }],
    pricing: { kinds: { service: { perHour: 0.1 } } },
  };
  // 독립 계산: 프레임마다 엔진 대수 적분 + 대수가 오른 양 × warmupMs(오르기 전 warmupMs 동안 부팅 중이었음)
  let liveMs = 0, last = 0, prevScale = 2, added = 0;
  const { billing } = await run(f, {
    onFrame(e, t) {
      const sc = e.scaleOf('api') ?? 0;
      liveMs += sc * (t - last);
      last = t;
      if (sc > prevScale) added += sc - prevScale;
      prevScale = sc;
    },
  });
  const u = billing!.usage.api;
  const hand = liveMs + added * warmupMs;
  check(added > 0 && near(u.unitMs, hand, 0.01),
    `F  원본 오토스케일러: ${(u.unitMs / 1000).toFixed(1)} 대·초 ≈ ∫엔진 대수 ${(liveMs / 1000).toFixed(1)} + 증설 ${added}대 × ${warmupMs / 1000}s 부팅 = ${(hand / 1000).toFixed(1)} (허용 1%, 최대 ${u.peakUnits}대)`);
}

// ---------- G ----------
{
  const f = JSON.parse(readFileSync(join(import.meta.dir, 'scenarios', 'example_spike.json'), 'utf8')) as ScenarioFile;
  f.pricing = { kinds: { service: { perHour: 0.096 } } };
  const scn = fromScenarioFile(f);
  const fleet = new Fleet(scn.fleet!, scn.specs);
  let vmMs = 0, last = 0;
  const { billing, bills } = await run(f, {
    extra: fleet,
    units: (id) => {
      const v = fleet.vms.get(id);
      return v ? (v.phase === 'standby' ? 0 : 1) : undefined;
    },
    onFrame(_e, t) {
      vmMs += [...fleet.vms.values()].filter((v) => v.phase !== 'standby').length * (t - last);
      last = t;
    },
  });
  const sum = scn.fleet!.vms.reduce((a, id) => a + billing!.usage[id].unitMs, 0);
  check(near(sum, vmMs, 0.01) && bills.filter((b) => scn.fleet!.vms.includes(b.node)).every((b) => b.estimated.some((x) => x.includes('lab fleet'))),
    `G  lab fleet: VM별 대·초 합 ${(sum / 1000).toFixed(1)} ≈ 프레임별 켜진 VM ${(vmMs / 1000).toFixed(1)} VM·s (허용 1%, [추정]으로 표시)`);
}

// ---------- H ----------
{
  const L = (label: string, qty: number, price?: number, free?: number) => ({ label, qty, unit: '', price, free });
  const B = (node: string, group: string, lines: ReturnType<typeof L>[]): NodeBill => ({ node, kind: group, group, priced: true, measured: [], estimated: [], lines });
  const small = totals([B('fn', 'lambda', [L('요청', 1000, 0.2 / 1e6, 1e6), L('실행(GB-초)', 500, 0.0000166667, 400000)])]);
  check(small.withFree === 0 && near(small.noFree, 1000 * 0.2e-6 + 500 * 0.0000166667, 1e-12),
    `H1 무료 구간 안: 남은 경우 $${small.withFree} / 다 쓴 경우 $${small.noFree.toFixed(6)}`);
  // 서비스·워커가 group "vm"으로 750시간을 같이 쓴다: 500 + 500 → 250시간만 과금
  const two = totals([B('api', 'vm', [L('대수×시간', 500, 0.1, 750)]), B('worker', 'vm', [L('대수×시간', 500, 0.1, 750)])]);
  check(near(two.withFree, 25, 1e-9) && near(two.noFree, 100, 1e-9), `H2 같은 group은 무료 구간을 같이 쓴다: 1000시간 중 250시간 과금 → $${two.withFree.toFixed(2)} (다 쓴 경우 $${two.noFree.toFixed(2)})`);
  const sep = totals([B('a', 'x', [L('대수×시간', 500, 0.1, 750)]), B('b', 'y', [L('대수×시간', 500, 0.1, 750)])]);
  check(sep.withFree === 0, 'H3 group이 다르면 각자 무료 구간 → 0');
  const missing = totals([B('fn', 'lambda', [L('요청', 10, undefined), L('실행(GB-초)', 10, 0.5)])]);
  check(missing.noFree === 5 && missing.missing.length === 1, `H4 단가 없는 항목은 합계에서 빠지고 목록에 남는다: ${missing.missing.join(', ')}`);
}

console.log(fail ? `\n${fail}건 실패` : '\n모두 통과');
if (fail) process.exit(1);

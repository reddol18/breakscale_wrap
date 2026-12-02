/*
 * 비용 추산: 시나리오 결과(과금 사용량) × 단가. 노드 종류와 상관없이 같은 방식으로 센다.
 *
 * 클라우드 요금은 거의 다 아래 다섯 가지 과금 단위의 조합이다. 노드마다 해당하는 단가만 적으면 된다.
 *   대수 × 시간   perHour             EC2·RDS·ElastiCache·ALB 시간 요금, 컨테이너 상시 요금
 *   요청 수       perMillionRequests | per10kRequests    Lambda·API Gateway·SQS·S3·CDN 요청 요금
 *   점유 시간     perGbSecond(+memoryGb) · perVcpuSecond(+vcpu) · perBusySecond
 *                                     Lambda GB-초, Cloud Run·요청 단위 과금
 *   전송량        perGb(+avgResponseKB)                  CDN·NAT·인터넷 전송
 *   고정 월액     perMonth            저장 용량, 예약 요금 등. 시뮬레이션 시간 / 730시간 만큼만 센다
 *   부가 요청     addons[{label, perMillion, perRequest, free}]   CloudFront Functions, WAF 규칙 평가 등
 *
 * 사용량은 원본 엔진을 고치지 않고 바깥에서 센다(엔진 실측):
 *   - 요청 수: 노드의 완료 + 실패 + 끝날 때 처리 중 − 그 노드가 스스로 거절(throttled)한 수. 거절도 과금되는 서비스면 billThrottled: true.
 *     자기 거절 수는 원본 동작이 부르는 ctx.countCustom('throttled')를 엔진 인스턴스에서 감싸 센다(엔진이 BehaviourCtx 자체.
 *     카운터만 더하고 난수를 쓰지 않으므로 결과에 영향 없음 — verify_cost.ts A).
 *   - 점유 시간: 노드의 처리 중 요청 수(inFlight)를 컨트롤러 tick마다 적분. Lambda는 콜드 스타트 포함.
 *     원본은 하류 응답을 기다리는 동안 슬롯을 놓으므로 하류 대기는 들어가지 않는다
 *     → 기다리는 동안도 과금되는 구성이면 하류 대기를 serviceMs에 합쳐 표현한다.
 *   - 대수 × 시간: 엔진의 대수(scaleOf, 원본 오토스케일러 반영, 없으면 config.instances, 기본 1)를 적분.
 *     원본 오토스케일러가 부팅 중인 대수(스냅샷 pendingInstances)도 더한다(부팅 중에도 과금되므로).
 *     lab fleet VM은 꺼진(standby) VM을 0대로 센다(lab 추정). 대수가 엔진과 다른 단위인 종류(shard 등)는 units로 적는다.
 * 전송량·메모리·vCPU·units·단가는 lab 추정(가정값)이다.
 *
 * 시나리오 파일의 pricing 형식:
 * "pricing": {
 *   "source": "AWS ap-northeast-2 공개 요금표, 2026-11 확인",   값의 출처(날짜·리전)
 *   "currency": "USD",                                            (선택) 기본 USD
 *   "kinds": {                                                    노드 종류(kind)별 단가
 *     "lambda":  { "memoryGb": 1, "perGbSecond": 0.0000166667, "perMillionRequests": 0.2,
 *                  "free": { "gbSeconds": 400000, "requests": 1000000 } },
 *     "cdn":     { "per10kRequests": 0.012, "perGb": 0.12, "avgResponseKB": 20,
 *                  "addons": [{ "label": "Functions", "perMillion": 0.1, "free": 2000000 }],
 *                  "free": { "requests": 10000000, "gb": 1024 } },
 *     "service": { "perHour": 0.096, "group": "ec2", "free": { "hours": 750 } },
 *     "db":      { "perHour": 0.2, "perMonth": 11.5 }
 *   },
 *   "nodes": { "<노드 id>": { ... } }      (선택) 그 노드만 다른 값. kinds 값 위에 덮어쓴다
 * }
 * 단가 기본값은 없다(리전·시점마다 다름). 단가가 없는 노드·항목은 사용량만 출력한다.
 * 무료 구간은 계정 전체 월 한도라 같은 group(기본은 kind)·같은 항목끼리 합친 사용량에 적용한다.
 */
import type { Engine } from '../../vendor/breakscale/src/sim/engine';
import type { SimSnapshot, Topology } from '../../vendor/breakscale/src/sim/types';
import type { Controller } from './run';

export interface Addon {
  label: string;
  perMillion: number;
  /** 요청 하나당 횟수(뷰어 요청·응답 둘 다면 2). 기본 1 */
  perRequest?: number;
  free?: number;
}
export interface Price {
  perHour?: number;
  /** 대수를 엔진 대신 이 값으로(예: shard 파티션 수, 복제본 포함 대수) */
  units?: number;
  perMillionRequests?: number;
  per10kRequests?: number;
  billThrottled?: boolean;
  perGbSecond?: number;
  memoryGb?: number;
  perVcpuSecond?: number;
  vcpu?: number;
  perBusySecond?: number;
  perGb?: number;
  avgResponseKB?: number;
  perMonth?: number;
  addons?: Addon[];
  /** 무료 구간을 함께 쓰는 묶음 이름. 기본은 kind */
  group?: string;
  free?: { hours?: number; requests?: number; gbSeconds?: number; vcpuSeconds?: number; busySeconds?: number; gb?: number };
}
export interface Pricing {
  source?: string;
  currency?: string;
  kinds?: Record<string, Price>;
  nodes?: Record<string, Price>;
}

/** 노드 하나의 누적 사용량(엔진 실측 + fleet 대수) */
export interface Usage {
  completed: number;
  failed: number;
  throttled: number;
  cold: number;
  warm: number;
  busyMs: number; // Σ 처리 중 요청 × 시간
  unitMs: number; // Σ 대수 × 시간
  /** 지금 처리 중(받았지만 아직 안 끝남). 끝날 때 처리 중인 요청도 이미 과금이 시작됐으므로 요청 수에 넣는다 */
  inFlight: number;
  peakInFlight: number;
  peakUnits: number;
}
const newUsage = (): Usage => ({ completed: 0, failed: 0, throttled: 0, cold: 0, warm: 0, busyMs: 0, unitMs: 0, inFlight: 0, peakInFlight: 0, peakUnits: 0 });

export interface MeterOptions {
  /** 구간 경계(초). timeline 시각을 넣으면 구간별 비용을 낸다 */
  marks?: number[];
  /** 노드 대수를 엔진 대신 정한다(lab fleet: 켜진 VM 1, standby 0). undefined면 엔진 값 */
  units?: (nodeId: string) => number | undefined;
}

/**
 * 과금 사용량 계측기(컨트롤러). init에서 countCustom을 감싸고, tick마다 적분한다. 실행이 끝나면 finish()를 부른다.
 */
export class BillingMeter implements Controller {
  readonly usage: Record<string, Usage> = {};
  readonly marks: { at: number; usage: Record<string, Usage> }[] = [];
  private pending: number[];
  private lastT = 0;
  private engine?: Engine;
  private topology?: Topology;
  private unitsOf?: (id: string) => number | undefined;
  /** 대수 출처: 'engine' | 'lab'(fleet) — 노드별로 한 번이라도 lab 값이면 lab */
  readonly unitSource: Record<string, 'engine' | 'lab'> = {};
  /** 원본 오토스케일러가 대수를 움직이는 노드 */
  readonly autoscaled = new Set<string>();

  constructor(opts: MeterOptions = {}) {
    this.pending = [...new Set((opts.marks ?? []).filter((s) => s > 0))].sort((a, b) => a - b);
    this.unitsOf = opts.units;
  }

  init(engine: Engine, topology: Topology): void {
    this.engine = engine;
    this.topology = topology;
    for (const n of topology.nodes) if (n.kind !== 'client') {
      this.usage[n.id] = newUsage();
      this.unitSource[n.id] = 'engine';
    }
    const orig = engine.countCustom.bind(engine);
    engine.countCustom = (state, name, n) => {
      orig(state, name, n);
      const u = this.usage[(state as { id: string }).id];
      if (!u) return;
      if (name === 'throttled') u.throttled += n;
      else if (name === 'coldStart') u.cold += n;
      else if (name === 'warmStart') u.warm += n;
    };
  }

  private engineUnits(id: string, kind: string, instances: unknown): number {
    // shard의 scaleOf는 샤드당 슬롯이라 기계 대수가 아니다 → config.instances(없으면 1), 필요하면 pricing units
    if (kind !== 'shard') {
      const s = this.engine!.scaleOf(id);
      if (s != null) return s;
    }
    return typeof instances === 'number' ? instances : 1;
  }

  private account(s: SimSnapshot, t: number): void {
    const dt = t - this.lastT;
    this.lastT = t;
    // 원본 오토스케일러는 부팅(warmupMs)이 끝나야 instances를 올린다. 부팅 중인 기계도 과금되므로 더한다.
    const booting: Record<string, number> = {};
    for (const node of this.topology!.nodes) {
      const st = s.nodes[node.id];
      if (node.kind === 'autoscaler' && st?.watchedId) {
        booting[st.watchedId] = (booting[st.watchedId] ?? 0) + (st.pendingInstances ?? 0);
        this.autoscaled.add(st.watchedId);
      }
    }
    for (const node of this.topology!.nodes) {
      const u = this.usage[node.id];
      const st = s.nodes[node.id];
      if (!u || !st) continue;
      u.completed = st.totalCompleted;
      u.failed = st.totalFailed;
      u.busyMs += st.inFlight * dt;
      u.inFlight = st.inFlight;
      u.peakInFlight = Math.max(u.peakInFlight, st.inFlight);
      let units = this.unitsOf?.(node.id);
      if (units !== undefined) this.unitSource[node.id] = 'lab';
      else units = this.engineUnits(node.id, node.kind, node.config.instances) + (booting[node.id] ?? 0);
      u.unitMs += units * dt;
      u.peakUnits = Math.max(u.peakUnits, units);
    }
    while (this.pending.length && t >= this.pending[0] * 1000) {
      this.marks.push({ at: this.pending.shift()!, usage: structuredClone(this.usage) });
    }
  }

  tick(_e: Engine, s: SimSnapshot, t: number): [] {
    this.account(s, t);
    return [];
  }

  /** 마지막 tick 이후 남은 시간을 최종 스냅샷으로 마저 센다 */
  finish(s: SimSnapshot, simulatedMs: number): void {
    if (simulatedMs > this.lastT) this.account(s, simulatedMs);
  }
}

/* ---------------- 단가 적용 ---------------- */

export interface Line {
  label: string;
  qty: number;
  unit: string;
  price?: number; // 단위당
  free?: number; // 같은 단위의 무료 구간
}
export interface NodeBill {
  node: string;
  kind: string;
  group: string;
  priced: boolean;
  measured: string[];
  estimated: string[];
  lines: Line[];
}

const MONTH_MS = 730 * 3_600_000;
const fmtN = (n: number) => Math.round(n).toLocaleString('en-US');
const fmtQ = (n: number, d = 2) => n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
export const lineCost = (l: Line) => (l.price == null ? null : l.qty * l.price);

export function priceFor(p: Pricing, id: string, kind: string): Price | undefined {
  const k = p.kinds?.[kind];
  const n = p.nodes?.[id];
  if (!k && !n) return undefined;
  return { ...(k ?? {}), ...(n ?? {}), free: { ...(k?.free ?? {}), ...(n?.free ?? {}) } };
}

export function billedRequests(u: Usage, pr: Price | undefined): number {
  return u.completed + u.failed + u.inFlight - (pr?.billThrottled ? 0 : u.throttled);
}

/** 사용량 × 단가 → 항목. simMs는 고정 월액 비례 계산용 */
export function linesFor(u: Usage, pr: Price, simMs: number): Line[] {
  const f = pr.free ?? {};
  const reqs = billedRequests(u, pr);
  const busySec = u.busyMs / 1000;
  const out: Line[] = [];
  if (pr.perHour != null) out.push({ label: '대수×시간', qty: u.unitMs / 3_600_000, unit: '대-시간', price: pr.perHour, free: f.hours });
  if (pr.perMillionRequests != null || pr.per10kRequests != null) {
    const per = pr.perMillionRequests != null ? pr.perMillionRequests / 1e6 : pr.per10kRequests! / 1e4;
    out.push({ label: '요청', qty: reqs, unit: '건', price: per, free: f.requests });
  }
  if (pr.perGbSecond != null || pr.memoryGb != null)
    out.push({ label: '실행(GB-초)', qty: busySec * (pr.memoryGb ?? NaN), unit: 'GB-s', price: pr.memoryGb == null ? undefined : pr.perGbSecond, free: f.gbSeconds });
  if (pr.perVcpuSecond != null)
    out.push({ label: '실행(vCPU-초)', qty: busySec * (pr.vcpu ?? NaN), unit: 'vCPU-s', price: pr.vcpu == null ? undefined : pr.perVcpuSecond, free: f.vcpuSeconds });
  if (pr.perBusySecond != null) out.push({ label: '점유 시간', qty: busySec, unit: '초', price: pr.perBusySecond, free: f.busySeconds });
  if (pr.perGb != null || pr.avgResponseKB != null) {
    const gb = pr.avgResponseKB != null ? (reqs * pr.avgResponseKB) / (1024 * 1024) : NaN;
    out.push({ label: '전송', qty: gb, unit: 'GB', price: pr.avgResponseKB == null ? undefined : pr.perGb, free: f.gb });
  }
  if (pr.perMonth != null) out.push({ label: '고정 월액', qty: simMs / MONTH_MS, unit: '개월', price: pr.perMonth });
  for (const a of pr.addons ?? [])
    out.push({ label: a.label, qty: reqs * (a.perRequest ?? 1), unit: '회', price: a.perMillion / 1e6, free: a.free });
  return out;
}

export interface BillInput {
  pricing: Pricing;
  topology: Topology;
  meter: BillingMeter;
  simulatedMs: number;
}

export function computeBill({ pricing: p, topology, meter, simulatedMs }: BillInput): NodeBill[] {
  const out: NodeBill[] = [];
  for (const n of topology.nodes) {
    const u = meter.usage[n.id];
    if (!u) continue;
    const pr = priceFor(p, n.id, n.kind);
    const reqs = billedRequests(u, pr);
    const busySec = u.busyMs / 1000;
    // 요청도 점유도 없는 노드(오토스케일러 같은 제어 노드)는 단가가 없으면 출력하지 않는다
    if (!pr && reqs === 0 && u.busyMs === 0) continue;
    const measured = [
      `요청 ${fmtN(reqs)}건(완료 ${fmtN(u.completed)} · 실패 ${fmtN(u.failed)}` +
        (u.inFlight ? ` · 끝날 때 처리 중 ${fmtN(u.inFlight)}` : '') +
        (u.throttled ? ` · 자기 거절 ${fmtN(u.throttled)}건 ${pr?.billThrottled ? '포함' : '제외 — 과금 없음'}` : '') + ')' +
        (n.kind === 'lambda' ? ` · cold ${fmtN(u.cold)} · warm ${fmtN(u.warm)}` : ''),
    ];
    if (u.busyMs > 0) measured.push(`점유 ${fmtQ(busySec, 1)}초(요청당 ${reqs ? fmtN(u.busyMs / reqs) : 0}ms, 최대 동시 ${u.peakInFlight})`);
    const unitTxt = `대수×시간 ${fmtQ(u.unitMs / 1000, 0)} 대·초(평균 ${fmtQ(u.unitMs / Math.max(1, simulatedMs), 2)}대, 최대 ${u.peakUnits}대)`;
    const estimated: string[] = [];
    // units 지정: 엔진 대수 대신 고정 대수
    const billed = pr?.units != null ? { ...u, unitMs: pr.units * simulatedMs } : u;
    if (pr?.units != null) {
      estimated.push(`대수 ${pr.units}대로 지정 → ${fmtQ(billed.unitMs / 1000, 0)} 대·초`);
    } else if (meter.unitSource[n.id] === 'lab') estimated.push(`${unitTxt} — lab fleet 기준(꺼진 VM 제외)`);
    else if (!pr || pr.perHour != null) measured.push(`${unitTxt}${meter.autoscaled.has(n.id) ? ' — 원본 오토스케일러, 부팅 중 대수 포함' : ''}`);
    if (pr?.memoryGb != null) estimated.push(`메모리 ${pr.memoryGb}GB → ${fmtQ(busySec * pr.memoryGb, 1)} GB-s`);
    if (pr?.vcpu != null) estimated.push(`vCPU ${pr.vcpu} → ${fmtQ(busySec * pr.vcpu, 1)} vCPU-s`);
    if (pr?.avgResponseKB != null) estimated.push(`평균 응답 ${pr.avgResponseKB}KB 가정 → 전송 ${fmtQ((reqs * pr.avgResponseKB) / 1048576, 4)} GB`);
    for (const a of pr?.addons ?? []) estimated.push(`${a.label}: 요청당 ${a.perRequest ?? 1}회 가정`);
    out.push({
      node: n.id,
      kind: n.kind,
      group: pr?.group ?? n.kind,
      priced: !!pr,
      measured,
      estimated,
      lines: pr ? linesFor(billed, pr, simulatedMs) : [],
    });
  }
  return out;
}

/** 같은 group·항목끼리 사용량을 합쳐 무료 구간을 뺀다. 단가 없는 항목은 빠진다. */
export function totals(bills: NodeBill[]): { noFree: number; withFree: number; missing: string[] } {
  let noFree = 0;
  const groups = new Map<string, { qty: number; free: number }>();
  const missing: string[] = [];
  for (const b of bills) for (const l of b.lines) {
    const c = lineCost(l);
    if (c == null || !Number.isFinite(c)) {
      missing.push(`${b.node} ${l.label}`);
      continue;
    }
    noFree += c;
    const key = `${b.group}:${l.label}`;
    const g = groups.get(key) ?? { qty: 0, free: l.free ?? 0 };
    g.qty += l.qty;
    groups.set(key, g);
  }
  let withFree = 0;
  for (const b of bills) for (const l of b.lines) {
    const c = lineCost(l);
    if (c == null || !Number.isFinite(c)) continue;
    const g = groups.get(`${b.group}:${l.label}`)!;
    withFree += g.qty > 0 ? c * (Math.max(0, g.qty - g.free) / g.qty) : 0;
  }
  return { noFree, withFree, missing };
}

/* ---------------- 출력 ---------------- */

function money(v: number, cur: string) {
  const abs = Math.abs(v);
  const d = abs === 0 ? 2 : abs < 0.01 ? 6 : abs < 1 ? 4 : 2;
  return cur === 'USD' ? `$${v.toFixed(d)}` : `${v.toFixed(d)} ${cur}`;
}
function qtyTxt(l: Line) {
  return `${l.unit === '건' || l.unit === '회' ? fmtN(l.qty) : fmtQ(l.qty, 4)} ${l.unit}`;
}
const sumCost = (ls: Line[]) => ls.reduce((s, l) => s + (lineCost(l) ?? 0), 0);

export function formatBill(bills: NodeBill[], p: Pricing, meter: BillingMeter, topology: Topology, simulatedMs: number): string[] {
  const cur = p.currency ?? 'USD';
  const out: string[] = [];
  out.push(`\n비용 추산 (단가·가정은 lab 추정 — 출처: ${p.source ?? '미기재'})`);
  for (const b of bills.filter((x) => x.priced)) {
    out.push(`  ${b.node} (${b.kind}${b.group !== b.kind ? `, 무료 구간 묶음 ${b.group}` : ''})`);
    for (const m of b.measured) out.push(`    [실측] ${m}`);
    for (const e of b.estimated) out.push(`    [추정] ${e}`);
    if (!b.lines.length) {
      out.push('    (단가 항목 없음)');
      continue;
    }
    const parts = b.lines.map((l) => {
      const c = lineCost(l);
      return c == null || !Number.isFinite(c) ? `${l.label} ${Number.isFinite(l.qty) ? qtyTxt(l) : '?'} (단가·가정값 없음)` : `${l.label} ${qtyTxt(l)} → ${money(c, cur)}`;
    });
    out.push(`    ${parts.join(' · ')}  = ${money(sumCost(b.lines), cur)}`);
  }
  const unpriced = bills.filter((x) => !x.priced);
  if (unpriced.length) {
    out.push('  단가 없는 노드(사용량만, 합계에서 제외)');
    for (const b of unpriced) out.push(`    ${b.node} (${b.kind}): ${b.measured.join(' · ')}`);
  }

  // 구간별: 무엇이 비용을 정하는지(대수·요청·점유 시간)가 장애·급증 구간에서 어떻게 바뀌는지 보이려고
  if (meter.marks.length) {
    const kinds = Object.fromEntries(topology.nodes.map((n) => [n.id, n.kind]));
    const seq = [
      { at: 0, usage: {} as Record<string, Usage> },
      ...meter.marks,
      { at: simulatedMs / 1000, usage: meter.usage },
    ];
    out.push('  구간별 (timeline 경계)');
    for (let i = 1; i < seq.length; i++) {
      const a = seq[i - 1], z = seq[i];
      const span = (z.at - a.at) * 1000;
      const parts: string[] = [];
      let total = 0;
      for (const b of bills.filter((x) => x.priced && x.lines.length)) {
        const ua = a.usage[b.node] ?? newUsage(), uz = z.usage[b.node];
        const d: Usage = {
          completed: uz.completed - ua.completed, failed: uz.failed - ua.failed, throttled: uz.throttled - ua.throttled,
          cold: uz.cold - ua.cold, warm: uz.warm - ua.warm, busyMs: uz.busyMs - ua.busyMs, unitMs: uz.unitMs - ua.unitMs,
          inFlight: uz.inFlight - ua.inFlight, peakInFlight: 0, peakUnits: 0,
        };
        const pr = priceFor(p, b.node, kinds[b.node])!;
        if (pr.units != null) d.unitMs = pr.units * span;
        const c = sumCost(linesFor(d, pr, span));
        total += c;
        const reqs = billedRequests(d, pr);
        const busy = pr.perGbSecond != null || pr.perVcpuSecond != null || pr.perBusySecond != null;
        parts.push(`${b.node} ${money(c, cur)}` + (busy && reqs ? `(요청당 ${fmtN(d.busyMs / reqs)}ms)` : pr.perHour != null ? `(평균 ${fmtQ(d.unitMs / span, 1)}대)` : ''));
      }
      const range = `${a.at}s~${i === seq.length - 1 ? 'end' : `${z.at}s`}`;
      out.push(`    ${range.padEnd(10)} ${money(total, cur).padStart(10)} | ${parts.join(' · ')}`);
    }
  }
  const t = totals(bills);
  out.push(`  합계: 무료 구간을 이미 다 쓴 경우 ${money(t.noFree, cur)} / 무료 구간이 남은 경우 ${money(t.withFree, cur)}`);
  if (t.missing.length) out.push(`  단가·가정값이 없어 합계에서 빠진 항목: ${t.missing.join(', ')}`);
  return out;
}

import type { CheckReport, DriverCallOptions, EvidenceRecord } from '../types';
import type { ForensicCheck, ForensicContext } from './types';
import { SeededRng } from '../core/stats';

interface SubTaskSpec {
  id: string;
  tag: string;
  title: string;
  prompt: string;
  expected: string;
  match: (raw: string, expected: string) => boolean;
}

function buildStackVmTask(rng: SeededRng): SubTaskSpec {
  const stack: number[] = [];
  const instrs: string[] = [];

  const pushNum = (n: number) => {
    stack.push(n);
    instrs.push(`PUSH ${n}`);
  };

  pushNum(rng.int(4, 15));
  pushNum(rng.int(3, 12));
  pushNum(rng.int(2, 9));

  const targetOps = 5;
  for (let step = 0; step < targetOps; step++) {
    const canBinary = stack.length >= 2;
    const top = stack[stack.length - 1];
    const choices: string[] = [];
    if (canBinary) {
      choices.push('ADD', 'SUB', 'SWAP');
      const sec = stack[stack.length - 2];
      if (Math.abs(top * sec) <= 180) choices.push('MUL');
    }
    if (stack.length <= 4) choices.push('DUP');
    if (Math.abs(top) >= 12) choices.push('MOD');
    const op = rng.pick(choices);

    if (op === 'DUP') {
      stack.push(top);
      instrs.push('DUP');
    } else if (op === 'SWAP') {
      const a = stack.pop()!;
      const b = stack.pop()!;
      stack.push(a, b);
      instrs.push('SWAP');
    } else if (op === 'MOD') {
      const m = rng.pick([5, 7, 9, 11]);
      const a = stack.pop()!;
      stack.push(((a % m) + m) % m);
      instrs.push(`MOD ${m}`);
    } else {
      const b = stack.pop()!;
      const a = stack.pop()!;
      if (op === 'ADD') {
        stack.push(a + b);
        instrs.push('ADD');
      } else if (op === 'SUB') {
        stack.push(a - b);
        instrs.push('SUB');
      } else {
        stack.push(a * b);
        instrs.push('MUL');
      }
    }
  }

  const finalVal = stack[stack.length - 1];
  const numbered = instrs.map((ins, i) => `${i + 1}. ${ins}`).join('\n');
  const prompt = [
    'Trace this integer stack machine starting from an empty stack.',
    'Rules: ADD pops b then a and pushes (a + b); SUB pops b then a and pushes (a - b); MUL pops b then a and pushes (a * b); DUP duplicates top; SWAP swaps top two; MOD m pops a and pushes ((a % m) + m) % m.',
    numbered,
    'Output ONLY the final top-of-stack integer in the format ANSWER=<integer>.',
  ].join('\n');

  return {
    id: 'L1',
    tag: 'logic:stack',
    title: '栈式字节码虚拟机求值',
    prompt,
    expected: String(finalVal),
    match: (raw, exp) => {
      const m = raw.match(/ANSWER\s*=\s*(-?\d+)/i);
      if (m) return m[1] === exp;
      const nums = raw.match(/-?\d+/g);
      return Boolean(nums && nums[nums.length - 1] === exp);
    },
  };
}

function buildDagShortestTask(rng: SeededRng): SubTaskSpec {
  const nodes = ['A', 'B', 'C', 'D', 'E', 'F'];
  const edgeList: Array<{ from: string; to: string; w: number }> = [
    { from: 'A', to: 'B', w: rng.int(2, 9) },
    { from: 'A', to: 'C', w: rng.int(2, 9) },
    { from: 'B', to: 'D', w: rng.int(2, 8) },
    { from: 'B', to: 'E', w: rng.int(4, 11) },
    { from: 'C', to: 'D', w: rng.int(1, 7) },
    { from: 'C', to: 'E', w: rng.int(2, 9) },
    { from: 'D', to: 'E', w: rng.int(1, 6) },
    { from: 'D', to: 'F', w: rng.int(3, 10) },
    { from: 'E', to: 'F', w: rng.int(2, 8) },
  ];

  const dist = new Map<string, number>([['A', 0]]);
  for (const u of nodes) {
    const du = dist.get(u);
    if (du === undefined) continue;
    for (const e of edgeList) {
      if (e.from !== u) continue;
      const cand = du + e.w;
      const prev = dist.get(e.to);
      if (prev === undefined || cand < prev) dist.set(e.to, cand);
    }
  }
  const ans = dist.get('F')!;
  const prompt = [
    'Find the minimum total weight of a directed path from A to F in this DAG:',
    ...edgeList.map((e) => `${e.from} -> ${e.to} (weight = ${e.w})`),
    'Output ONLY the minimum path weight as ANSWER=<integer>.',
  ].join('\n');

  return {
    id: 'L2',
    tag: 'logic:dag',
    title: '6 节点带权 DAG 最短路径',
    prompt,
    expected: String(ans),
    match: (raw, exp) => {
      const m = raw.match(/ANSWER\s*=\s*(\d+)/i);
      if (m) return m[1] === exp;
      const nums = raw.match(/\d+/g);
      return Boolean(nums && nums[nums.length - 1] === exp);
    },
  };
}

function buildMiniSatTask(rng: SeededRng): SubTaskSpec {
  // 4 engineers assigned to 4 days (Mon=1, Tue=2, Wed=3, Thu=4) via crisp deductive clues with guaranteed unique solution
  const people = ['Ada', 'Bo', 'Chen', 'Dina'];
  const perm = rng.shuffle(people); // perm[0]=Mon, perm[1]=Tue, perm[2]=Wed, perm[3]=Thu
  const dayNames = ['Mon', 'Tue', 'Wed', 'Thu'];

  // Clues guarantee unique deduction in linear steps without heavy backtracking:
  // 1) perm[0] is strictly before perm[1] by 1 day (adjacent: perm[0] immediately before perm[1])
  // 2) perm[3] is strictly on Thu
  // 3) perm[2] is NOT on Mon and comes after perm[1]
  // Verify uniqueness over all 24 permutations
  const pos = (p: string[], name: string) => p.indexOf(name);
  const perms: string[][] = [];
  const gen = (arr: string[], cur: string[]) => {
    if (arr.length === 0) {
      perms.push(cur);
      return;
    }
    for (let i = 0; i < arr.length; i++) {
      gen([...arr.slice(0, i), ...arr.slice(i + 1)], [...cur, arr[i]]);
    }
  };
  gen(people, []);

  const valid = perms.filter(
    (p) =>
      pos(p, perm[3]) === 3 &&
      pos(p, perm[1]) === pos(p, perm[0]) + 1 &&
      pos(p, perm[2]) > pos(p, perm[1]),
  );
  // Sanity: guaranteed valid.length === 1
  const uniqueOrder = valid.length === 1 ? valid[0] : perm;
  const expected = uniqueOrder.join('-');

  const prompt = [
    'Four engineers (Ada, Bo, Chen, Dina) are each assigned to exactly one distinct shift day: Mon, Tue, Wed, Thu.',
    'Constraints:',
    `1) ${perm[3]} is assigned to ${dayNames[3]}.`,
    `2) ${perm[1]} works immediately the day after ${perm[0]}.`,
    `3) ${perm[2]} works on a later day than ${perm[1]}.`,
    'List the schedule from Mon to Thu joined by hyphens in format ANSWER=Name1-Name2-Name3-Name4.',
  ].join('\n');

  return {
    id: 'L3',
    tag: 'logic:sat',
    title: '4×4 唯一解约束排班',
    prompt,
    expected,
    match: (raw, exp) => {
      const norm = raw.toLowerCase().replace(/\s+/g, '');
      return norm.includes(exp.toLowerCase());
    },
  };
}

function buildCipherTask(rng: SeededRng): SubTaskSpec {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let plain = '';
  for (let i = 0; i < 6; i++) {
    plain += letters[rng.int(0, letters.length - 1)];
  }
  const shift = rng.int(2, 7);
  // Step 1: Caesar shift each uppercase letter forward by +shift (A=0..Z=25)
  const shifted = plain
    .split('')
    .map((ch) => String.fromCharCode(((ch.charCodeAt(0) - 65 + shift) % 26) + 65));
  // Step 2: Swap adjacent pairs (0<->1, 2<->3, 4<->5)
  const swapped = [shifted[1], shifted[0], shifted[3], shifted[2], shifted[5], shifted[4]];
  // Step 3: Append checksum letter = (sum of 0-based indices of swapped letters) mod 26
  const sumIdx = swapped.reduce((acc, ch) => acc + (ch.charCodeAt(0) - 65), 0);
  const chk = String.fromCharCode((sumIdx % 26) + 65);
  const expected = swapped.join('') + chk;

  const prompt = [
    `Apply this exact 3-step cipher to the 6-letter uppercase string "${plain}" (A=0, B=1, ..., Z=25):`,
    `Step 1: Shift every letter forward by +${shift} mod 26.`,
    'Step 2: Swap adjacent pairs (positions 0↔1, 2↔3, 4↔5).',
    'Step 3: Compute S = sum of the 0-based alphabet values of the 6 letters from Step 2, and append the letter for (S mod 26) at the end (producing a 7-letter string).',
    'Output ONLY the final 7-letter string as ANSWER=<7-LETTERS>.',
  ].join('\n');

  return {
    id: 'L4',
    tag: 'logic:cipher',
    title: '多步动态密码本编解码',
    prompt,
    expected,
    match: (raw, exp) => {
      const m = raw.toUpperCase().match(/ANSWER\s*=\s*([A-Z\s-]+)/);
      if (m) {
        const compact = m[1].replace(/[^A-Z]/g, '');
        if (compact.includes(exp)) return true;
      }
      return raw.toUpperCase().replace(/[^A-Z]/g, '').includes(exp);
    },
  };
}

export const logicForgeCheck: ForensicCheck = {
  slug: 'logic-forge',
  title: '四维原创动态推理引擎',
  category: 'reasoning',

  async run(ctx: ForensicContext): Promise<CheckReport> {
    const started = performance.now();
    const rng = new SeededRng(ctx.seed ^ 0x4c4f47);
    const tasks: SubTaskSpec[] = [
      buildStackVmTask(rng),
      buildDagShortestTask(rng),
      buildMiniSatTask(rng),
      buildCipherTask(rng),
    ];

    const evidence: EvidenceRecord[] = [];
    let tokensUsed = 0;
    let passed = 0;

    ctx.onProgress?.('并行求解 L1 栈虚拟机 / L2 DAG / L3 约束排班 / L4 动态密码本');
    const results = await Promise.all(
      tasks.map(async (task) => {
        const callOpts: DriverCallOptions & { _simExpected?: string } = {
          tag: task.tag,
          turns: [{ role: 'user', text: task.prompt }],
          maxTokens: 1200,
          temperature: 0,
          timeoutMs: ctx.timeoutMs,
          signal: ctx.signal,
        };
        if (ctx.driver.spec.baseUrl.startsWith('sim://')) {
          callOpts._simExpected = task.expected;
        }
        const res = await ctx.driver.invoke(callOpts);
        return { task, res };
      }),
    );

    const perTask: Record<string, boolean> = {};
    for (const { task, res } of results) {
      tokensUsed += res.usage.totalTokens;
      const ok = res.ok && task.match(res.text, task.expected);
      perTask[task.id] = ok;
      if (ok) passed++;
      evidence.push({
        label: `${task.id} · ${task.title}`,
        detail: ok
          ? `通过（真值=${task.expected}）`
          : `未通过（真值=${task.expected} · 实测=${(res.text || res.errorMessage || '').replace(/\s+/g, ' ').slice(0, 60)}）`,
        severity: ok ? 'ok' : 'bad',
      });
    }

    const score = Math.round((passed / tasks.length) * 100);
    const outcome = passed === 4 ? 'pass' : passed >= 3 ? 'warn' : 'fail';
    const summary = `4 项动态推理通过 ${passed}/4（栈VM=${perTask.L1 ? '✓' : '✗'} · DAG=${perTask.L2 ? '✓' : '✗'} · 排班=${perTask.L3 ? '✓' : '✗'} · 密码本=${perTask.L4 ? '✓' : '✗'}）`;

    return {
      slug: this.slug,
      title: this.title,
      category: this.category,
      outcome,
      score,
      durationMs: Math.round(performance.now() - started),
      tokensUsed,
      summary,
      evidence,
      metrics: { passed, total: tasks.length, perTask },
    };
  },
};

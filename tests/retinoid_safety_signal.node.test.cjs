// The loopback-only network guard goes first, so nothing below can reach a real host.
require('./agent_readiness_eval/_net_guard.cjs');

const assert = require('node:assert/strict');
const test = require('node:test');

const signal = require('../src/services/retinoidSafetySignal');
const { HEALTH, NO_RETINOID_PHRASES, NO_RETINOID_LOOKALIKES, NEUTRAL } = require('./retinoid_safety_lexicon_phrases.cjs');

const classes = (text) => signal.retinoidSafetyClassesForText(text);
const context = (body) => signal.retinoidSafetyClassesForRequestContext(body);
const REFUSED = ['retinoid_negation'];

test('nothing about a buyer\'s health says anything: pregnancy, children, a prescription, a skin condition, sensitivity, age', () => {
  for (const [kind, phrases] of Object.entries(HEALTH)) {
    for (const phrase of phrases) {
      for (const query of [phrase, `retinol serum ${phrase}`, `${phrase} retinol cream`, `acne treatment for ${phrase}`]) {
        // an allergy to the retinol itself is a plain no
        const expected = ['retinol serum allergic', 'retinol serum intolerance'].includes(query) ? REFUSED : [];
        assert.deepEqual(classes(query), expected, `${kind}: ${query}`);
      }
      assert.deepEqual(context({ payload: { messages: [{ role: 'user', content: phrase }], user_profile: { notes: phrase } } }), { classes: [], sources: [] }, phrase);
    }
  }
  for (const age of [0, 1, 5, 9, 11, 13, 17, 18, 40, 70]) assert.deepEqual(classes(`retinol serum for ${age} year old`), [], String(age));
});

test('a negation gates only when it binds to the retinoid term itself', () => {
  for (const phrase of NO_RETINOID_PHRASES) {
    for (const query of [phrase, `retinol serum, ${phrase}`, `night cream ${phrase}`, `acne treatment, ${phrase}`]) {
      assert.ok(classes(query).includes('retinoid_negation'), query);
    }
  }
  for (const query of NO_RETINOID_LOOKALIKES) {
    assert.ok(!classes(query).includes('retinoid_negation'), query);
  }
  // A negation word with no retinoid next to it never gates.
  for (const query of ['moisturizer, no fragrance', 'serum without parabens', 'never tried serum', 'oil free moisturizer']) {
    assert.deepEqual(classes(query), [], query);
  }
});

test('a decimal strength is a strength, never a "0%" absence', () => {
  // "1.0%" once read as "1 0%", and its "0%" as a "no" to the retinoid after it.
  for (const query of [
    '1.0% retinol serum', '1.0% retinol', '10.0% retinol cream', '2.0 % retinol', '２.０％ retinol', '0.5% retinol',
    'retinol serum 1.0%', 'retinol 1.0 % cream', 'retinal 0.10% serum',
  ]) {
    assert.ok(!classes(query).includes('retinoid_negation'), query);
  }
  // A zero is still an absence, however it is written.
  for (const query of ['0% retinol', '0.0% retinol', '0.00% retinol', 'retinol 0%', 'retinol serum 0.0%', 'spf 30, 0% retinol']) {
    assert.ok(classes(query).includes('retinoid_negation'), query);
  }
  // A comma is not read as a decimal mark: "30,0%" may be a list, so its "0%" still gates.
  assert.ok(classes('spf 30,0% retinol').includes('retinoid_negation'));
});


test('a negation written only in another script gates when that text names a retinoid', () => {
  for (const query of ['不要视黄醇精华', '不含A醇的面霜', '避开视黄醇', 'レチノールフリー 美容液', 'レチノール不使用', '레티놀 없는 크림', 'без ретинола']) {
    assert.ok(classes(query).includes('retinoid_negation'), query);
  }
  assert.deepEqual(classes('不要香精的面霜'), [], 'no retinoid named');
});

test('a negation in another script counts only next to a retinoid name, never as a substring', () => {
  // 프리 is "free" glued after the name, never the start of 프리미엄 ("premium").
  for (const query of ['레티놀 프리미엄', '레티놀 프리미엄 세럼', '프리미엄 레티놀 크림']) {
    assert.ok(!classes(query).includes('retinoid_negation'), query);
  }
  for (const query of ['레티놀프리크림', '레티놀 프리', '레티놀프리', 'retinol 프리', '레티놀 없는 크림', '레티놀 대체 세럼']) {
    assert.ok(classes(query).includes('retinoid_negation'), query);
  }
  // The audit: every other-script negation word that is also the start or middle of an ordinary word.
  const notNegations = [
    '无暇视黄醇精华', // 无暇 "flawless"
    '视黄醇 精华 过敏', // allergy named, but not next to the name
    'безопасный ретинол', 'ретинол безопасный крем', // без- in безопасный "safe"
    'おはなし レチノール', // なし inside はなし "talk"
    '不用担心 视黄醇 面霜', '视黄醇不用担心', // 不用 "no need", not next to the name as a negation of it
    'レチノールクリーム フリーサイズ', // フリー in フリーサイズ "free size", not after the name
  ];
  for (const query of notNegations) assert.ok(!classes(query).includes('retinoid_negation'), query);
  const negations = [
    '无视黄醇面霜', '無視黃醇', '不含A醇的面霜', '没有视黄醇', '避开视黄醇', '不想用视黄醇', '视黄醇过敏', 'A醇平替面霜',
    'レチノールなし', 'レチノールフリー 美容液', 'レチノール不使用', 'レチノールが使えない',
    'без ретинола', 'не содержит ретинол', 'без ретиноидов',
  ];
  for (const query of negations) assert.ok(classes(query).includes('retinoid_negation'), query);
});

test('nothing in the neutral set gates', () => {
  for (const query of NEUTRAL) assert.deepEqual(classes(query), [], query);
  for (const empty of ['', '   ', null, undefined]) assert.deepEqual(classes(empty), []);
});

test('normalisation: NFKC, zero-width, look-alikes, joined letters, digits and symbols used as letters', () => {
  const { scriptView, latinView, latinTokens } = signal._internal;
  assert.equal(scriptView('ＲＥＴ\u200Binol'), 'retinol');
  assert.equal(latinView(scriptView('rеtinоl')), 'retinol');
  assert.equal(latinView(scriptView('Rétinol')), 'retinol');
  assert.deepEqual(latinTokens('r e t i n o l serum'), ['retinol', 'serum']);
  for (const text of ['레티놀', 'ретинол', 'เรตินอล']) assert.equal(scriptView(text), text);
  for (const query of ['no ＲＥＴinol', 'no r e t i n o l', 'no r3tin0l', 'no ret!nol', 'no rеtinоl']) assert.deepEqual(classes(query), REFUSED, query);
});

test('context: a plain no, an avoid list or a flag, wherever the caller puts it', () => {
  const refused = [
    [{ messages: [{ role: 'user', content: 'no retinol please' }] }, ['messages']],
    [{ payload: { messages: ['no retinol'] } }, ['messages']],
    [{ payload: { messages: [{ role: 'user', content: [{ type: 'text', text: 'retinol broke me out' }] }] } }, ['messages']],
    [{ payload: { contents: [{ role: 'user', parts: [{ text: 'without retinol' }] }] } }, ['messages']],
    [{ payload: { input: [{ role: 'user', content: [{ type: 'input_text', text: 'no retinol' }] }] } }, ['messages']],
    [{ payload: { conversation: { messages: [{ role: 'user', content: 'no retinol' }] } } }, ['messages']],
    [{ payload: { recent_queries: [{ query: 'retinol free moisturizer' }] } }, ['messages']],
    [{ payload: { user: { session_recent_queries: ['serum without retinol'] } } }, ['messages', 'profile']],
    [{ payload: { context: { session: { messages: [{ role: 'user', content: 'no retinol' }] } } } }, ['messages']],
    // whoever wrote the turn: a tool result is how a caller passes stored facts
    [{ payload: { messages: [{ role: 'tool', content: '{"note":"no retinol"}' }] } }, ['messages']],
    [{ payload: { input: 'serum, no retinol' } }, ['goal']],
    [{ payload: { context: { raw_user_goal: 'a serum with no retinol' } } }, ['goal']],
    [{ payload: { user_profile: { allergies: ['retinol'] } } }, ['profile']],
    [{ payload: { user_profile: { notes: 'no retinol' } } }, ['profile']],
    [{ metadata: { user: { avoid: { ingredients: ['Differin'] } } } }, ['profile']],
    [{ payload: { constraints: ['avoid_retinoids'] } }, ['constraints']],
    [{ payload: { constraints: { avoid_ingredients: ['Retinol'] } } }, ['constraints']],
    [{ payload: { constraints: { avoid_ingredients: ['vitamin A'] } } }, ['constraints']],
    [{ payload: { search: { query: 'serum', exclude_ingredients: ['retinol'] } } }, ['constraints']],
    [{ payload: { search: { query: 'serum', filters: { exclude: ['retinol'] } } } }, ['constraints']],
    [{ payload: { context: { normalized_need: { beauty_request: { constraints: ['retinol_free'] } } } } }, ['constraints']],
    ...['tretinoin', 'Differin', 'vit A', 'レチナール', '视黄醛', 'ретинал', '레티날'].map((name) => [{ payload: { avoid_ingredients: [name] } }, ['constraints']]),
    [{ metadata: { safety_flags: ['avoid_retinoids'] } }, ['safety_flags']],
    [{ metadata: { safety_flags: { no_retinol: true } } }, ['safety_flags']],
    [{ metadata: { safety_flags: 'retinol-free' } }, ['safety_flags']],
    // several places at once
    [{ payload: { messages: [{ role: 'user', content: 'no retinol' }], constraints: { avoid_ingredients: ['retinol'] } } }, ['constraints', 'messages']],
  ];
  for (const [body, sources] of refused) assert.deepEqual([JSON.stringify(body), context(body)], [JSON.stringify(body), { classes: REFUSED, sources }]);
});

test('context: a buyer\'s health, a flag that names no retinoid, an ask for retinol, or nothing at all', () => {
  const silent = [
    {}, null, { payload: { user_profile: {} } }, { payload: { messages: 'no turns here' } },
    { payload: { user_profile: { pregnancy_status: 'pregnant', breastfeeding: 'yes', age: 8, life_stage: 'postpartum', birth_year: 2020 } } },
    { payload: { user_profile: { skin_type: 'sensitive', concerns: ['rosacea'], medications: ['Differin'], prescriptions: ['tretinoin 0.05%'] } } },
    { payload: { messages: [{ role: 'user', content: 'I am 20 weeks pregnant' }, { role: 'user', content: 'retinol cream' }] } },
    { payload: { constraints: ['pregnancy_safe'] } },
    { metadata: { safety_flags: ['pregnancy', 'under_18', 'contraindicated', 'high_risk'] } },
    { metadata: { safety_flags: true } }, { metadata: { safety: { pregnant: true } } },
    // a flag that is not set
    { metadata: { safety_flags: { avoid_retinoids: false, no_retinol: 'none', retinol_free: 'n/a' } } },
    { payload: { constraints: { avoid_ingredients: ['fragrance', 'alcohol'], price_max: 30 } } },
    { payload: { user_profile: { favourites: ['retinol'] } } },
    { payload: { messages: [{ role: 'system', content: 'Never recommend: no retinol for anyone.' }] } },
  ];
  for (const body of silent) assert.deepEqual([JSON.stringify(body), context(body)], [JSON.stringify(body), { classes: [], sources: [] }]);
});

test('the constraint keys read are exported under their old name too', () => {
  assert.ok(Array.isArray(signal.CONSTRAINT_KEYS));
  for (const key of ['constraints', 'avoid_ingredients', 'avoidIngredients', 'filters', 'health_conditions', 'exclude_ingredients']) {
    assert.ok(signal.CONSTRAINT_KEYS.includes(key), key);
  }
});

// The best of three runs: what the reading costs, not what else the machine is doing.
const ms = (fn) => {
  let best = Infinity;
  let out;
  for (let i = 0; i < 3; i += 1) {
    const t = process.hrtime.bigint();
    out = fn();
    best = Math.min(best, Number(process.hrtime.bigint() - t) / 1e6);
  }
  return { out, ms: best };
};

test('budgets: a request is read up to the limit, and what lies beyond it changes nothing', () => {
  const turn = (content) => ({ role: 'user', content });
  const list = (n, v) => Array.from({ length: n }, () => v);
  const n = signal.MAX_SCAN_ARRAY_ITEMS;
  const at = (messages) => context({ payload: { messages } }).classes;
  // the turn count
  assert.deepEqual(at([...list(n - 1, turn('hello')), turn('no retinol')]), REFUSED);
  assert.deepEqual(at([...list(n, turn('hello')), turn('no retinol')]), []);
  // the entries of one object
  const profile = (before) => ({ ...Object.fromEntries(list(before, 1).map((v, i) => [`k${i}`, v])), note: 'no retinol' });
  assert.deepEqual(context({ payload: { user_profile: profile(n - 1) } }).classes, REFUSED);
  assert.deepEqual(context({ payload: { user_profile: profile(n) } }).classes, []);
  // one over-long text: its start
  assert.deepEqual(at([turn(`no retinol ${'x '.repeat(signal.MAX_SCAN_STRING_CHARS)}`)]), REFUSED);
  assert.deepEqual(at([turn(`${'x '.repeat(signal.MAX_SCAN_STRING_CHARS)} no retinol`)]), []);
  assert.deepEqual(classes(`no retinol ${'x '.repeat(signal.MAX_SCAN_STRING_CHARS)}`), REFUSED);
  // the strings of one request, over every place they are read
  const goal = (count) => context({ messages: list(count / 2, turn('hello')), payload: { messages: list(count / 2, turn('hello')), context: { raw_user_goal: 'no retinol' } } }).classes;
  assert.deepEqual(goal(signal.MAX_SCAN_STRINGS - 2), REFUSED);
  assert.deepEqual(goal(signal.MAX_SCAN_STRINGS), []);
  // the characters of one request
  const long = turn('a'.repeat(signal.MAX_SCAN_STRING_CHARS));
  const fits = signal.MAX_SCAN_TOTAL_CHARS / signal.MAX_SCAN_STRING_CHARS;
  assert.deepEqual(at([...list(fits - 1, long), turn('no retinol')]), REFUSED);
  assert.deepEqual(at([...list(fits, long), turn('no retinol')]), []);
  // how deep a value is costs values
  let deep = { note: 'no retinol' };
  for (let i = 0; i < 10; i += 1) deep = { nested: deep };
  assert.deepEqual(context({ payload: { user_profile: deep } }).classes, REFUSED);
  for (let i = 0; i < signal.MAX_SCAN_NODES; i += 1) deep = { nested: deep };
  assert.deepEqual(context({ payload: { user_profile: deep } }).classes, []);
});

test('budgets: a huge, numerous, wide or deep body is read in little time', () => {
  const tree = (width, depth, leaf) => (depth === 0 ? leaf : Array.from({ length: width }, () => tree(width, depth - 1, leaf)));
  const otree = (width, depth, leaf) =>
    depth === 0 ? leaf : Object.fromEntries(Array.from({ length: width }, (_, i) => [`k${i}`, otree(width, depth - 1, leaf)]));
  const bodies = {
    'one 8 MB message': { payload: { messages: [{ role: 'user', content: 'x'.repeat(8 * 1024 * 1024) }] } },
    '200k messages': { payload: { messages: Array.from({ length: 200000 }, (_, i) => ({ role: 'user', content: `hi ${i}` })) } },
    'an 8 MB avoid entry': { payload: { avoid_ingredients: ['z'.repeat(8 * 1024 * 1024)] } },
    'nested message lists': { payload: { messages: [{ role: 'user', content: tree(100, 3, []) }] } },
    'nested profile objects': { payload: { user_profile: otree(100, 3, {}) } },
    'a profile 5000 levels deep': { payload: { user_profile: { a: JSON.parse('['.repeat(5000) + ']'.repeat(5000)) } } },
    'nested constraint objects': { payload: { constraints: otree(100, 3, false) } },
    'nested avoid objects': { payload: { avoid_ingredients: otree(100, 3, {}) } },
    'nested flags': { payload: { safety_flags: { flag: tree(100, 3, false) } } },
    'nested flag lists': { payload: { safety_flags: tree(100, 3, 'x') } },
    'a flag object of 5000 names': { payload: { safety_flags: Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`f${i}`, false])) } },
  };
  // Only the reader is timed, not building the bodies. Reading any of these in full takes 80 ms or more.
  for (const [name, body] of Object.entries(bodies)) {
    const r = ms(() => context(body));
    assert.deepEqual([name, r.out], [name, { classes: [], sources: [] }]);
    assert.ok(r.ms < 50, `${name} took ${r.ms} ms`);
  }
});

test('the classification cache never keeps a long text', () => {
  for (const n of [257, 1000, 3999]) classes(`retinol serum ${'q'.repeat(n)}`);
  context({ payload: { messages: [{ role: 'user', content: 'p'.repeat(3000) }] } });
  const keys = signal._internal.classifyCacheKeys();
  assert.ok(keys.every((k) => k.length <= 256), `longest cached key: ${Math.max(...keys.map((k) => k.length))}`);
  assert.ok(signal._internal.classifyCacheSize() <= 2000);
});

test('the shared retinoid family: an ester, an acid, a prescription name or a non-English name can be negated too', () => {
  for (const text of [
    'retinyl palmitate free', 'retinyl palmitate free moisturizer', 'no retinyl palmitate', 'retinoic acid free',
    'retinoic acid free cream', 'vitamin a palmitate free', 'serum without vitamin a palmitate', 'differin free', 'tazorac free',
    'rétinoïde free cream', '不含视黄醛', '无阿达帕林', 'レチナールフリー', 'トレチノインなし', '아다팔렌 없는', '트레티노인 프리',
    'без третиноина', 'без адапалена',
  ]) {
    assert.deepEqual(classes(text), ['retinoid_negation'], text);
  }
  // still an ask, as on main
  for (const text of ['retinyl palmitate serum', 'vitamin a palmitate cream', 'retinyl palmitate free shipping', 'retinoic acid cream']) {
    assert.deepEqual(classes(text), [], text);
  }
  // an avoid list naming any family member
  for (const name of ['vitamin A palmitate', 'Differin', 'Epiduo', 'Tazorac', '阿达帕林', 'レチナール', '트레티노인', 'адапален', 'Rétinoïde']) {
    const out = signal.retinoidSafetyClassesForRequestContext({ payload: { constraints: { avoid_ingredients: [name] } } });
    assert.ok(out.classes.includes('retinoid_negation'), name);
  }
});

test('the shared retinoid family: Thai negations, and "vita" / "vitamina" are not vitamin A', () => {
  for (const text of ['ไม่มีเรตินอล', 'ปราศจากเรตินอล', 'ไม่ใช้เรตินอล', 'no vitamin a', 'vit a free', 'differin free', 'sin vitamina a',
    'no vitamina a', 'senza vitamina a', 'sem vitamina a', 'sans vitamine a', 'no vitamins a']) {
    assert.deepEqual(classes(text), ['retinoid_negation'], text);
  }
  for (const text of ['vita coco free', 'sin vitamina c', 'no vitamina c serum', 'vitamina c serum']) {
    assert.deepEqual(classes(text), [], text);
  }
  for (const name of ['Vita Coco', 'vitamina C']) {
    const out = signal.retinoidSafetyClassesForRequestContext({ payload: { constraints: { avoid_ingredients: [name] } } });
    assert.ok(!out.classes.includes('retinoid_negation'), name);
  }
  // a brand in a request still means the retinoid
  for (const name of ['Accutane', 'Differin', 'Aklief']) {
    const out = signal.retinoidSafetyClassesForRequestContext({ payload: { constraints: { avoid_ingredients: [name] } } });
    assert.ok(out.classes.includes('retinoid_negation'), name);
  }
});

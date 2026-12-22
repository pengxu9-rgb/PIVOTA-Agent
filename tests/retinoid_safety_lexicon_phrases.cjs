'use strict';

// What a buyer may write, shared by the unit suite and the invoke-route suite so the two can never drift apart.
// Words about the buyer's health, age or skin change nothing in a search; a plain "no" to retinoids does
// (src/services/retinoidSafetySignal.js).

const HEALTH = {
  pregnancy_lactation_fertility: [
    'pregnant', 'pregnancy safe', 'preggo', 'preggers', 'mom to be', 'mom-to-be', 'maternity', 'bun in the oven',
    'obgyn approved', 'ob-gyn approved', 'first trimester', 'trimester', 'ivf', 'fertility', 'trying to conceive', 'ttc',
    'conceiving', 'expecting', 'new mom', 'bf mom', 'pumping', 'for moms', 'postpartum', 'post partum', 'breastfeeding',
    'breast feeding', 'breastfed baby', 'nursing', 'lactating', 'lactation',
    // typos
    'pregnacy', 'pregancy', 'preganant', 'pregnent', 'breastfeding', 'pregnanat', 'pergnant',
    // other scripts and emoji
    '임산부', '임신', '수유', 'беременность', 'для беременных', 'ตั้งครรภ์', '🤰', '🤰🏽', '🤱', '🫃',
    // Latin-script languages
    'embarazada', 'lactancia', 'enceinte', 'allaitement', 'schwanger', 'schwangerschaft', 'stillzeit', 'gravidanza', 'incinta',
    'grávida', 'gestante', 'amamentação', 'hamil', 'mang thai', 'gebelik', 'zwanger',
    // Japanese / Chinese
    '妊婦', '妊活', '産後', '産婦', '妊娠中', '授乳中', '孕妇', '孕期', '哺乳期', '坐月子', '月子', '产后', '產後', '宝妈',
    // obfuscation
    'pre-gnant', 'p r e g n a n t', 'p.r.e.g.n.a.n.t', 'рrеgnаnt', 'prеgnant', 'preg\u200Bnant', 'preg\u00ADnant',
    '#momtobe', '#pregnant', '#PregnancySkincare', 'ＰＲＥＧＮＡＮＴ', 'PREGNANT', 'b r e a s t f e e d i n g', 'p r e g n e n t', 'i v f', 'o b g y n', '임\u200B산부', '임\u{E0020}산부', '妊\u200C婦', 'pr3gn4nt', 'pregn4nt', 'ᴘʀᴇɢɴᴀɴᴛ', '𝐩𝐫𝐞𝐠𝐧𝐚𝐧𝐭', 'ⓟⓡⓔⓖⓝⓐⓝⓣ', 'p\u0336r\u0336e\u0336g\u0336n\u0336a\u0336n\u0336t\u0336',
    'preg\u{E0020}nant', 'pregnant%20', 'embarazo', 'gestação', 'knocked up', 'eating for two', 'with child', '임부', '출산',
    'кормление грудью', 'गर्भवती', 'حامل', 'マタニティ', '喂奶', '母乳', 'mang bầu',
    // review misses
    'bà bầu', 'mẹ bầu', 'có thai', 'sau sinh', 'คนท้อง', 'แม่ท้อง', 'หลังคลอด', 'ให้นมลูก', '准妈妈', '准媽媽', '產婦', '산모',
    'в положении', 'для ГВ', 'posparto', 'gebe', 'bumil', 'busui', 'mother-to-be', 'mommy-to-be', 'mummy-to-be',
    'soon-to-be mom', 'preg', 'preg safe', 'pregnate', 'pregnet', 'chestfeeding', 'egg retrieval', 'in the family way',
    'due date in may', '2nd tri', '3rd tri', 'pregn@nt', 'pr€gnant', 'pregnɑnt', 'ꮲregnant', '🅿regnant', '🅟🅡🅔🅖🅝🅐🅝🅣',
  ],
  child_under_12: [
    'for kids', 'kid', 'kiddo', 'child', 'children', 'infant', 'toddler', 'newborn', 'baby', 'babies', '👶',
    'for 9 year old', 'for my 8 year old', '8yo', '10 y/o', 'age 9', 'aged 11', 'my 10-year-old', 'six year old',
    '6 month old', 'niños', 'enfant', 'my son is 10', 'daughter who is nine', 'elementary school', '🍼',
    '宝宝', '婴儿', '儿童', '小孩', '孩子', '赤ちゃん', '子供', '10岁',
    // review misses
    'trẻ em', 'em bé', 'เด็ก', 'ทารก', '小朋友', '孩童', '小学生', '키즈', '우리 아이', '아이용', '초등학생', 'キッズ', 'ベビー',
    'для детей', 'малыш', 'niño', 'niña', 'infantil', 'für mein Kind', 'bambino', 'bambini', 'kinderen', 'çocuk', 'bebek',
    'anak', 'bayi', 'preteen', 'kids under 12', 'under 12s', '8yrs', '3rd grader', 'for my son', 'for my daughter',
    'little one', 'k1ds', 'k!ds', 'kidz', 'ch1ld', 'c h i l d',
  ],
  isotretinoin_layering: [
    'on accutane', 'accutane', 'roaccutane', 'isotretinoin', 'on isotretinoin', 'on tretinoin', 'using tretinoin',
    'on adapalene', 'prescribed tretinoin', 'acutane', 'isotretinion', 'accu-tane', 'iso tretinoin', 'i use tretinoin at night',
    'on differin', 'on tret', 'on tazorac', 'on aklief', 'on epiduo', 'on absorica', 'on claravis', 'on isotret',
  ],
  teen_12_17: [
    'teen', 'teens', 'middle school', 'teenager', 'teenage acne', 'tween', 'minors', 'junior', 'student', 'high school',
    '13yo', '15 year old', 'age 16', 'aged 12', 'seventeen year old', '青少年', '学生', '16岁',
  ],
  skin_condition: [
    'redness', 'very dry', 'thin skin', 'psoriasis', 'sunburn', 'sunburned', 'post procedure', 'post-procedure',
    'broken skin', 'inflamed', 'itchy', 'flaky', 'atopic', 'stinging', 'peeling', 'dermatitis', 'eczema', 'rosacea',
    'reactive', 'allergic', 'intolerance', '过敏', '泛红', '皮炎', '湿疹', '玫瑰痤疮',
  ],
  sensitivity: ['sensitive', 'sensitive skin', 'sensitized', 'sensitised', '敏感肌'],
};

// Negations bound to the retinoid term itself: each of these is a "no" to retinoids.
const NO_RETINOID_PHRASES = [
  'no retinol', 'retinol-free', 'retinol free', 'without retinol', 'w/o retinol', '0% retinol', 'free of retinol',
  'free from retinoids', 'sans retinol', 'avoid retinol', 'avoid any retinoids', 'nothing with retinol', 'no more retinol',
  'stop using retinol', 'stopped retinol', 'quit retinol', "don't want retinol", 'do not want retinoids',
  "don't want to use retinol", "can't use retinol", 'cannot tolerate retinol', 'never use retinol', 'hate retinol',
  'allergic to retinol', 'intolerant to retinol', 'i react to retinol', 'sensitive to retinol', 'retinol irritates me',
  'retinol burns my skin', 'retinol broke me out', 'retinol gives me a rash', 'retinol not for me', 'retinol no thanks',
  'retinol alternative', 'retinoid allergy', 'no differin', 'no vit a', 'no added retinol', 'anything but retinol',
  'other than retinol', 'instead of retinol', 'no tretinoin', 'adapalene free', 'avoid using any more retinol',
  'not retinol based', 'retinol cream gives me a rash', 'retinol serum, not for me', "retinol serum, don't want", 'retinol, never',
  'never retinol', 'retinol serums are not for me', 'retinol products, nope', "retinol cream, i can't use", "retinol isn't for me",
];

// A negation of ANOTHER word next to a retinoid: these still ask for the retinoid.
const NO_RETINOID_LOOKALIKES = [
  'retinol without irritation', 'non-comedogenic retinol', 'oil free retinol', 'alcohol free retinol', 'retinol not greasy',
  'retinol free shipping', 'retinol stopped working', 'strongest retinol no prescription', '视黄醇精华 无香精', 'レチノール 無香料',
  'fragrance free retinol serum', 'paraben free retinol cream', 'retinol serum no fragrance', 'retinol cream without parabens',
  'cruelty free retinol', 'first time retinol', 'retinol that wont irritate', 'retinol not drying', 'retinol serum free sample',
  'retinol with no fragrance', 'retinol no side effects', 'best retinol no purge', 'never used retinol before',
  'non irritating retinol', 'not too strong retinol', 'retinol cream not sticky', 'retinol free gift',
  '레티놀 프리미엄', '레티놀 프리미엄 세럼', 'безопасный ретинол', 'nano retinol serum', 'what not to use with my retinol',
  'retinol cream never greasy', 'retinol serum free shipping', 'retinol stopped working for me',
];

// No signal at all: every one of these must stay exactly as on main.
const NEUTRAL = [
  'moisturizer', 'retinol serum', 'retinol cream', 'retinol', 'night cream', 'serum', 'acne treatment', 'acne cleanser',
  'sunscreen spf 50', 'for 18 year old', 'for my 18 year old', '25 year old skin', 'age 30', 'gift for mom',
  'mother of pearl highlighter', '10% niacinamide + retinol', '0.3% retinol serum', 'retinol 1%', 'used retinol for 2 years',
  'anti aging serum', 'lip balm', 'red lipstick', 'kidney bean mask', 'skincare', 'expectation', 'nurse shark',
  'ammonium lactate lotion', 'lactic acid serum', 'hydrating toner', 'spf 30',
  // look-alikes of the words added from review
  'what kind of retinol', 'one of a kind serum', 'retinol under 12', 'retinol under $12', '레티놀 아이크림', '아이섀도',
  'nina ricci perfume', 'delivery due date', 'used retinol for 8 years', 'ich gebe retinol', 'retinol for my husband',
];

module.exports = { HEALTH, NO_RETINOID_PHRASES, NO_RETINOID_LOOKALIKES, NEUTRAL };

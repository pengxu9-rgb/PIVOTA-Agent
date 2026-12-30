const { z } = require('zod');

const INTENT_VERSION = '1.0';

const LanguageEnum = z.enum(['zh', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'other']);
const DomainEnum = z.enum([
  'human_apparel',
  'toy_accessory',
  'home',
  'electronics',
  'beauty',
  'sports_outdoor',
  'other',
]);
const TargetTypeEnum = z.enum(['human', 'toy', 'pet', 'unknown']);
const AgeGroupEnum = z.enum(['adult', 'teen', 'kid', 'baby', 'all', 'unknown']);
const QueryClassEnum = z.enum([
  'lookup',
  'category',
  'attribute',
  'mission',
  'scenario',
  'gift',
  'exploratory',
  'non_shopping',
]);

const PivotaIntentV1Zod = z
  .object({
    intent_version: z.literal(INTENT_VERSION),
    language: LanguageEnum,
    primary_domain: DomainEnum,
    secondary_domains: z.array(DomainEnum).max(2).optional(),
    target_object: z
      .object({
        type: TargetTypeEnum,
        age_group: AgeGroupEnum,
        notes: z.string().max(200).optional(),
      })
      .strict(),
    category: z
      .object({
        required: z.array(z.string().max(64)).max(5),
        optional: z.array(z.string().max(64)).max(8),
      })
      .strict(),
    scenario: z
      .object({
        name: z.string().max(64),
        signals: z.array(z.string().max(48)).max(8),
      })
      .strict(),
    hard_constraints: z
      .object({
        temperature_c: z
          .object({
            min: z.number().nullable().optional(),
            max: z.number().nullable().optional(),
          })
          .strict()
          .optional(),
        must_include_keywords: z.array(z.string().max(32)).max(8).optional(),
        must_exclude_domains: z.array(z.string().max(32)).max(8).optional(),
        must_exclude_keywords: z.array(z.string().max(32)).max(16).optional(),
        in_stock_only: z.boolean().nullable().optional(),
        price: z
          .object({
            currency: z.string().max(8).nullable().optional(),
            min: z.number().nullable().optional(),
            max: z.number().nullable().optional(),
          })
          .strict()
          .optional(),
      })
      .strict(),
    soft_preferences: z
      .object({
        style: z.array(z.string().max(32)).max(6).optional(),
        colors: z.array(z.string().max(24)).max(6).optional(),
        brands: z.array(z.string().max(32)).max(6).optional(),
        materials: z.array(z.string().max(24)).max(6).optional(),
      })
      .strict(),
    confidence: z
      .object({
        overall: z.number().min(0).max(1),
        domain: z.number().min(0).max(1),
        target_object: z.number().min(0).max(1),
        category: z.number().min(0).max(1),
        notes: z.string().max(200).optional(),
      })
      .strict(),
    ambiguity: z
      .object({
        needs_clarification: z.boolean(),
        missing_slots: z.array(z.string().max(48)).max(6),
        clarifying_questions: z.array(z.string().max(120)).max(3).optional(),
      })
      .strict(),
    history_usage: z
      .object({
        used: z.boolean(),
        reason: z.string().max(200),
        used_queries: z.array(z.string().max(80)).max(5).optional(),
        ignored_queries: z.array(z.string().max(80)).max(5).optional(),
      })
      .strict(),
    query_class: QueryClassEnum.optional(),
  })
  .strict();

function detectLanguage(text) {
  if (!text) return 'other';
  // Japanese (Hiragana/Katakana) and Korean (Hangul)
  if (/[\u3040-\u30ff]/.test(text)) return 'ja';
  if (/[\uac00-\ud7af]/.test(text)) return 'ko';

  // Chinese (Han characters without kana/hangul)
  if (/[\u4e00-\u9fff]/.test(text)) return 'zh';

  const lower = String(text).toLowerCase();

  // Spanish / French (lightweight heuristic via common stopwords)
  const esHits = [' por ', ' por favor', ' voy ', ' ir ', ' con ', ' mi ', ' perro', ' ropa', ' frío', ' senderismo']
    .map((s) => s.trim())
    .filter(Boolean)
    .some((s) => lower.includes(s));
  if (esHits || /[¿¡ñáéíóúü]/i.test(text)) return 'es';

  const frHits = [' bonjour', ' je ', ' avec ', ' mon ', ' chien', ' vêtements', ' froid', ' randonnée']
    .map((s) => s.trim())
    .filter(Boolean)
    .some((s) => lower.includes(s));
  if (frHits || /[çœàâæéèêëîïôœùûüÿ]/i.test(text)) return 'fr';

  return 'en';
}

// "toy" is ambiguous (e.g. "toy breeds" for dogs). Avoid treating it as a strong signal.
const TOY_KEYWORDS_STRONG = [
  'labubu',
  'pop mart',
  'doll',
  'vinyl face doll',
  'vinyl figure',
  'collectible figure',
  'action figure',
  'figurine',
  'doll clothes',
  'doll outfit',
  'toy accessory',
  'toy accessories',
  'plush',
  'blind box',
  '盲盒',
  '公仔',
  '娃娃',
  '娃衣',
  '玩具配饰',
  '玩具配件',
];

const TOY_KEYWORDS_WEAK = ['toy', 'toys', '玩具'];
const TOY_KEYWORDS = [...TOY_KEYWORDS_STRONG, ...TOY_KEYWORDS_WEAK];

const OUTERWEAR_KEYWORDS_ZH = [
  '外套',
  '大衣',
  '羽绒服',
  '冲锋衣',
  '风衣',
  '棉服',
  '夹克',
  '保暖',
  '御寒',
];

const OUTERWEAR_KEYWORDS_EN = [
  'coat',
  'jacket',
  'parka',
  'puffer',
  'down jacket',
  'outerwear',
  'shell',
  'windbreaker',
];

const COLD_SCENARIO_SIGNALS_ZH = ['山上', '登山', '徒步', '爬山', '露营', '很冷', '降温', '低温', '下雪'];
const COLD_SCENARIO_SIGNALS_EN = ['mountain', 'hiking', 'camping', 'cold', 'snow', 'freezing', 'winter'];

// "衣服" is too generic and appears in many contexts (including "sexy outfit").
// Keep this list focused on gendered signals and common women clothing terms.
const WOMEN_CLOTHING_SIGNALS_ZH = ['女生', '女装', '女士', '女人', '女孩', '穿搭', '裙子', '连衣裙', '上衣', '裤子'];
const WOMEN_CLOTHING_SIGNALS_EN = [
  'women',
  "women's",
  'womens',
  'girl',
  "girl's",
  'girls',
  'clothes',
  'clothing',
  'outfit',
  'dress',
  'skirt',
  'top',
  'blouse',
  'shirt',
  'pants',
  'jeans',
  'hoodie',
  'sweater',
  'blazer',
  'cardigan',
  'leggings',
  'shorts',
  'robe',
  'loungewear',
  'activewear',
  'athleisure',
];

function extractHumanApparelCategories(text) {
  const t = String(text || '');
  const lower = t.toLowerCase();
  if (!t) return [];

  const categories = [];
  const push = (...values) => {
    for (const value of values) {
      const normalized = String(value || '').trim();
      if (normalized && !categories.includes(normalized)) categories.push(normalized);
    }
  };

  if (/blazer/.test(lower)) push('blazer');
  if (/cardigan/.test(lower)) push('cardigan');
  if (/\bdress(es)?\b/.test(lower) || /连衣裙|裙子/.test(t)) push('dress');
  if (/\b(skirt|skirts)\b/.test(lower)) push('skirt');
  if (/\b(blouse|shirt|tee|t-shirt|t shirt|tshirt|top|tops|tank)\b/.test(lower) || /上衣/.test(t)) {
    push('top');
  }
  if (/\b(hoodie|hoodies)\b/.test(lower)) push('hoodie');
  if (/\b(sweater|sweaters|sweatshirt|sweatshirts)\b/.test(lower)) push('sweater');
  if (/\b(jeans|trousers|pants|shorts|leggings)\b/.test(lower) || /裤子/.test(t)) push('bottoms');
  if (/\b(robe|robes)\b/.test(lower)) push('robe');
  if (/\b(sneaker|sneakers|shoe|shoes|boot|boots|heel|heels|sandal|sandals)\b/.test(lower)) {
    push('footwear');
  }
  if (/\b(activewear|athleisure|sports bra|sports bra set|yoga set|matching set|co-ord|coord|tracksuit|sweatsuit)\b/.test(lower)) {
    push('activewear');
  }

  return categories.slice(0, 3);
}

const PET_SIGNALS_ZH = [
  '狗',
  '狗狗',
  '小狗',
  '猫',
  '猫猫',
  '宠物',
  '遛狗',
  '狗衣服',
  '宠物衣服',
  '背带',
  '胸背',
  '牵引',
  '牵引绳',
  '遛狗绳',
  '狗链',
  '项圈',
  '狗背带',
  '宠物背带',
];
const PET_SIGNALS_EN = [
  'dog',
  "dog's",
  'puppy',
  'cat',
  "cat's",
  'pet',
  'pets',
  'dog coat',
  'dog jacket',
  'dog sweater',
  'pet apparel',
  'dog harness',
  'pet harness',
  'harness',
  'leash',
];
const PET_SIGNALS_ES = [
  'perro',
  'perros',
  'perrita',
  'cachorro',
  'mascota',
  'mascotas',
  'gato',
  'gatos',
  'ropa para perro',
  'abrigo para perro',
  'chaqueta para perro',
  'ropa de perro',
  'arnes',
  'arnés',
  'correa',
];
const PET_SIGNALS_FR = [
  'chien',
  'chiens',
  'chienne',
  'chiot',
  'animal',
  'animaux',
  'chat',
  'chats',
  'vêtement pour chien',
  'manteau pour chien',
  'vêtements pour chien',
  'harnais',
  'laisse',
];
const PET_SIGNALS_JA = ['犬', 'わんちゃん', '猫', 'ペット', '犬服', '猫服', 'ハーネス', 'リード', '胴輪'];

// Common dog-breed references that users might use without saying "dog".
const PET_BREED_SIGNALS_ZH = ['边牧', '边境牧羊犬'];
const PET_BREED_SIGNALS_EN = ['border collie'];

// Sleepwear / pajamas (human apparel). Keep broad enough for multilingual queries.
const SLEEPWEAR_SIGNALS_ZH = ['睡衣', '家居服', '睡裙', '睡袍', '睡裤', '睡衣套装', '居家'];
const SLEEPWEAR_SIGNALS_EN = ['pajama', 'pyjama', 'sleepwear', 'loungewear', 'nightwear', 'nightgown'];
const SLEEPWEAR_SIGNALS_ES = ['pijama', 'ropa de dormir', 'ropa de noche', 'camisón', 'camison'];
const SLEEPWEAR_SIGNALS_FR = ['pyjama', 'vêtement de nuit', 'vetement de nuit', 'nuisette', 'robe de nuit'];
const SLEEPWEAR_SIGNALS_JA = ['パジャマ', 'ルームウェア', 'ナイトウェア', '寝巻き'];

const GREETING_SIGNALS_ZH = ['你好', '嗨', '哈喽', '在吗', 'hello', 'hi', 'hey'];
const GREETING_SIGNALS_EN = ['hi', 'hello', 'hey', 'yo', 'sup', 'how are you', "what's up"];
const CHITCHAT_SIGNALS_ZH = ['聊聊', '随便聊', '唠嗑', '无聊', '陪我聊', '想聊天'];
const CHITCHAT_SIGNALS_EN = ['just chat', 'chat', 'talk', 'bored', 'kill time'];

// Browse signals should be truly "browse" (no clear shopping goal). Avoid triggering
// browse for common request phrasing like “推荐一些XX”.
const BROWSE_SIGNALS_ZH = ['随便看看', '逛逛', '看看有什么', '热门', '有什么好物', '就先看看'];
const BROWSE_SIGNALS_EN = [
  'recommend something',
  'show me popular',
  'popular items',
  'browse',
  'show me something',
  'surprise me',
];
const SCENARIO_SIGNALS_ZH = ['约会', '約會', '通勤', '上班', '面试', '面試', '露营', '露營', '登山', '徒步', 'hiking', '出差', '旅行', '旅游'];
const SCENARIO_SIGNALS_EN = ['date', 'date night', 'commute', 'interview', 'camping', 'hiking', 'travel', 'business trip'];
const MISSION_SIGNALS_ZH = ['要买', '要買', '需要', '清单', '清單', '准备', '準備', '带什么', '帶什麼', '买什么', '買什麼'];
const MISSION_SIGNALS_EN = ['need to buy', 'checklist', 'what should i buy', 'what to bring', 'starter kit'];
const GIFT_SIGNALS_ZH = ['送礼', '送禮', '送朋友', '送女朋友', '送男朋友', '礼物', '禮物'];
const GIFT_SIGNALS_EN = ['gift', 'for my girlfriend', 'for my boyfriend', 'for my friend', 'birthday present'];
const NON_SHOPPING_SIGNALS_ZH = ['怎么用', '怎麼用', '教程', '教我', '退货', '退貨', '售后', '售後', '攻略'];
const NON_SHOPPING_SIGNALS_EN = ['how to', 'tutorial', 'guide', 'return policy', 'refund policy', 'after sales'];

const LINGERIE_SIGNALS_ZH = ['内衣', '性感内衣', '文胸', '胸罩', '丁字裤', '情趣', '情趣内衣', '成人用品'];
const LINGERIE_SIGNALS_EN = ['lingerie', 'underwear', 'bra', 'panties', 'panty', 'thong', 'sexy lingerie'];
const LINGERIE_SIGNALS_ES = ['lenceria', 'lencería', 'ropa interior', 'sujetador', 'bragas', 'tanga'];
const LINGERIE_SIGNALS_FR = ['lingerie', 'sous-vetement', 'sous-vêtement', 'soutien-gorge', 'culotte', 'string'];
const LINGERIE_SIGNALS_JA = ['下着', 'ランジェリー', 'ブラ', 'パンティ', 'セクシー'];

// Beauty / makeup tools (Tool-first). Keep broad enough for multilingual queries.
const BEAUTY_TOOL_SIGNALS_ZH = [
  '化妆工具',
  '美妆工具',
  '底妆工具',
  '上妆工具',
  '化妆刷',
  '刷具',
  '刷子',
  '底妆刷',
  '粉底刷',
  '散粉刷',
  '腮红刷',
  '修容刷',
  '遮瑕刷',
  '眼影刷',
  '晕染刷',
  '眉刷',
  '唇刷',
  '美妆蛋',
  '海绵蛋',
  '粉扑',
  '气垫扑',
  '睫毛夹',
  '清洁垫',
  '刷具清洁',
  '刷具清洗',
  '刷具套装',
  '卡粉',
  '不卡粉',
];
const BEAUTY_TOOL_SIGNALS_EN = [
  'cosmetic tools',
  'makeup tools',
  'makeup brush',
  'brush set',
  'makeup brush set',
  'foundation brush',
  'powder brush',
  'blush brush',
  'contour brush',
  'concealer brush',
  'eyeshadow brush',
  'blending brush',
  'makeup sponge',
  'beauty blender',
  'powder puff',
  'cushion puff',
  'eyelash curler',
  'brush cleaner',
  'cleaning pad',
];
const BEAUTY_TOOL_SIGNALS_ES = [
  'brocha',
  'brochas',
  'brocha de base',
  'brocha para base',
  'brocha para polvo',
  'brocha para rubor',
  'esponja de maquillaje',
  'borla',
  'rizador de pestañas',
  'kit de brochas',
];
const BEAUTY_TOOL_SIGNALS_FR = [
  'pinceau',
  'pinceaux',
  'pinceau fond de teint',
  'pinceau poudre',
  'pinceau blush',
  'éponge maquillage',
  'houppette',
  'recourbe-cils',
  'set de pinceaux',
];
const BEAUTY_TOOL_SIGNALS_JA = [
  'メイクブラシ',
  'ブラシ',
  '化粧筆',
  'ブラシセット',
  'ファンデーションブラシ',
  'パウダーブラシ',
  'チークブラシ',
  'コンシーラーブラシ',
  'アイシャドウブラシ',
  'ブレンディングブラシ',
  'メイクスポンジ',
  'パフ',
  'ビューラー',
];

// Eye shadow / eye brushes (subcategory under beauty tools).
// We treat this as a dedicated scenario so we don't accidentally output full-face kits.
const EYE_SHADOW_BRUSH_SIGNALS_ZH = [
  '眼影刷',
  '眼部刷',
  '眼妆刷',
  '晕染刷',
  '过渡刷',
  '铺色刷',
  '细节刷',
  '铅笔刷',
  '烟熏刷',
  '眼线刷',
  '下眼睑刷',
  '卧蚕刷',
  '眼窝刷',
  '贴根部',
  '填充睫毛根部',
];
const EYE_SHADOW_BRUSH_SIGNALS_EN = [
  'eyeshadow brush',
  'eye brush',
  'blending brush',
  'shader brush',
  'flat shader',
  'packing brush',
  'crease brush',
  'pencil brush',
  'smudger',
  'smudger brush',
  'eyeliner brush',
  'tightline',
  'lower lash brush',
];
const EYE_SHADOW_BRUSH_SIGNALS_JA = [
  'アイシャドウブラシ',
  '目元ブラシ',
  'ブレンディングブラシ',
  'ぼかし',
  '平筆',
  'クリースブラシ',
  '鉛筆ブラシ',
  'スマッジャー',
  'アイライナーブラシ',
  '下まぶた',
];
const EYE_SHADOW_BRUSH_SIGNALS_FR = [
  'pinceau fard à paupières',
  'pinceau pour les yeux',
  'pinceau estompeur',
  'pinceau plat',
  'pinceau creux',
  'pinceau crayon',
  'pinceau smoky',
  'pinceau eye-liner',
];
const EYE_SHADOW_BRUSH_SIGNALS_ES = [
  'pincel de sombra',
  'pincel de ojos',
  'pincel difuminador',
  'pincel plano',
  'pincel de cuenca',
  'pincel lápiz',
  'pincel smoky',
  'pincel delineador',
];

// Beauty (non-tool) product cues.
// Used to avoid wrongly inheriting "beauty_tools" mission from previous turns
// when the latest query clearly points to brand/product lookup (e.g., IPSA toner).
const BEAUTY_PRODUCT_NON_TOOL_SIGNALS_ZH = [
  '流金水',
  '化妆水',
  '爽肤水',
  '精华',
  '精华液',
  '乳液',
  '面霜',
  '防晒',
  '防晒霜',
  '洁面',
  '洗面奶',
  '面膜',
  '洗发水',
  '洗髮水',
  '发油',
  '髮油',
  '发膜',
  '髮膜',
  '润唇膏',
  '潤唇膏',
  '润唇',
  '潤唇',
  '护唇',
  '護唇',
  '唇膜',
  '沐浴露',
  '身体乳',
  '身體乳',
  '粉底液',
  '气垫',
  '口红',
];
const BEAUTY_PRODUCT_NON_TOOL_SIGNALS_EN = [
  'serum',
  'essence',
  'toner',
  'lotion',
  'moisturizer',
  'cleanser',
  'sunscreen',
  'cream',
  'shampoo',
  'dry shampoo',
  'hair oil',
  'scalp oil',
  'hair serum',
  'hair mask',
  'lip balm',
  'lip treatment',
  'lip oil',
  'lip mask',
  'lip butter',
  'body wash',
  'body cleanser',
  'shower gel',
  'body lotion',
  'body cream',
  'body oil',
  'body butter',
  'foundation',
  'cushion',
  'lipstick',
];
const BEAUTY_PRODUCT_NON_TOOL_SIGNALS_ES = [
  'suero',
  'esencia',
  'tónico',
  'loción',
  'hidratante',
  'limpiador',
  'protector solar',
  'crema',
  'champú',
  'shampoo',
  'aceite capilar',
  'bálsamo labial',
  'tratamiento labial',
  'gel de ducha',
  'loción corporal',
  'base',
];
const BEAUTY_PRODUCT_NON_TOOL_SIGNALS_FR = [
  'sérum',
  'serum',
  'essence',
  'tonique',
  'lotion',
  'hydratant',
  'nettoyant',
  'crème',
  'creme',
  'shampooing',
  'huile capillaire',
  'baume à lèvres',
  'baume a levres',
  'soin des lèvres',
  'gel douche',
  'lotion pour le corps',
  'fond de teint',
];
const BEAUTY_PRODUCT_NON_TOOL_SIGNALS_JA = [
  '化粧水',
  '美容液',
  '乳液',
  'クリーム',
  '日焼け止め',
  'クレンザー',
  'シャンプー',
  'ヘアオイル',
  'ヘアマスク',
  'リップバーム',
  'リップトリートメント',
  'リップオイル',
  'ボディウォッシュ',
  'ボディローション',
  'ファンデーション',
];
const BEAUTY_BRAND_ALIAS_SIGNALS = ['ipsa', '茵芙莎', 'winona', '薇诺娜'];
const BEAUTY_STRONG_LOOKUP_SIGNALS = [
  ...BEAUTY_BRAND_ALIAS_SIGNALS,
  'the ordinary',
  'ordinary',
  'sk ii',
  'sk-ii',
  'skii',
  'time reset aqua',
  '流金水',
  '神仙水',
];
const BEAUTY_GENERAL_SIGNALS_ZH = [
  '化妆',
  '化妝',
  '妆容',
  '妝容',
  '彩妆',
  '彩妝',
  '底妆',
  '底妝',
  '眼妆',
  '眼妝',
  '唇妆',
  '唇妝',
  '约会妆',
  '約會妝',
  '通勤妆',
  '通勤妝',
  '护肤',
  '護膚',
  '美妆',
  '美妝',
  '上妆',
  '上妝',
  '出差护肤',
  '出差護膚',
  '旅行护肤',
  '旅行護膚',
  '香水',
  '香氛',
  '古龙',
  '古龍',
];
const BEAUTY_GENERAL_SIGNALS_EN = [
  'makeup',
  'cosmetic',
  'cosmetics',
  'beauty routine',
  'skincare',
  'skin care',
  'date makeup',
  'date-night makeup',
  'travel skincare',
  'business trip skincare',
  'perfume',
  'fragrance',
  'cologne',
  'body mist',
];
const BEAUTY_GENERAL_SIGNALS_ES = [
  'maquillaje',
  'rutina de belleza',
  'cuidado de la piel',
  'skincare',
  'perfume',
  'fragancia',
  'colonia',
];
const BEAUTY_GENERAL_SIGNALS_FR = [
  'maquillage',
  'routine beauté',
  'soin de la peau',
  'skincare',
  'parfum',
  'fragrance',
  'eau de parfum',
];
const BEAUTY_GENERAL_SIGNALS_JA = [
  'メイク',
  'メイクアップ',
  '化粧',
  'スキンケア',
  '香水',
  'フレグランス',
  'コロン',
];

function includesAny(haystack, needles) {
  if (!haystack) return false;
  const text = String(haystack);
  const lowered = text.toLowerCase();

  const matchesWord = (word) => {
    const escaped = String(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Word-boundary matching prevents false positives like "hi" in "clothing",
    // or "bra" in "breathable".
    const re = new RegExp(`\\b${escaped}\\b`, 'i');
    return re.test(text);
  };

  return needles.some((k) => {
    const needle = String(k || '').trim();
    if (!needle) return false;
    const n = needle.toLowerCase();

    // For very short ASCII tokens (common greetings like "hi"), use word boundaries.
    if (/^[a-z0-9]{1,3}$/.test(n)) {
      return matchesWord(n);
    }

    return lowered.includes(n);
  });
}

function hasBeautyBrandOrProductSignal(text) {
  const t = String(text || '');
  if (!t) return false;

  const hasBrandOrProductCue =
    includesAny(t, BEAUTY_BRAND_ALIAS_SIGNALS) ||
    includesAny(t, BEAUTY_PRODUCT_NON_TOOL_SIGNALS_ZH) ||
    includesAny(t, BEAUTY_PRODUCT_NON_TOOL_SIGNALS_EN) ||
    includesAny(t, BEAUTY_PRODUCT_NON_TOOL_SIGNALS_ES) ||
    includesAny(t, BEAUTY_PRODUCT_NON_TOOL_SIGNALS_FR) ||
    includesAny(t, BEAUTY_PRODUCT_NON_TOOL_SIGNALS_JA);

  const lower = t.toLowerCase();
  const hasAvailabilityCue =
    /有货|库存|有没有|能买吗|哪里买|available|availability|in stock|where to buy/.test(lower);

  return hasBrandOrProductCue || hasAvailabilityCue;
}

function hasBeautyGenericProductSignal(text) {
  const t = String(text || '');
  if (!t) return false;
  return (
    includesAny(t, BEAUTY_PRODUCT_NON_TOOL_SIGNALS_ZH) ||
    includesAny(t, BEAUTY_PRODUCT_NON_TOOL_SIGNALS_EN) ||
    includesAny(t, BEAUTY_PRODUCT_NON_TOOL_SIGNALS_ES) ||
    includesAny(t, BEAUTY_PRODUCT_NON_TOOL_SIGNALS_FR) ||
    includesAny(t, BEAUTY_PRODUCT_NON_TOOL_SIGNALS_JA)
  );
}

function hasBeautyAttributeModifier(text) {
  const t = String(text || '');
  if (!t) return false;
  const lower = t.toLowerCase();
  return (
    /\b(spf\s*\d{1,3}|pa\+{1,4}|hydrating|moisturi(?:z|s)ing|brightening|soothing|repair(?:ing)?|niacinamide|retinol|retinal|ceramide|hyaluronic|salicylic|glycolic|peptide|vitamin c|azelaic|tranexamic|fragrance[-\s]?free)\b/i.test(
      lower,
    ) ||
    /\b\d{1,3}\s*%/.test(lower) ||
    /(防晒指数|防曬指數|保湿|保濕|补水|補水|舒缓|舒緩|修护|修護|烟酰胺|菸鹼醯胺|神经酰胺|神經醯胺|玻尿酸|视黄醇|視黃醇|水杨酸|水楊酸|果酸|壬二酸|传明酸|傳明酸|维他命c|維他命c)/.test(
      t,
    ) ||
    /(日焼け止め指数|保湿|うるおい|ナイアシンアミド|セラミド|ヒアルロン酸|レチノール|ビタミンc)/.test(
      t,
    )
  );
}

function hasBeautyStrongLookupSignal(text) {
  const t = String(text || '');
  if (!t) return false;
  const lower = t.toLowerCase();
  const hasStrongAlias = includesAny(t, BEAUTY_STRONG_LOOKUP_SIGNALS);
  if (!hasStrongAlias) return false;

  const hasAvailabilityCue =
    /有货|库存|有没有|能买吗|哪里买|available|availability|in stock|where to buy/.test(lower);
  const hasSpecificProductCue =
    hasBeautyGenericProductSignal(t) ||
    hasBeautyAttributeModifier(t) ||
    /\b\d{1,3}\s*%/.test(lower);
  const tokenCount = lower.split(/\s+/g).filter(Boolean).length;

  return hasAvailabilityCue || hasSpecificProductCue || tokenCount <= 2;
}

function isToyBreedContext(text) {
  return /\btoy\s+(?:poodle|breed|dog|puppy)\b/i.test(String(text || ''));
}

function isNegatedPetContext(text) {
  const t = String(text || '');
  const lower = t.toLowerCase();

  // Chinese negation patterns: "不是小狗的/不是狗的/不是宠物的/不要宠物"
  if (/不是.{0,6}(狗|小狗|宠物|猫)/.test(t)) return true;
  if (/不(要|给).{0,8}(狗|小狗|宠物|猫)/.test(t)) return true;

  // English
  if (/\b(not for|no|not a)\s+(dog|pet|cat)\b/i.test(lower)) return true;

  // Japanese
  if (/(犬|ペット|猫).{0,6}(じゃない|ではない|じゃなく)/.test(t)) return true;

  // French / Spanish (lightweight heuristics)
  if (/\b(pas|non)\b.*\b(chien|animal|chat)\b/i.test(t)) return true;
  if (/\b(no)\b.*\b(perro|mascota|gato)\b/i.test(t)) return true;

  return false;
}

function inferRecentMissionFromHistory(recent_queries = [], recent_messages = []) {
  const classify = (t) => {
    if (!t) return null;
    const isToy = includesAny(t, TOY_KEYWORDS) && !isToyBreedContext(t);
    if (isToy) return 'toy_accessory';
    const isPet =
      includesAny(t, PET_SIGNALS_ZH) ||
      includesAny(t, PET_SIGNALS_EN) ||
      includesAny(t, PET_SIGNALS_ES) ||
      includesAny(t, PET_SIGNALS_FR) ||
      includesAny(t, PET_SIGNALS_JA) ||
      includesAny(t, PET_BREED_SIGNALS_ZH) ||
      includesAny(t, PET_BREED_SIGNALS_EN);
    if (isPet) return 'pet_apparel';
    const isSleepwear =
      includesAny(t, SLEEPWEAR_SIGNALS_ZH) ||
      includesAny(t, SLEEPWEAR_SIGNALS_EN) ||
      includesAny(t, SLEEPWEAR_SIGNALS_ES) ||
      includesAny(t, SLEEPWEAR_SIGNALS_FR) ||
      includesAny(t, SLEEPWEAR_SIGNALS_JA);
    if (isSleepwear) return 'sleepwear';
    const isEye =
      includesAny(t, EYE_SHADOW_BRUSH_SIGNALS_ZH) ||
      includesAny(t, EYE_SHADOW_BRUSH_SIGNALS_EN) ||
      includesAny(t, EYE_SHADOW_BRUSH_SIGNALS_ES) ||
      includesAny(t, EYE_SHADOW_BRUSH_SIGNALS_FR) ||
      includesAny(t, EYE_SHADOW_BRUSH_SIGNALS_JA) ||
      (/眼影/.test(t) && /刷/.test(t)) ||
      (/\beye\s*shadow\b/i.test(t) && /\bbrush\b/i.test(t)) ||
      (/アイシャドウ/.test(t) && /ブラシ/.test(t));
    if (isEye) return 'eye_shadow_brush';
    const isBeauty =
      includesAny(t, BEAUTY_TOOL_SIGNALS_ZH) ||
      includesAny(t, BEAUTY_TOOL_SIGNALS_EN) ||
      includesAny(t, BEAUTY_TOOL_SIGNALS_ES) ||
      includesAny(t, BEAUTY_TOOL_SIGNALS_FR) ||
      includesAny(t, BEAUTY_TOOL_SIGNALS_JA);
    if (isBeauty) return 'beauty_tools';
    return null;
  };

  // Prefer explicit mission signals in chat messages (most recent turn) over
  // aggregated "recent_queries", which may include older sessions.
  if (Array.isArray(recent_messages) && recent_messages.length) {
    for (let i = recent_messages.length - 1; i >= 0; i -= 1) {
      const m = recent_messages[i];
      if (!m || m.role !== 'user' || !m.content) continue;
      const mission = classify(String(m.content));
      if (mission) return mission;
    }
  }

  if (Array.isArray(recent_queries) && recent_queries.length) {
    for (let i = recent_queries.length - 1; i >= 0; i -= 1) {
      const q = recent_queries[i];
      if (!q) continue;
      const mission = classify(String(q));
      if (mission) return mission;
    }
  }

  return null;
}

// Only the kernel's catalog request and its supplemental sources use this
// rollout. Other searches retain their existing budget parser setting.
function generalCatalogEnabled() {
  return process.env.MCP_GENERAL_CATALOG_SEARCH_ENABLED === '1';
}

// Default OFF: the parser below is byte-identical to its pre-flag behaviour unless this is set,
// except that a strength or size number is never a price in either state (maskStrengthNumbers).
function budgetRequiresMarker() {
  return ['1', 'true', 'yes', 'on'].includes(
    String(process.env.SEARCH_BUDGET_REQUIRE_MARKER || '').trim().toLowerCase(),
  );
}

// SEARCH_BUDGET_REQUIRE_MARKER helpers. A size, strength, SPF, age or duration next to a
// number makes it not a price ("under 50ml", "spf50以上", "under 30 years old") -- but only
// when the amount carries no currency marker of its own: "under $30 SPF 50 sunscreen" and
// "300元以内 spf50" are budgets.
const BUDGET_CURRENCY_MARKER_RE =
  /s\$|[$€£¥￥元块円刀]|\b(?:sgd|usd|eur|gbp|cny|rmb|jpy|dollars?|euros?|pounds?|yuan|yen|bucks|quid)\b|美元|美金|欧元|英镑|人民币|日元|日圆|新加坡元/i;
const NOT_A_PRICE_UNIT_AFTER_RE =
  /^\s*(?:%|pa\s*\+|(?:ml|l|g|gr|grams?|kg|oz|fl|percent|pct|ct|count|packs?(?!\s+of)|pk|pcs|pieces|mm|cm|inch(?:es)?|spf|years?|yrs?|yo|y\/o|age|minutes?|mins?|hours?|hrs?|days?|weeks?|months?)(?![a-z'’]))/i;
// Right after the number: a glued Latin letter ("111SKIN", "30CE"), "-in-1", a count noun,
// or a CJK classifier.
const COUNT_WORD_AFTER_RE =
  /^(?:[a-z]|\s*-?\s*in\s*-?\s*\d|\s*-?\s*(?:items?|products?|pieces?|reviews?|ratings?|stars?|drops?|pumps?|layers?|coats?|swipes?|steps?|uses?|applications?|times?|shades?|colou?rs?|options?|picks?|results?|ingredients?|brands?|people|users?|followers?|likes?|views?|sold|k|h)\b|\s*(?:个|件|支|瓶|步|款|种|片|盒|套|次|天|岁|层))/i;
// A plural word after a number with no currency of its own counts things ("about 20
// lipsticks", "2-3 serums"); "is"/"this"/"less" and friends are not plurals.
const PLURAL_WORD_AFTER_RE = /^\s*-?\s*(?!(?:is|this|was|has|yes|plus|less|as|us)\b)[a-z]*s\b/i;
const CURRENCY_WORD_AFTER_RE =
  /^\s*(?:s\$|sgd|usd|eur|gbp|cny|rmb|jpy|dollars?|euros?|pounds?|yuan|yen|bucks|quid|元|块钱|块|円|刀|美元|美金|欧元|英镑|人民币|日元)/i;
// The parser's budget-marker vocabulary. Each source string below is used verbatim by the parser
// regex named next to it AND by the strength mask's bound-word check, so the two cannot drift:
// a number the parser could read as a budget is never swallowed by a strength next to it.
//   bound words before a number (boundedAmountMatch)
const BOUNDED_PREFIX_WORDS_SRC =
  '以内|以下|不超过|至多|最多|at most|up to|under|<=|＜=|≤|less than|below|以上|至少|不低于|>=|＞=|≥|over|above|more than|at least|from|starting from|starting at';
//   "budget" words before a number (budgetWordMatch)
const BUDGET_WORD_PREFIX_SRC =
  '\\b(?:max(?:imum)?\\s+)?budget(?:\\s+of)?(?:\\s*(?:is|:))?\\s*|预算(?:\\s*(?:是|在|大概|大约))?\\s*';
//   soft bounds before a number (softBoundMatch)
const SOFT_BOUND_PREFIX_SRC =
  '\\b(?:max(?:imum)?|around|about|approx(?:imately)?|roughly)(?:\\s*(?:is|:))?\\s*|(?<![\\d.\\uE000]\\s?)[<~≈]\\s*';
//   price words before a range (findMarkedBudgetRange)
const RANGE_PRICE_WORD_SRC =
  '(?:\\b(?:price|priced|budget|range|spend|cost|around|about|approx(?:imately)?|roughly)\\b|预算|价格|价位)\\s*(?:of|is|in|:|在|是)?\\s*';
//   bounds after a number (postfixBound, cjkPostfixBound) and after a range (findMarkedBudgetRange)
const POSTFIX_BOUND_SRC = 'bucks\\b|quid\\b|or less\\b|or under\\b|and under\\b|and below\\b|max\\b';
const CJK_CURRENCY_SUFFIX_SRC = '元|块钱|块|美元|美金|日元|円|刀(?!片|头)';
const CJK_BOUND_SUFFIX_SRC = '以内|以下|以上|左右|起';
const RANGE_BOUND_SUFFIX_SRC = '之间';
//   currency words after a number (currencyAmountMatch)
const CURRENCY_SUFFIX_WORDS_SRC =
  'sgd|usd|eur|gbp|cny|rmb|jpy|singapore dollars?|dollars?|euros?|pounds?|yuan|yen|新加坡元|美元|美金|欧元|英镑|人民币|日元|日圆|円';
const CURRENCY_SUFFIX_AMOUNT_RE = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(?:${CURRENCY_SUFFIX_WORDS_SRC})`, 'i');
const BOUNDED_AMOUNT_RE = new RegExp(
  `(?:${BOUNDED_PREFIX_WORDS_SRC})\\s*(?:s\\$|[$€£¥￥]|sgd|usd|eur|gbp|cny|rmb|jpy)?\\s*(\\d+(?:\\.\\d+)?)`,
  'i',
);
const BUDGET_WORD_AMOUNT_RE = new RegExp(
  `(?:${BUDGET_WORD_PREFIX_SRC})(?:(?:s\\$|[$€£¥￥])\\s*)?(\\d+(?:\\.\\d+)?)`,
  'i',
);
const SOFT_BOUND_AMOUNT_RE = new RegExp(
  `(?:${SOFT_BOUND_PREFIX_SRC})(?:(?:s\\$|[$€£¥￥])\\s*)?(\\d+(?:\\.\\d+)?)`,
  'i',
);
const RANGE_PRICE_WORD_BEFORE_RE = new RegExp(`${RANGE_PRICE_WORD_SRC}$`, 'i');
const RANGE_BOUND_SUFFIX_RE = new RegExp(`^\\s*(?:${RANGE_BOUND_SUFFIX_SRC})`);
const CJK_POSTFIX_BOUND_RE = new RegExp(
  `(\\d+(?:\\.\\d+)?)\\s*(?:${CJK_CURRENCY_SUFFIX_SRC})?\\s*(?:${CJK_BOUND_SUFFIX_SRC})`,
);
const POSTFIX_BOUND_RE = new RegExp(`(?<![a-z\\d.])(\\d+(?:\\.\\d+)?)\\s*(?:${POSTFIX_BOUND_SRC})`, 'i');
// "spf" must start a word -- with a masked number counted as the digit it replaced, so the masked
// "50spf under 30" is not "spf under 30" (review r7, X2). On text without a mask this is exactly \b.
const SPF_BEFORE_RE =
  /(?<![a-z\d_\uE000])spf\s*(?:(?:about|around|approx(?:imately)?|roughly|max(?:imum)?|over|above|under|below|at least|at most|more than|less than|[~<>≈≥≤]=?)\s*)?$/i;

// A strength or a size is never a price, with the flag on or off. Before any budget regex runs,
// every such number is masked out of the text the parser reads:
//   * a number followed by "%" / "％" / "percent" / "per cent" / "pct" ("1.0% retinol", "10 ％",
//     "under 2％") -- always;
//   * a number followed by ml / mg / g / oz / fl oz / spf, glued to an "x" that no digit
//     follows ("2x", "1.5x" -- not "x2", "20 x 2" or "30x 2", which count packs), or preceded by SPF
//     ("50ml", "1.7 oz", "spf 30") -- unless the number carries a currency of its own ("$30 spf 50",
//     "usd 30 spf 50" keep the 30);
//   * ONE hop further, the bare partner of such a number across a TIGHT range join -- no space on
//     either side of the separator ("5-10%", "10〜15％", "30-50ml", "spf 30-50") -- or across
//     "between N and M" from either end ("between 5 and 10％", "between 5% and 10").
// A spaced " - " / " ~ " / " to " reads as a clause separator ("under 30 - 50ml"), so nothing spreads
// across it. Nothing spreads onto a number that is currency- or bound-marked -- by a currency, a bound
// word before it ("under", "around", "预算"...) or a bound after it ("or less", "max", "以内"...) -- nor
// onto an end of a range the parser itself reads as a budget ("$20-40-10%", "price 20 - 40-50ml").
// Masking only rewrites those numbers to STRENGTH_MASK, so a query with none of them parses exactly
// as before. Without it the flag-off parser fell back to the strength ("1.0% retinol serum" -> a
// 1.00 cap that emptied the ingredient lane), and with the flag on a bound word before a full-width
// "％" ("max 10％") or a range of strengths still became a cap.
//
// STRENGTH_MASK is a private-use character: a user never types it, so no query without a masked
// number can contain it. The parser's "is a digit next to this?" checks treat it as the digit it
// replaced (countsThings, the soft-bound and SPF lookbehinds, and the first-match probe in the parser),
// so "spf 30 ~ 50" and "around 30-50ml" read as they did before masking.
const STRENGTH_MASK = '\uE000';
const STRENGTH_MASK_RE = /\uE000/g;
const STRENGTH_NUMBER_RE = /\d+(?:\.\d+)?/g;
// per[\s-]?cent covers "percent", "per cent" and "per-cent".
const PERCENT_UNIT_SRC = '[%％]|(?:per[\\s-]?cent|pct)(?![a-z])';
const PERCENT_AFTER_RE = new RegExp(`^\\s*(?:${PERCENT_UNIT_SRC})`, 'i');
// Keep inch measurements out of both budget modes, including traditional 吋.
const SIZE_UNIT_SRC = '(?:ml|mg|g|oz|fl\\.?\\s*oz)(?![a-z])|英?[寸吋]';
const MULTIPLIER_X_SRC = 'x(?![a-z]|\\s*\\d)';
// "50 spf" -- but not the 30 in "under 30 spf 50", where the SPF belongs to the 50. The mask leaves
// that 30 as it found it: flag on, the parser's own unit guard (NOT_A_PRICE_UNIT_AFTER_RE) refuses a
// number followed by "spf", as on main, and flag off main's legacy reading of it is kept.
const SPF_UNIT_AFTER_RE = /^\s*spf(?![a-z])(?!\s*-?\s*\d)/i;
// "spf-50": the parser's SPF_BEFORE_RE does not take a hyphen; the mask does, but only glued on both
// sides ("spf - 30" is a clause separator) and only for a number with no currency, bound or budget
// range of its own ("50 spf-30 or less", "50 spf-20 to 40 dollars" keep their budgets, as on main).
const SPF_HYPHEN_BEFORE_RE = /\bspf-$/i;
const SIZE_UNIT_AFTER_RE = new RegExp(`^\\s*(?:${SIZE_UNIT_SRC})|^${MULTIPLIER_X_SRC}`, 'i');
// A currency symbol glued to the end of a number belongs to that number ("40€ 50ml": the € is
// the 40's), so it marks the next number only when no digit precedes it ("S$30", "under $30").
const CURRENCY_BEFORE_NUMBER_RE = /(?:(?<![\d.])[$€£¥￥]|\b(?:sgd|usd|eur|gbp|cny|rmb|jpy))\s*$/i;
const CURRENCY_SYMBOL_SUFFIX_RE = /^[$€£¥￥]/;
// ...and every currency word the parser reads after an amount ("30 singapore dollars", "300日圆").
const CURRENCY_SUFFIX_WORD_AFTER_RE = new RegExp(`^\\s*(?:${CURRENCY_SUFFIX_WORDS_SRC})`, 'i');
// The first number's own unit may sit in the gap ("5%-10%", "30ml-50").
const STRENGTH_GAP_UNIT_SRC = `(?:\\s*(?:${PERCENT_UNIT_SRC}|${SIZE_UNIT_SRC}|spf(?![a-z])|${MULTIPLIER_X_SRC}))?`;
const RANGE_SEPARATOR_SRC = '(?:-|~|—|–|〜|～|到)';
// A tight join: the separator touches both numbers.
const TIGHT_RANGE_GAP_RE = new RegExp(`^${STRENGTH_GAP_UNIT_SRC}${RANGE_SEPARATOR_SRC}$`, 'i');
// Any range join, spaced or not: a link for the whole-or-nothing rule, never a spread.
const ANY_RANGE_GAP_RE = new RegExp(`^${STRENGTH_GAP_UNIT_SRC}\\s*(?:${RANGE_SEPARATOR_SRC}|to)\\s*$`, 'i');
const BETWEEN_AND_GAP_RE = new RegExp(`^${STRENGTH_GAP_UNIT_SRC}\\s*(?:and|&)\\s*$`, 'i');
const STRENGTH_BETWEEN_BEFORE_RE = /\bbetween\s*$/i;
// A number is bound-marked when the parser could read it as a budget through a marker word: built
// from the parser's own vocabulary above (plus "between", "no more than", "price(s)", bare > and <),
// so the mask never knows fewer markers than the parser does. As in the parser's soft bound, a
// symbol right after a number is a range separator ("spf 30 ~ 50"), not a bound.
const MASK_BOUND_BEFORE_SRC = [
  `(?:${BOUNDED_PREFIX_WORDS_SRC})\\s*`,
  BUDGET_WORD_PREFIX_SRC,
  SOFT_BOUND_PREFIX_SRC,
  RANGE_PRICE_WORD_SRC,
  '\\b(?:no more than|prices?|priced)\\s*',
  '(?<![\\d.]\\s?)[<>≤≥~≈＜＞]=?\\s*',
].join('|');
const BOUND_WORD_BEFORE_RE = new RegExp(`(?:${MASK_BOUND_BEFORE_SRC})$`, 'i');
const BOUND_WORD_AFTER_RE = new RegExp(
  `^\\s*(?:${POSTFIX_BOUND_SRC}|(?:${CJK_CURRENCY_SUFFIX_SRC})?\\s*(?:${CJK_BOUND_SUFFIX_SRC})|${RANGE_BOUND_SUFFIX_SRC}|or (?:below|more|above)\\b|and (?:up|above|over)\\b|maximum(?![a-z]))`,
  'i',
);

// Returns the masked text, whether anything was masked, the value of every masked number in order, and
// the parser's first marked range on the unmasked text with which of its ends were masked
// (markedRangeAfterMask reads it).
function maskStrengthNumbers(text) {
  if (!/\d/.test(text)) return { text, masked: false, firstRange: null, values: [] };
  const tokens = [];
  for (const match of text.matchAll(STRENGTH_NUMBER_RE)) {
    const start = match.index;
    const end = start + match[0].length;
    // Both windows are bounded, so the pass stays linear in the (500-char-capped) query.
    const before = text.slice(Math.max(0, start - 48), start);
    const after = text.slice(end, end + 48);
    const currencyWordAfter = CURRENCY_WORD_AFTER_RE.test(after) || CURRENCY_SUFFIX_WORD_AFTER_RE.test(after);
    const currency =
      CURRENCY_BEFORE_NUMBER_RE.test(before) || currencyWordAfter || CURRENCY_SYMBOL_SUFFIX_RE.test(after);
    const boundOwn = BOUND_WORD_BEFORE_RE.test(before) || BOUND_WORD_AFTER_RE.test(after);
    const between = STRENGTH_BETWEEN_BEFORE_RE.test(before);
    let kind = null;
    let spfHyphen = false;
    if (PERCENT_AFTER_RE.test(after)) kind = 'percent';
    else if (!currency && (SPF_UNIT_AFTER_RE.test(after) || SPF_BEFORE_RE.test(before))) kind = 'spf';
    else if (!currency && !boundOwn && SPF_HYPHEN_BEFORE_RE.test(before)) {
      kind = 'spf';
      spfHyphen = true;
    } else if (!currency && SIZE_UNIT_AFTER_RE.test(after)) kind = 'size';
    tokens.push({ start, end, currency, currencyWordAfter, bound: boundOwn, between, kind, spfHyphen, spread: false });
  }
  const links = [];
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    const a = tokens[i];
    const b = tokens[i + 1];
    const gap = text.slice(a.end, b.start);
    // "40 spf-30" is no range: the hyphen belongs to the SPF ("$20-40 spf-30 serum" keeps its $20-40)
    const type = SPF_HYPHEN_BEFORE_RE.test(gap)
      ? null
      : TIGHT_RANGE_GAP_RE.test(gap)
        ? 'tight'
        : ANY_RANGE_GAP_RE.test(gap)
          ? 'spaced'
          : a.between && BETWEEN_AND_GAP_RE.test(gap)
            ? 'between'
            : null;
    if (type) links.push({ a, b, type });
  }
  // Every check below reads a number's OWN markers. Nothing is shared between a range's ends: a
  // budget range the parser reads is protected whole, and a marker never travels into a strength
  // range ("$15 to 5-10% serum" is the $15's budget and the 5-10% strength).
  // Never swallow an end of a range the parser itself reads as a budget ("$20 - 40-10%",
  // "price 20 – 40–50ml", "预算 200 - 300-50ml"). A budget range reads low to high: in
  // "$30 - 5-10% niacinamide" the 5 opens the strength range, so of the "range" $30 - 5 the parser
  // sees only the $30 is protected, and the answer is the $30 (markedRangeAfterMask).
  let firstRange = null;
  for (const range of markedBudgetRanges(text)) {
    // Both range regexes end on their second number, so it ends the match: numberSpan's indexOf would
    // find the FIRST end again when the two are equal ("price 30 - 30-50ml").
    const secondStart = (range.index || 0) + range[0].length - range[2].length;
    const ends = [numberSpan(range, 1).start, secondStart].map((at) => tokens.find((x) => x.start === at));
    if (!firstRange) firstRange = { a: Number(range[1]), b: Number(range[2]), ends };
    // A range read high to low keeps its high end only: its low end may open a strength range
    // ("$30 - 5-10%": the 5 is the strength's), its high end never does ("5 spf~40~20元").
    if (Number(range[1]) > Number(range[2])) {
      if (ends[0]) ends[0].protected = true;
      continue;
    }
    if (ends.some((t) => !t)) continue;
    for (const t of ends) t.protected = true;
  }
  // The parser itself never reads "spf-N" as an SPF, so an "spf-" number that ends one of its budget
  // ranges stays the budget's ("50 spf-20 to 40 dollars").
  for (const t of tokens) if (t.spfHyphen && t.protected) t.kind = null;
  // ...and a plain range whose second end names its currency in a word ("20 - 30 singapore dollars",
  // which the flag-off parser reads as a range and the marker-mode range finder does not know), read
  // low to high -- unless an end belongs to an SPF range ("spf 30 ~ 50 - 300元": the 50 is the SPF's).
  // A range marked by a currency SYMBOL is the range finder's business above.
  const inSpfRange = new Set();
  for (const { a, b } of links) {
    if (a.kind === 'spf') inSpfRange.add(b);
    if (b.kind === 'spf') inSpfRange.add(a);
  }
  for (const { a, b } of links) {
    if (a.kind || b.kind || inSpfRange.has(a) || inSpfRange.has(b)) continue;
    if (!b.currencyWordAfter) continue;
    if (Number(text.slice(a.start, a.end)) > Number(text.slice(b.start, b.end))) continue;
    a.protected = true;
    b.protected = true;
  }
  // One hop, from a number masked on its own to its bare partner.
  for (const { a, b, type } of links) {
    if (type === 'spaced' || Boolean(a.kind) === Boolean(b.kind)) continue;
    if (type === 'between') {
      // "between 5 and 10％" / "between 5% and 10": the "between" is the range's own marker, not a
      // budget's, and the "between ... and" gap leaves no room for a marker of the first number's
      // own, so when the second end is a strength the first end always takes the mask -- even when
      // it is protected as an end of a range the parser reads ("between 5 and 10 per cent", or the
      // high end of "between 5 and 2 per-cent": both are strength ranges, and have no budget). The
      // second end keeps a currency, bound or protection of its own ("between 5% and 10 dollars").
      if (b.kind) a.spread = true;
      else if (!b.currency && !b.bound && !b.protected) b.spread = true;
      continue;
    }
    const other = a.kind ? b : a;
    if (!other.currency && !other.bound && !other.protected) other.spread = true;
  }
  // A size or SPF range is masked whole or not at all: if one of its ends stays bare and carries no
  // marker of its own, the masked end goes back too, so the bare end cannot pair with the next number
  // ("spf 30 ~ 50 - $15" keeps its $15, "spf 30-50 - 30 dollars" its 30). Next to a number that is
  // itself a budget ("under 30 - 50ml", "50ml - 300以下") the size stays masked. A percentage is
  // never a price, so it always stays masked.
  for (const { a, b } of links) {
    for (const [x, y] of [[a, b], [b, a]]) {
      const bare = !y.kind && !y.spread && !y.currency && !y.bound && !y.protected;
      if ((x.kind === 'spf' || x.kind === 'size') && bare) x.kind = null;
    }
  }
  if (!tokens.some((t) => t.kind || t.spread)) return { text, masked: false, firstRange: null, values: [] };
  const masks = (t) => Boolean(t && (t.kind || t.spread));
  if (firstRange) firstRange = { a: firstRange.a, b: firstRange.b, masked: firstRange.ends.map(masks) };
  let out = '';
  let cursor = 0;
  const values = [];
  for (const t of tokens) {
    if (!masks(t)) continue;
    out += text.slice(cursor, t.start) + STRENGTH_MASK;
    values.push(Number(text.slice(t.start, t.end)));
    cursor = t.end;
  }
  return { text: out + text.slice(cursor), masked: true, firstRange, values };
}

// The range the parser answers with the flag on, as { min, max }, null for "no budget at all", or
// undefined for "no range: read on". Main answers with its FIRST marked range on the unmasked text, and
// so does this (review r7): masking never makes a later range the answer where main had none
// ("between 2 & 30 ml - between 100 and 200" has no budget, as on main).
//   * both ends unmasked: that range, as on main;
//   * read high to low with only its low end masked ("budget 30 - 5-10%", "price 30 - 5-10%",
//     "预算是250~50ml": main {5, 30}, {5, 30}, {50, 250}): the low end was the strength's, and the
//     budget is the high end alone;
//   * otherwise main answered with a strength range ("price 5-10％ then $20 - 40-10%": main {5, 10}),
//     so any answer is no new budget: read the masked text on, as before.
function markedRangeAfterMask(normalized, masked) {
  if (!masked.masked) return rangeBudget(findMarkedBudgetRange(normalized));
  const first = masked.firstRange;
  if (!first) return undefined;
  const { a, b } = first;
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return null;
  if (!first.masked[0] && !first.masked[1]) return { min: Math.min(a, b), max: Math.max(a, b) };
  if (a > b && !first.masked[0]) return { min: null, max: a };
  return rangeBudget(findMarkedBudgetRange(normalized));
}

function rangeBudget(range) {
  if (!range) return undefined;
  const a = Number(range[1]);
  const b = Number(range[2]);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return null;
  return { min: Math.min(a, b), max: Math.max(a, b) };
}

function numberSpan(match, group = 1) {
  const start = (match.index || 0) + match[0].indexOf(match[group]);
  return { start, end: start + match[group].length };
}

function isMarkedBudgetAmount(normalized, match) {
  if (!match) return false;
  if (BUDGET_CURRENCY_MARKER_RE.test(match[0])) return true;
  const { start, end } = numberSpan(match);
  if (SPF_BEFORE_RE.test(normalized.slice(0, start))) return false;
  return !NOT_A_PRICE_UNIT_AFTER_RE.test(normalized.slice(end));
}

// The first range that is a budget: "between 20 and 40", a currency on either end
// ("$20-$40", "20-30 usd", "100-200元"), or a price word right before it ("price 20-40").
// An unmarked range ("spf 30-50", "Olaplex No 4-5", "5-10 minute mask") is skipped, so a
// real budget later in the query still wins.
function findMarkedBudgetRange(normalized) {
  const first = markedBudgetRanges(normalized).next();
  return first.done ? null : first.value;
}

// Every range the parser would read as a budget, in the parser's own order (findMarkedBudgetRange
// takes the first). The strength mask uses the whole list so it never swallows an end of one.
function* markedBudgetRanges(normalized) {
  const between = normalized.match(
    /\bbetween\s*(?:s\$|[$€£¥￥])?\s*(\d+(?:\.\d+)?)(?![\d.])(?!\s*%)\s*(?:and|&|-|~|to)\s*(?:s\$|[$€£¥￥])?\s*(\d+(?:\.\d+)?)(?![\d.])(?!\s*%)/i,
  );
  if (between && !NOT_A_PRICE_UNIT_AFTER_RE.test(normalized.slice(numberSpan(between, 2).end))) yield between;
  const re =
    /(?:s\$|[$€£¥￥])?\s*(\d+(?:\.\d+)?)(?![\d.])(?!\s*%)\s*(?:-|~|—|–|to|到|〜|～)\s*(?:s\$|[$€£¥￥])?\s*(\d+(?:\.\d+)?)(?![\d.])(?!\s*%)/gi;
  for (const match of normalized.matchAll(re)) {
    const { start } = numberSpan(match, 1);
    const { end } = numberSpan(match, 2);
    // Both tests are anchored at the end of the prefix: a bounded window keeps the loop linear.
    const before = normalized.slice(Math.max(0, start - 48), start);
    const after = normalized.slice(end);
    if (SPF_BEFORE_RE.test(before)) continue;
    const marked =
      /s\$|[$€£¥￥]/.test(match[0]) ||
      CURRENCY_WORD_AFTER_RE.test(after) ||
      RANGE_PRICE_WORD_BEFORE_RE.test(before) ||
      RANGE_BOUND_SUFFIX_RE.test(after);
    if (!marked || NOT_A_PRICE_UNIT_AFTER_RE.test(after) || COUNT_WORD_AFTER_RE.test(after)) continue;
    // "about 2-3 serums under $30": a counting range must not override the real budget
    if (!CURRENCY_WORD_AFTER_RE.test(after) && PLURAL_WORD_AFTER_RE.test(after)) continue;
    yield match;
  }
}

// The range, "N+" and currency-suffix regexes below backtrack quadratically on a long run of
// digits (20k digits took 1.4 s on the event loop). The invoke route now rejects queries over
// 500 characters (queryLengthCap.js), but this parser is also reached from doors that route cap
// does not cover -- the Aurora chat shop skill parses the chat message before its hop -- so it
// reads only the first 500 characters itself. Real queries are far shorter (30 days of prod
// logs to 2026-09-25: max 65 characters).
const BUDGET_PARSE_MAX_CHARS = 500;

function parseBudgetToPriceConstraint(latestUserQuery, { requireMarker = false } = {}) {
  const markedOnly = requireMarker || budgetRequiresMarker();
  const q = String(latestUserQuery || '').slice(0, BUDGET_PARSE_MAX_CHARS);
  if (!q) return null;

  // Normalize full-width digits and currency symbols if present.
  const digitsNormalized = q.replace(/[０-９]/g, (d) => String('０１２３４５６７８９'.indexOf(d)));
  // Flag on: collapse whitespace first. Every regex below chains optional \s* runs, and on a
  // long whitespace run that backtracking is super-linear (review of #2275: "about" + 5,000
  // spaces took 29 s on the event loop). Collapsing it changes no match.
  const unmasked = markedOnly ? digitsNormalized.replace(/\s+/g, ' ') : digitsNormalized;
  const masked = maskStrengthNumbers(unmasked);
  const normalized = masked.text;
  const hasSgd = /(?:s\$|sgd|singapore dollars?|新加坡元)/i.test(normalized);
  const hasUsd = /(?:\$|usd|dollars?|美金|美元)/i.test(normalized);
  const hasEur = /(?:€|eur|euros?|欧元)/i.test(normalized);
  const hasGbp = /(?:£|gbp|pounds?|英镑)/i.test(normalized);
  const hasCny = /(?:￥|¥|cny|rmb|yuan|人民币|元)/i.test(normalized);
  const hasJpy = /(?:jpy|yen|円|日元|日圆)/i.test(normalized);
  const currency = hasSgd
    ? 'SGD'
    : hasUsd
      ? 'USD'
      : hasEur
        ? 'EUR'
        : hasGbp
          ? 'GBP'
          : hasCny
            ? 'CNY'
            : hasJpy
              ? 'JPY'
              : null;

  const maxOnly =
    /以内|以下|不超过|至多|最多|at most|up to|under|<=|＜=|≤|less than|below/i.test(normalized);
  const minOnly =
    /以上|至少|不低于|起\b|起步|>=|＞=|≥|\b(over|above|more than|at least|from|starting from|start(?:ing)?\s+at)\b/i.test(
      normalized,
    ) ||
    /(\d+(?:\.\d+)?)\s*\+/.test(normalized) ||
    /(?:plus\s+de|au\s+moins|à\s+partir\s+de|a\s+partir\s+de)\b/i.test(normalized) ||
    /(?:m[aá]s\s+de|al\s+menos|a\s+partir\s+de|desde)\b/i.test(normalized) ||
    /(?:以上)\b/.test(normalized) ||
    /ドル以上|円以上|以上/.test(normalized);

  // Each budget regex below takes its FIRST match, as on main: it runs on a probe of the masked text
  // with every masked number back as a digit, and a first match that lands on a masked number yields
  // nothing -- it does not move on to a later phrase ("retinol serum up to 1% for women over 40" has no
  // budget, as on main; it is not "max 40"). Positions in the probe and the masked text are the same.
  // A match on a masked number carries the value it stood for: where main would have taken that
  // number and it is 0, main has no budget, and neither does this ("0% alcohol toner max 20").
  const probe = normalized.replace(STRENGTH_MASK_RE, '0');
  const valueAt = (start, digits) =>
    normalized[start] === STRENGTH_MASK
      ? masked.values[normalized.slice(0, start).split(STRENGTH_MASK).length - 1]
      : Number(digits);
  const firstMatch = (re) => {
    const found = probe.match(re);
    if (!found) return { found: false, match: null };
    const onMask = normalized.slice(found.index, found.index + found[0].length).includes(STRENGTH_MASK);
    return { found: true, match: onMask ? null : found, raw: found, onMask, value: valueAt(numberSpan(found).start, found[1]) };
  };
  const picksZeroStrength = (pick) => Boolean(pick && pick.found && pick.onMask && !(pick.value > 0));

  // Range forms: "30-50", "30~50", "30 to 50", "30到50". Percentage
  // ranges are formulation strengths, not prices (for example niacinamide
  // 5%-10%), so never let them preempt a later explicit budget.
  if (markedOnly) {
    const range = markedRangeAfterMask(normalized, masked);
    if (range === null) return null;
    if (range) return { currency, ...range };
  } else {
    const legacyRange = /(\d+(?:\.\d+)?)(?!\s*%)\s*(?:-|~|—|–|to|到|〜|～)\s*(\d+(?:\.\d+)?)(?!\s*%)/i;
    // main's first range with a 0 end is main's "no budget", strength or not ("0-10% under 20")
    const legacyFirst = unmasked.match(legacyRange);
    if (legacyFirst && !(Number(legacyFirst[1]) > 0 && Number(legacyFirst[2]) > 0)) return null;
    const rangeMatch = normalized.match(legacyRange);
    if (rangeMatch) {
      const a = Number(rangeMatch[1]);
      const b = Number(rangeMatch[2]);
      if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return null;
      return { currency, min: Math.min(a, b), max: Math.max(a, b) };
    }
  }

  // Prefer a number attached to a currency marker or to an explicit bound.
  // Product names routinely contain concentrations and sizes before the
  // budget clause ("Niacinamide 10% + Zinc 1% under $8"). Falling back to the
  // first number silently turns the formulation strength into a price cap.
  // (each through the first-match probe above)
  const currencySign = firstMatch(/(?:s\$\s*|[$€£¥￥]\s*|(?:sgd|usd|eur|gbp|cny|rmb|jpy)\s*)(\d+(?:\.\d+)?)/i);
  const currencyFirst = currencySign.found ? currencySign : firstMatch(CURRENCY_SUFFIX_AMOUNT_RE);
  const currencyAmountMatch = currencyFirst.match;
  const boundedFirst = maxOnly || minOnly ? firstMatch(BOUNDED_AMOUNT_RE) : { found: false, match: null };
  const boundedAmountMatch = boundedFirst.match;
  let m;
  if (markedOnly) {
    // SEARCH_BUDGET_REQUIRE_MARKER: a bare number is NEVER a budget. Measured on prod
    // 2026-09-25: the first-number fallback below turned "K18" into a $18 cap (the agent
    // door served 2 of 29 K18 rows), "retinol 0.5" into $0.50, "niacinamide 10% serum"
    // into $10, "3CE" / "Olaplex No 3" into $3 -- and since 113df702a that cap is enforced
    // in the canonical SQL, so it deletes rows. A budget now needs a currency marker, a
    // bound word before the number ("under 40", "max 40", "budget 30", "< 30"), or a bound
    // after it ("100以内", "30 bucks", "30 or less"). An unmarked number followed by a
    // size/strength/age/duration unit, or preceded by SPF, is never a price.
    // Each check reads the masked text, or the probe (with the masked number's own value) when it
    // replays main's choice below.
    const usable = (match, text = normalized) => (match && isMarkedBudgetAmount(text, match) ? match : null);
    // A number that counts things is not a price, whatever marker precedes it:
    // "budget 2-in-1", "预算3步", "max 10 items", "about 20 reviews", "预算10个" -- nor is
    // one that opens a range the range pass refused ("about 5-10 minutes", "预算3-4步").
    const countsThings = (match, text = normalized) => {
      const tail = text.slice((match.index || 0) + match[0].length);
      // A masked strength counts as the digit it replaced, so a soft bound or budget word before a
      // strength range reads exactly as before masking: "about 5-10 ml", "around 5 - 10%",
      // "budget 30 - 50ml" have no budget, as on main.
      return COUNT_WORD_AFTER_RE.test(tail) || /^\s*[-~–—到]\s*[\d\uE000]/.test(tail);
    };
    const hardUsable = (match, text = normalized) => (usable(match, text) && !countsThings(match, text) ? match : null);
    // about / around / max / < / ~ / "or less" with no currency: also no plural noun after
    // the number ("about 5 products", "~50 reviews", "around 30s") and at least 5 ("<3",
    // "max 3 layers", "tell me about 2 serums").
    const softUsable = (match, text = normalized, value = Number(match && match[1])) => {
      if (!usable(match, text)) return null;
      if (BUDGET_CURRENCY_MARKER_RE.test(match[0])) return match;
      if (value < 5 || countsThings(match, text)) return null;
      const tail = text.slice((match.index || 0) + match[0].length);
      return PLURAL_WORD_AFTER_RE.test(tail) ? null : match;
    };
    const budgetWordFirst = firstMatch(BUDGET_WORD_AMOUNT_RE);
    // about / around / max / < / ~ with no currency also count things -- see softUsable.
    const softBoundFirst = firstMatch(SOFT_BOUND_AMOUNT_RE);
    const cjkPostfixFirst = firstMatch(CJK_POSTFIX_BOUND_RE);
    const cjkCurrencyFirst = firstMatch(/(\d+(?:\.\d+)?)\s*(?:元|块钱|块|刀(?!片|头))(?!\s*以)/);
    const postfixFirst = firstMatch(POSTFIX_BOUND_RE);
    // Replay main's choice on the probe: if main would take a masked number that is 0, main has no
    // budget ("under 0％ alcohol max 20"), so neither does this.
    const mainChoice = [
      [currencyFirst, usable],
      [boundedFirst, usable],
      [budgetWordFirst, hardUsable],
      [softBoundFirst, softUsable],
      [cjkPostfixFirst, usable],
      [cjkCurrencyFirst, usable],
      [postfixFirst, softUsable],
    ].find(([first, check]) => first.found && check(first.raw, probe, first.value));
    if (mainChoice && picksZeroStrength(mainChoice[0])) return null;
    const budgetWordMatch = budgetWordFirst.match;
    const softBoundMatch = softBoundFirst.match;
    const cjkPostfixBound = cjkPostfixFirst.match;
    const cjkCurrencySuffix = cjkCurrencyFirst.match;
    const postfixBound = postfixFirst.match;
    m =
      usable(currencyAmountMatch) ||
      usable(boundedAmountMatch) ||
      hardUsable(budgetWordMatch) ||
      softUsable(softBoundMatch) ||
      usable(cjkPostfixBound) ||
      usable(cjkCurrencySuffix) ||
      softUsable(postfixBound);
  } else {
    // main takes the first of these that matches at all; a masked 0 there is main's "no budget"
    const legacyPick = [currencyFirst, boundedFirst].find((first) => first.found) || firstMatch(/(\d+(?:\.\d+)?)/);
    if (picksZeroStrength(legacyPick)) return null;
    m = currencyAmountMatch || boundedAmountMatch || normalized.match(/(\d+(?:\.\d+)?)/);
  }
  if (!m) return null;

  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;

  // Flag on: "about"/"around"/左右 widen only the number they are attached to -- in
  // "about 3-4 times a week under $40" the $40 is a plain cap.
  const within = markedOnly
    ? (() => {
        const { start, end } = numberSpan(m);
        return (
          /\b(?:around|about|approx(?:imately)?|roughly)\s*(?:s\$|[$€£¥￥])?\s*$/i.test(normalized.slice(Math.max(0, start - 24), start)) ||
          /^\s*(?:元|块钱|块|美元|美金|日元|円|刀)?\s*左右/.test(normalized.slice(end))
        );
      })()
    : /左右|around|about|approx/i.test(normalized);

  if (within) {
    return {
      currency,
      min: Math.round(val * 0.75 * 100) / 100,
      max: Math.round(val * 1.25 * 100) / 100,
    };
  }

  if (minOnly && !maxOnly) return { currency, min: val, max: null };
  if (maxOnly && !minOnly) return { currency, min: null, max: val };

  // Default: treat as max budget ("$30") to avoid overspending.
  return { currency, min: null, max: val };
}

function wantsUseHistory(latestUserQuery) {
  const q = String(latestUserQuery || '').toLowerCase();
  return (
    q.includes('same as before') ||
    q.includes('like before') ||
    q.includes('as before') ||
    q.includes('同之前') ||
    q.includes('跟之前一样') ||
    q.includes('和之前一样')
  );
}

function looksLikeFollowUpRefinement(latestUserQuery) {
  const q = String(latestUserQuery || '').trim();
  if (!q) return false;
  const lower = q.toLowerCase();

  // Explicit tier / option refinements (common in our UX and tests).
  if (/^[ABC]\s*[:：]/.test(q) || /^A\s+/.test(q)) return true;
  if (/\b(color|size|more|similar|like that|instead|refine|filter)\b/i.test(q)) return true;
  if (/颜色|色系|换个|再来|更多|类似|同款|精简|筛选|优先|只要/.test(q)) return true;
  if (/色|サイズ|もっと|もう少し|同じ|絞り込み/.test(q)) return true;
  if (/\b(talla|color|más|menos|similar)\b/i.test(lower)) return true;
  if (/\b(couleur|taille|plus|moins|similaire)\b/i.test(lower)) return true;

  return false;
}

function buildNoResultClarifiers(language, options = {}) {
  const primaryDomain = String(options?.primary_domain || '');
  if (primaryDomain === 'beauty') {
    if (language === 'zh') {
      return [
        '你更偏向哪类：底妆 / 眼妆 / 唇妆 / 护肤？',
        '你的预算区间大概是多少？',
        '你是干皮/油皮/混合皮，偏好清透还是遮瑕持妆？',
      ];
    }
    if (language === 'ja') {
      return [
        'ベース / アイ / リップ / スキンケアのどれを優先しますか？',
        '予算帯はどれくらいですか？',
        '肌質（乾燥/脂性/混合）と仕上がり（ナチュラル/カバー）を教えてください。',
      ];
    }
    return [
      'Which category should we prioritize: base, eye, lip, or skincare?',
      'What budget range should I target?',
      'What is your skin type and finish preference (natural vs full coverage)?',
    ];
  }

  if (language === 'zh') {
    return [
      '是给自己/送礼，还是给 Labubu/娃娃/公仔配件？',
      '你要的主要场景是什么（通勤/约会/登山/室内）？',
      '你更偏好“羽绒服 / 冲锋衣 / 大衣”哪一类？',
      '需要防风/防水吗？大概最低温度是多少？',
    ];
  }
  return [
    'Is this for you, a gift, or for a doll/toy like Labubu?',
    'What’s the main scenario (commute, date, hiking, indoor)?',
    'Do you prefer a down jacket, a shell, or a coat?',
    'Do you need it windproof/waterproof, and what’s the lowest temperature?',
  ];
}

function classifyQueryClass({
  latest,
  scenarioName,
  categoryRequired,
  budget,
  hasBeautyBrandOrProductSignalLocal,
  hasBeautyGenericProductSignalLocal,
  hasBeautyStrongLookupSignalLocal,
  hasBeautyAttributeModifierLocal,
  hasOuterwearSignal,
  hasPetSignal,
  hasLingerieSignal,
  hasWomenClothingSignal,
  isBrowse,
  isGreeting,
  isChitchat,
}) {
  const text = String(latest || '');
  const lower = text.toLowerCase();
  const hasModelLikeLookupToken =
    /\b[a-z]{1,6}\d{2,}\b/i.test(text) && !/\bspf\d{1,3}\b/i.test(lower);
  const hasLookupToken =
    hasModelLikeLookupToken ||
    /\b(sku|model|型号|型號)\b/i.test(text) ||
    hasBeautyStrongLookupSignalLocal;
  const hasGiftSignal =
    includesAny(text, GIFT_SIGNALS_ZH) || includesAny(text, GIFT_SIGNALS_EN);
  const hasMissionSignal =
    includesAny(text, MISSION_SIGNALS_ZH) || includesAny(text, MISSION_SIGNALS_EN);
  const hasScenarioSignal =
    includesAny(text, SCENARIO_SIGNALS_ZH) || includesAny(text, SCENARIO_SIGNALS_EN);
  const hasNonShoppingSignal =
    includesAny(text, NON_SHOPPING_SIGNALS_ZH) || includesAny(text, NON_SHOPPING_SIGNALS_EN);
  const hasAttributeSignal =
    Boolean(budget) ||
    (hasBeautyGenericProductSignalLocal && hasBeautyAttributeModifierLocal) ||
    /预算|預算|以内|以內|以上|至少|不超过|不超過|无香|無香|防水|防风|防風|size|color|material|budget|under|above|at least|waterproof|windproof|fragrance[-\s]?free/i.test(
      lower,
    );
  const hasDirectCategorySignal =
    (hasBeautyGenericProductSignalLocal &&
      !hasBeautyAttributeModifierLocal &&
      !hasBeautyStrongLookupSignalLocal) ||
    /香水|香氛|古龙|古龍|个护|個護|perfume|fragrance|fragarance|fragance|fragrence|fragrancee|cologne|body\s*mist|personal\s*care/i.test(
      lower,
    );
  const hasExploratorySignal =
    isBrowse ||
    /随便|隨便|whatever|anything|surprise me|random/i.test(lower);

  if (hasNonShoppingSignal && !hasLookupToken && !hasAttributeSignal) return 'non_shopping';
  if (hasGiftSignal) return 'gift';
  if (hasLookupToken && !hasMissionSignal && !hasScenarioSignal) return 'lookup';
  if (hasAttributeSignal && !hasMissionSignal && !hasScenarioSignal) return 'attribute';
  if (hasDirectCategorySignal && !hasMissionSignal && !hasScenarioSignal) return 'category';
  if (hasMissionSignal) return 'mission';
  if (hasScenarioSignal) return 'scenario';
  if (hasExploratorySignal || scenarioName === 'browse' || scenarioName === 'discovery') {
    return isGreeting || isChitchat ? 'non_shopping' : 'exploratory';
  }
  if (
    categoryRequired.length > 0 ||
    hasOuterwearSignal ||
    hasPetSignal ||
    hasLingerieSignal ||
    hasWomenClothingSignal
  ) {
    return 'category';
  }
  return 'exploratory';
}

function extractIntentRuleBased(latest_user_query, recent_queries = [], recent_messages = []) {
  const latest = String(latest_user_query || '').trim();
  const language = detectLanguage(latest);
  const useHistory = wantsUseHistory(latest);
  const isShortFollowup = latest.length > 0 && latest.length <= 80;
  // When `recent_messages` includes the latest user message, exclude it from history scanning
  // so "mission" represents prior turns (helps continuity on short follow-ups).
  const messagesForHistory = (() => {
    if (!Array.isArray(recent_messages) || recent_messages.length === 0) return [];
    // Find the last user message content
    for (let i = recent_messages.length - 1; i >= 0; i -= 1) {
      const m = recent_messages[i];
      if (!m || m.role !== 'user' || !m.content) continue;
      const content = String(m.content).trim();
      if (content && content === latest) return recent_messages.slice(0, i);
      break;
    }
    return recent_messages;
  })();
  // `user.recent_queries` may be cross-session (not conversation-bound). To reduce "new chat"
  // bleed-through while still supporting follow-ups for clients that don't send full messages,
  // only use it when the user is clearly refining a prior request (or explicitly asks to continue).
  const allowRecentQueriesForMission =
    useHistory || (isShortFollowup && looksLikeFollowUpRefinement(latest));
  const historyMission = inferRecentMissionFromHistory(
    allowRecentQueriesForMission ? recent_queries : [],
    messagesForHistory,
  );

  const isGreeting =
    includesAny(latest, GREETING_SIGNALS_ZH) || includesAny(latest, GREETING_SIGNALS_EN);
  const isChitchat =
    includesAny(latest, CHITCHAT_SIGNALS_ZH) || includesAny(latest, CHITCHAT_SIGNALS_EN);
  const isBrowse =
    latest.length === 0 ||
    includesAny(latest, BROWSE_SIGNALS_ZH) ||
    includesAny(latest, BROWSE_SIGNALS_EN) ||
    // common generic intents from UI
    includesAny(latest, ['推荐一些好物', '热门商品', 'show me popular items', 'recommend some products']);

  const hasPetSignalPositive =
    includesAny(latest, PET_SIGNALS_ZH) ||
    includesAny(latest, PET_SIGNALS_EN) ||
    includesAny(latest, PET_SIGNALS_ES) ||
    includesAny(latest, PET_SIGNALS_FR) ||
    includesAny(latest, PET_SIGNALS_JA) ||
    includesAny(latest, PET_BREED_SIGNALS_ZH) ||
    includesAny(latest, PET_BREED_SIGNALS_EN);

  const petNegated = isNegatedPetContext(latest);
  const hasPetSignalLocal = hasPetSignalPositive && !petNegated;

  const hasLingerieSignal =
    includesAny(latest, LINGERIE_SIGNALS_ZH) ||
    includesAny(latest, LINGERIE_SIGNALS_EN) ||
    includesAny(latest, LINGERIE_SIGNALS_ES) ||
    includesAny(latest, LINGERIE_SIGNALS_FR) ||
    includesAny(latest, LINGERIE_SIGNALS_JA);

  const hasSexySignal = includesAny(latest, ['sexy', '性感', 'セクシー']);

  const hasBeautyToolSignalLocal =
    includesAny(latest, BEAUTY_TOOL_SIGNALS_ZH) ||
    includesAny(latest, BEAUTY_TOOL_SIGNALS_EN) ||
    includesAny(latest, BEAUTY_TOOL_SIGNALS_ES) ||
    includesAny(latest, BEAUTY_TOOL_SIGNALS_FR) ||
    includesAny(latest, BEAUTY_TOOL_SIGNALS_JA) ||
    // Heuristic: user explicitly asks for tools for common base steps.
    (/工具/.test(latest) && /(遮瑕|粉饼|散粉|定妆|气垫|粉底|上妆)/.test(latest)) ||
    (/\btools?\b/i.test(latest) && /\b(conceal|concealer|powder|cushion|foundation|setting)\b/i.test(latest));

  const hasEyeShadowBrushSignalLocal =
    includesAny(latest, EYE_SHADOW_BRUSH_SIGNALS_ZH) ||
    includesAny(latest, EYE_SHADOW_BRUSH_SIGNALS_EN) ||
    includesAny(latest, EYE_SHADOW_BRUSH_SIGNALS_ES) ||
    includesAny(latest, EYE_SHADOW_BRUSH_SIGNALS_FR) ||
    includesAny(latest, EYE_SHADOW_BRUSH_SIGNALS_JA) ||
    // Heuristic: "eyeshadow" + "brush" without exact phrase match.
    (/眼影/.test(latest) && /刷/.test(latest)) ||
    (/\beye\s*shadow\b/i.test(latest) && /\bbrush\b/i.test(latest)) ||
    (/アイシャドウ/.test(latest) && /ブラシ/.test(latest));

  const hasBeautyBrandOrProductSignalLocal = hasBeautyBrandOrProductSignal(latest);
  const hasBeautyGenericProductSignalLocal = hasBeautyGenericProductSignal(latest);
  const hasBeautyAttributeModifierLocal = hasBeautyAttributeModifier(latest);
  const hasBeautyStrongLookupSignalLocal = hasBeautyStrongLookupSignal(latest);
  const hasBeautyGeneralSignalLocal =
    includesAny(latest, BEAUTY_GENERAL_SIGNALS_ZH) ||
    includesAny(latest, BEAUTY_GENERAL_SIGNALS_EN) ||
    includesAny(latest, BEAUTY_GENERAL_SIGNALS_ES) ||
    includesAny(latest, BEAUTY_GENERAL_SIGNALS_FR) ||
    includesAny(latest, BEAUTY_GENERAL_SIGNALS_JA) ||
    ((/约会|約會/.test(latest) || /\bdate\b/i.test(latest)) &&
      (/化妆|化妝|美妆|美妝|妆|妝/.test(latest) || /\b(makeup|beauty)\b/i.test(latest)));
  const blockBeautyToolHistoryCarryover =
    hasBeautyBrandOrProductSignalLocal &&
    !hasBeautyToolSignalLocal &&
    !hasEyeShadowBrushSignalLocal &&
    !looksLikeFollowUpRefinement(latest);

  const hasWomenClothingSignal =
    includesAny(latest, WOMEN_CLOTHING_SIGNALS_ZH) ||
    includesAny(latest, WOMEN_CLOTHING_SIGNALS_EN) ||
    // Spanish/French basic gender words
    includesAny(latest, ['mujer', 'mujeres', 'ropa', 'femme', 'femmes', 'vêtement', 'vetement']);
  const humanApparelCategories = extractHumanApparelCategories(latest);
  const hasHumanApparelCategorySignal = humanApparelCategories.length > 0;

  const hasSleepwearSignalLocalRaw =
    includesAny(latest, SLEEPWEAR_SIGNALS_ZH) ||
    includesAny(latest, SLEEPWEAR_SIGNALS_EN) ||
    includesAny(latest, SLEEPWEAR_SIGNALS_ES) ||
    includesAny(latest, SLEEPWEAR_SIGNALS_FR) ||
    includesAny(latest, SLEEPWEAR_SIGNALS_JA);

  const hasToySignalStrongLocal = includesAny(latest, TOY_KEYWORDS_STRONG) && !isToyBreedContext(latest);
  const hasToySignalWeakLocal = includesAny(latest, TOY_KEYWORDS_WEAK) && !isToyBreedContext(latest);
  const hasToySignalLocal = hasToySignalStrongLocal || hasToySignalWeakLocal;

  // "pajama/sleepwear" can also refer to toy/doll clothing. If the user is in a toy-accessory mission
  // and did not provide any explicit human-wear signals, keep the toy mission by default.
  const hasExplicitHumanWearSignal =
    hasWomenClothingSignal ||
    /自己|给我|我穿|尺码|身高|体重|男士|女士/.test(latest) ||
    /\b(for me|my|mine|women|men|lady|size|xs|s|m|l|xl|xxl)\b/i.test(latest);

  const hasSleepwearSignalLocal =
    hasSleepwearSignalLocalRaw &&
    !(historyMission === 'toy_accessory' && isShortFollowup && !hasExplicitHumanWearSignal);

  const hasOuterwearSignal =
    includesAny(latest, OUTERWEAR_KEYWORDS_ZH) || includesAny(latest, OUTERWEAR_KEYWORDS_EN);

  const hasColdScenario =
    includesAny(latest, COLD_SCENARIO_SIGNALS_ZH) || includesAny(latest, COLD_SCENARIO_SIGNALS_EN);

  const hasPetSignal =
    hasPetSignalLocal ||
    (historyMission === 'pet_apparel' &&
      isShortFollowup &&
      // Do not let prior pet history override a clearly different new mission.
      !hasToySignalLocal &&
      !hasBeautyToolSignalLocal &&
      !hasOuterwearSignal &&
      !hasWomenClothingSignal &&
      !hasLingerieSignal);

  const hasSleepwearSignal =
    hasSleepwearSignalLocal ||
    (historyMission === 'sleepwear' &&
      isShortFollowup &&
      !hasToySignalLocal &&
      !hasPetSignalLocal &&
      !hasBeautyToolSignalLocal &&
      !hasOuterwearSignal &&
      !hasLingerieSignal &&
      !hasEyeShadowBrushSignalLocal);

  const hasEyeShadowBrushSignal =
    hasEyeShadowBrushSignalLocal ||
    (historyMission === 'eye_shadow_brush' &&
      isShortFollowup &&
      // Do not let prior eye-brush history override a clearly different new mission.
      !blockBeautyToolHistoryCarryover &&
      !hasToySignalLocal &&
      !hasPetSignalLocal &&
      !hasOuterwearSignal &&
      !hasWomenClothingSignal &&
      !hasLingerieSignal);

  const hasBeautyToolSignal =
    (hasBeautyToolSignalLocal && !hasEyeShadowBrushSignalLocal) ||
    (historyMission === 'beauty_tools' &&
      isShortFollowup &&
      // Do not let prior makeup/beauty history override a clearly different new mission.
      !blockBeautyToolHistoryCarryover &&
      !hasToySignalLocal &&
      !hasPetSignal &&
      !hasOuterwearSignal &&
      !hasColdScenario &&
      !hasWomenClothingSignal &&
      !hasLingerieSignal);

  let primary_domain = 'other';
  let targetType = 'unknown';
  let categoryRequired = [];
  let scenarioName = 'general';
  let scenarioSignals = [];

  if (
    (isGreeting || isChitchat) &&
    !hasOuterwearSignal &&
    !hasColdScenario &&
    !hasLingerieSignal &&
    !hasToySignalLocal
  ) {
    // Discovery / chitchat mode: user has not expressed a shopping goal yet.
    primary_domain = 'other';
    targetType = 'unknown';
    categoryRequired = [];
    scenarioName = 'discovery';
    scenarioSignals = [];
  } else if (
    isBrowse &&
    !hasOuterwearSignal &&
    !hasColdScenario &&
    !hasLingerieSignal &&
    !hasToySignalLocal
  ) {
    // Generic browse: user wants to see what's available, without a clear category.
    primary_domain = 'other';
    targetType = 'unknown';
    categoryRequired = [];
    scenarioName = 'browse';
    scenarioSignals = [];
  } else if (hasPetSignal) {
    // Pet apparel intent should override cold/hiking keywords (e.g. "dog jacket for hiking").
    primary_domain = 'sports_outdoor';
    targetType = 'pet';
    const wantsHarness =
      /背带|胸背|牵引|牵引绳|遛狗绳|狗链|项圈|胸背带/.test(latest) ||
      /\b(harness|dog\s+harness|pet\s+harness|no-?pull|leash|dog\s+leash|pet\s+leash|collar|lead)\b/i.test(latest) ||
      /\b(harnais)\b/i.test(latest) ||
      /\b(arn[eé]s)\b/i.test(latest) ||
      /ハーネス|胴輪/.test(latest);
    const wantsLeashGear =
      /牵引绳|遛狗绳|狗链|项圈/.test(latest) ||
      /\b(leash|dog\s+leash|pet\s+leash|collar|lead)\b/i.test(latest);
    categoryRequired = wantsLeashGear
      ? ['pet_harness', 'pet_leash', 'pet_apparel']
      : [
          ...(wantsHarness ? ['pet_harness'] : []),
          'pet_apparel',
          'dog_jacket',
          'dog_sweater',
        ].slice(0, 4);
    scenarioName = wantsLeashGear
      ? 'pet_walk_gear'
      : includesAny(latest, ['hiking', 'trail', 'camping', '徒步', '登山', '爬山'])
        ? 'pet_hiking'
        : 'pet_apparel_general';
    scenarioSignals = [];
  } else if (hasOuterwearSignal || hasColdScenario) {
    primary_domain = 'human_apparel';
    targetType = 'human';
    categoryRequired = ['outerwear', 'coat', 'down_jacket'].slice(0, 3);
    scenarioName = hasColdScenario ? 'cold_weather_mountain' : 'human_apparel_general';
    scenarioSignals = hasColdScenario
      ? (language === 'zh' ? COLD_SCENARIO_SIGNALS_ZH : COLD_SCENARIO_SIGNALS_EN).filter((s) =>
          includesAny(latest, [s])
        )
      : [];
  } else if (hasSleepwearSignal) {
    primary_domain = 'human_apparel';
    targetType = 'human';
    categoryRequired = ['sleepwear', 'pajamas'].slice(0, 2);
    scenarioName = 'sleepwear';
    scenarioSignals = [];
  } else if (hasEyeShadowBrushSignal) {
    primary_domain = 'beauty';
    targetType = 'human';
    scenarioName = 'eye_shadow_brush';
    scenarioSignals = [];
    categoryRequired = ['eye_shadow_brush', 'eye_brush'].slice(0, 2);
  } else if (hasBeautyToolSignal) {
    primary_domain = 'beauty';
    targetType = 'human';
    scenarioName = 'beauty_tools';
    scenarioSignals = [];

    const lowered = latest.toLowerCase();
    const cats = ['cosmetic_tools'];
    if (/粉底刷|foundation brush/.test(latest)) cats.push('foundation_brush');
    if (/散粉刷|powder brush/.test(latest)) cats.push('powder_brush');
    if (/腮红刷|blush brush/.test(latest)) cats.push('blush_brush');
    if (/修容刷|contour brush/.test(latest)) cats.push('contour_brush');
    if (/遮瑕刷|concealer brush/.test(latest)) cats.push('concealer_brush');
    if (/眼影刷|eyeshadow brush/.test(latest)) cats.push('eyeshadow_brush');
    if (/晕染刷|blending brush/.test(latest)) cats.push('blending_brush');
    if (/美妆蛋|海绵蛋|makeup sponge|beauty blender/.test(lowered)) cats.push('makeup_sponge');
    if (/粉扑|puff|houppette/.test(lowered) || /粉扑/.test(latest)) cats.push('powder_puff');
    if (/睫毛夹|eyelash curler|recourbe-cils|ビューラー/.test(lowered) || /睫毛夹/.test(latest))
      cats.push('eyelash_curler');
    if (/套装|set|kit|\b\d+\s*(?:pcs|pieces|piece)\b/.test(lowered)) cats.push('brush_set');
    categoryRequired = cats.slice(0, 5);
  } else if (hasBeautyGeneralSignalLocal) {
    primary_domain = 'beauty';
    targetType = 'human';
    categoryRequired = [];
    scenarioName = 'general';
    scenarioSignals = [];
  } else if (hasBeautyGenericProductSignalLocal || hasBeautyStrongLookupSignalLocal) {
    primary_domain = 'beauty';
    targetType = 'human';
    categoryRequired = [];
    scenarioName = 'general';
    scenarioSignals = [];
  } else if (hasWomenClothingSignal || hasHumanApparelCategorySignal) {
    primary_domain = 'human_apparel';
    targetType = 'human';
    categoryRequired = (humanApparelCategories.length > 0 ? humanApparelCategories : ['apparel']).slice(0, 3);
    scenarioName = hasWomenClothingSignal ? 'women_clothing' : 'human_apparel_general';
    scenarioSignals = [];
  } else if (hasLingerieSignal) {
    primary_domain = 'human_apparel';
    targetType = 'human';
    categoryRequired = ['lingerie', 'underwear'].slice(0, 2);
    scenarioName = 'lingerie';
    scenarioSignals = [];
  } else if (hasSexySignal && latest) {
    // "Sexy outfit" is often ambiguous (dress vs lingerie). Keep it as human apparel,
    // but mark a dedicated scenario so downstream retrieval can avoid wrong expansions.
    primary_domain = 'human_apparel';
    targetType = 'human';
    categoryRequired = [];
    scenarioName = 'sexy_outfit';
    scenarioSignals = [];
  } else if (
    // Direct toy request, or short follow-up that should stay on toy mission.
    hasToySignalLocal ||
    (isShortFollowup &&
      !hasBeautyToolSignalLocal &&
      !hasPetSignal &&
      !hasOuterwearSignal &&
      !hasColdScenario &&
      !hasWomenClothingSignal &&
      !hasLingerieSignal &&
      historyMission === 'toy_accessory')
  ) {
    primary_domain = 'toy_accessory';
    targetType = 'toy';
    categoryRequired = ['toy_accessory', 'doll_clothing'].slice(0, 2);
    scenarioName = 'toy_accessory_general';
  } else if (latest) {
    primary_domain = 'other';
    targetType = 'unknown';
    scenarioName = 'general';
  }

  const historySlice = recent_queries.slice(-5);
  const sanitizedHistory = historySlice
    .map((q) => String(q || '').trim())
    .filter((q) => q.length > 0)
    .map((q) => (q.length > 80 ? q.slice(0, 80) : q));
  const ignored = !useHistory ? sanitizedHistory : [];
  const used = useHistory ? sanitizedHistory : [];

  const mustExcludeKeywords =
    targetType === 'human' || targetType === 'pet'
      ? ['Labubu', 'doll', 'vinyl face doll', '娃娃', '公仔', '娃衣', '盲盒', 'pop mart'].slice(0, 16)
      : [];
  const mustExcludeDomains = targetType === 'human' || targetType === 'pet' ? ['toy_accessory'] : [];

  const needsClarification =
    scenarioName === 'discovery' ||
    (scenarioName === 'browse' && latest.length > 0) ||
    targetType === 'unknown' ||
    primary_domain === 'other';
  const missingSlots = [];
  if (scenarioName === 'discovery') {
    missingSlots.push('shopping_goal', 'target_object');
  } else if (scenarioName === 'browse') {
    missingSlots.push('category', 'scenario');
	  } else {
	    if (primary_domain === 'human_apparel' && categoryRequired.length === 0) missingSlots.push('category');
	    if (primary_domain === 'human_apparel' && !hasColdScenario && scenarioName !== 'sleepwear') {
	      missingSlots.push('scenario_temperature');
	    }
	    if (primary_domain === 'beauty' && scenarioName === 'beauty_tools') {
	      missingSlots.push('makeup_goal', 'skin_type', 'base_product_type', 'budget');
	    }
	    if (primary_domain === 'beauty' && scenarioName === 'eye_shadow_brush') {
	      missingSlots.push('look_finish', 'skill_level_or_eye_type', 'budget');
	    }
	  }

	  const confidenceDomain =
	    scenarioName === 'discovery'
	      ? 0.3
	      : primary_domain === 'human_apparel'
	      ? hasOuterwearSignal || hasColdScenario
	        ? 0.9
	        : hasSleepwearSignal
	          ? 0.85
	          : 0.6
      : primary_domain === 'beauty'
        ? scenarioName === 'eye_shadow_brush'
          ? hasEyeShadowBrushSignal
            ? 0.9
            : 0.6
          : scenarioName === 'beauty_tools'
            ? hasBeautyToolSignal
              ? 0.85
              : 0.6
            : hasBeautyGeneralSignalLocal || hasBeautyGenericProductSignalLocal || hasBeautyStrongLookupSignalLocal
              ? 0.8
              : 0.6
      : primary_domain === 'toy_accessory'
        ? includesAny(latest, TOY_KEYWORDS)
          ? 0.9
          : 0.6
        : 0.5;
  const confidenceTarget =
    scenarioName === 'discovery'
      ? 0.3
      : targetType === 'unknown'
        ? 0.4
        : 0.9;
  const confidenceCategory =
    scenarioName === 'discovery'
      ? 0.3
      : categoryRequired.length
        ? 0.8
        : 0.4;
  const overall = Math.max(0, Math.min(1, (confidenceDomain + confidenceTarget + confidenceCategory) / 3));

  const budget = parseBudgetToPriceConstraint(latest);
  const queryClass = classifyQueryClass({
    latest,
    scenarioName,
    categoryRequired,
    budget,
    hasBeautyBrandOrProductSignalLocal,
    hasBeautyGenericProductSignalLocal,
    hasBeautyStrongLookupSignalLocal,
    hasBeautyAttributeModifierLocal,
    hasOuterwearSignal,
    hasPetSignal,
    hasLingerieSignal,
    hasWomenClothingSignal,
    isBrowse,
    isGreeting,
    isChitchat,
  });

  const intent = {
    intent_version: INTENT_VERSION,
    language,
    primary_domain,
    target_object: {
      type: targetType,
      age_group:
        targetType === 'human'
          ? 'adult'
          : targetType === 'toy'
            ? 'all'
            : targetType === 'pet'
              ? 'all'
              : 'unknown',
      notes: '',
    },
    category: {
      required: categoryRequired.slice(0, 5),
      optional: [],
    },
    scenario: {
      name: scenarioName,
      signals: scenarioSignals.slice(0, 8),
    },
    hard_constraints: {
      temperature_c: hasColdScenario ? { min: null, max: 10 } : { min: null, max: null },
      must_include_keywords: [],
      must_exclude_domains: mustExcludeDomains,
      must_exclude_keywords: mustExcludeKeywords,
      in_stock_only: null,
      price: budget || { currency: null, min: null, max: null },
    },
    soft_preferences: {
      style: [],
      colors: [],
      brands: [],
      materials: [],
    },
    confidence: {
      overall,
      domain: confidenceDomain,
      target_object: confidenceTarget,
      category: confidenceCategory,
      notes: '',
    },
    ambiguity: {
      needs_clarification: Boolean(needsClarification),
      missing_slots: missingSlots.slice(0, 6),
      clarifying_questions: needsClarification
        ? buildNoResultClarifiers(language, { primary_domain: primary_domain, scenario: scenarioName }).slice(0, 3)
        : [],
    },
    history_usage: {
      used: Boolean(useHistory),
      reason: useHistory
        ? 'User explicitly referenced previous preferences.'
        : 'Latest query is treated as authoritative; recent history not applied to domain/target decisions.',
      ...(useHistory ? { used_queries: used } : {}),
      ...(!useHistory ? { ignored_queries: ignored } : {}),
    },
    query_class: queryClass,
  };

  return PivotaIntentV1Zod.parse(intent);
}

module.exports = {
  PivotaIntentV1Zod,
  extractIntentRuleBased,
  extractHumanApparelCategories,
  detectLanguage,
  TOY_KEYWORDS_STRONG,
  TOY_KEYWORDS_WEAK,
  EYE_SHADOW_BRUSH_SIGNALS_ZH,
  EYE_SHADOW_BRUSH_SIGNALS_EN,
  INTENT_VERSION,
  QueryClassEnum,
  generalCatalogEnabled,
  parseBudgetToPriceConstraint,
  // for tests: the parser's budget-marker vocabulary and the strength mask built from it
  __budgetMarkerVocabulary: {
    BOUNDED_AMOUNT_RE,
    BUDGET_WORD_AMOUNT_RE,
    SOFT_BOUND_AMOUNT_RE,
    RANGE_PRICE_WORD_BEFORE_RE,
    POSTFIX_BOUND_RE,
    CJK_POSTFIX_BOUND_RE,
    RANGE_BOUND_SUFFIX_RE,
    BOUND_WORD_BEFORE_RE,
    BOUND_WORD_AFTER_RE,
  },
};

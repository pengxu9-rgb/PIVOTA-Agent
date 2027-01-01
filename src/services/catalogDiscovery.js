'use strict';

const { generalCatalogEnabled, parseBudgetToPriceConstraint } = require('../findProductsMulti/intent');
const { MAX_QUERY_LENGTH, scrubQuery, hasSensitiveCatalogText, hasProductWords } = require('./catalogSearchQuery');

// These deployments are independent. Routing must never grant permission to
// return the plain listing URL, and neither switch is a client argument.
function publicSeedLookupEnabled() {
  return process.env.AGENT_V2_PUBLIC_SEED_LOOKUP_ENABLED === '1';
}

// A partial index read can be reported in the original response, or on the
// gateway's route health. A default false on one cannot clear the other.
function seedTimedOut(meta, health = meta?.route_health) {
  return [meta, health].some(v => v?.external_seed_query_timeout === true ||
    v?.external_seed_skip_reason === 'query_timeout' || v?.external_seed_cache_status === 'query_timeout');
}

// Admission, partial builds and timeouts all invalidate a negative result.
// Only an actual timeout is eligible for the explicit timeout recovery path.
function seedStatus(meta, health = meta?.route_health) {
  const states = [meta, health];
  if (states.some(v => v?.external_seed_skip_reason === 'overloaded' ||
      ['capacity', 'agent_capacity', 'refresh_capacity', 'duplicate'].includes(v?.external_seed_budget_reason))) return 'overloaded';
  if (seedTimedOut(meta, health)) return 'timeout';
  if (states.some(v => v?.external_seed_incomplete === true || v?.external_seed_budget_reason
      || ['build_incomplete', 'source_unavailable'].includes(v?.external_seed_skip_reason))) return 'unavailable';
  return null;
}

const optionEvidence = require('./catalogOptionEvidence');
const subject = require('./catalogSubject');
const { guardedSeed } = require('./guardedSeed');

function emptySeedFailure(operation, body) {
  if (!guardedSeed(body?.metadata)) return emptyTimedOutSearch(operation, body) ? 'timeout' : null;
  if (!['find_products_multi', 'find_products'].includes(operation) || !Array.isArray(body?.products)
      || body.products.length || body.success === false || body.ok === false || body.error) return null;
  return seedStatus(body.metadata);
}

function emptyTimedOutSearch(operation, body) {
  return (operation === 'find_products_multi' || operation === 'find_products') &&
    Array.isArray(body?.products) && body.products.length === 0 && seedTimedOut(body.metadata);
}

function terms(value) {
  if (typeof value !== 'string') return [];
  return value.slice(0, 512).normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+(?:[./]\p{N}+)?/gu) || [];
}

// Advice, personal questions and exclusions belong with the intent owner.
// A negative search must never become a positive match for an excluded term.
const contextualText = [
  /^(?:is|are|does|do|would|can|may|will|what|where|when|who)\b/i,
  /\b(?:recommend(?:ed|ations?|ing)?|suggest(?:ions?)?|compare|versus|vs|best|better|alternatives?|reviews?|how|which|why|should|routine|advice|compatible|instead)\b/i,
  /\b(?:i|me|my|our|your|without|excluding|except|avoid|no|not|non[- ]comedogenic|free)\b|(?:^|\s)-[\p{N}\p{L}]/iu,
  /\b(?:safe(?:ty)?|allerg(?:y|ies|ic)|hypoallergenic|sensitive|irritation|contraindications?|pregnan(?:cy|t)|nursing|breastfeeding|ingredients?|drug interactions?)\b/i,
  /\b(?:treat(?:ment|ing)?|medicine|medication|diagnosis|prescription|dosage|doses?|symptoms?|rash|dermatitis|eczema|rosacea|acne|anxiety|diabetes|depression)\b/i,
  /\bfor (?:a|an|the|my|oily|dry|sensitive|itchy|mature|normal|combination|damaged|irritated|skin|redness|face|wrinkles)\b/i,
  /适合|適合|过敏|過敏|敏感|孕妇|孕婦|怀孕|懷孕|治疗|治療|成分|推荐|推薦|不含|如何|比較|比较|사용법|추천|성분|임산부|おすすめ|妊娠|アレルギー/u,
];

// A literal search can include a size, shade or model. This routing check
// grants no permission to contact another source.
function productSearchText(query) {
  if (typeof query !== 'string' || query.length > MAX_QUERY_LENGTH || /\p{C}/u.test(query)) return false;
  const { text, redactions } = scrubQuery(query);
  return !redactions && !hasSensitiveCatalogText(text) && hasProductWords(text) &&
    /\p{L}/u.test(text) && !/[?<>@=\\]|\bhttps?:/iu.test(text) &&
    !parseBudgetToPriceConstraint(text, { requireMarker: true }) && !contextualText.some(re => re.test(text));
}

function firstCatalogPage(search) {
  return (search?.page == null || [1, '1'].includes(search.page)) &&
    (search?.offset == null || [0, '0'].includes(search.offset)) &&
    !search?.cursor && !search?.page_token && !search?.pageToken && !search?.pagination;
}

// Use the general product index for unconstrained product names, even if a
// cosmetics term occurs in them. Leave advice, ingredient and scope contracts
// with their dedicated paths. The caller verifies the private search hop.
function generalCatalogSearch(search, beautyLike) {
  if (!generalCatalogEnabled() || !search || search.merchant_id || search.merchant_ids?.length || search.category ||
      (search.catalog_surface && search.catalog_surface !== 'all') ||
      search.search_quality_contract || search.semantic_contract ||
      search.min_price != null || search.max_price != null ||
      search.price_min != null || search.price_max != null) return false;
  if (!firstCatalogPage(search) || !productSearchText(search.query) ||
      search.semanticContract || search.searchQualityContract || search.merchantId || search.merchantIds?.length ||
      search.target_step_family || search.targetStepFamily || search.semantic_family || search.concern_class ||
      search.brand || search.store_domain || search.filters || search.inStockOnly || search.in_stock_only ||
      (search.catalogSurface && search.catalogSurface !== 'all') ||
      (search.commerce_surface && search.commerce_surface !== 'all')) return false;
  const words = terms(search.query);
  if (!words.length) return false;
  if (!beautyLike) return true;
  return words.length >= 3 && !words.some(w =>
    /^(?:for|without|with|best|recommend|compare|versus|vs|under|free|how|should|sensitive)$/.test(w));
}

// All tokens of a coded shade must occur together and on one selectable
// option. Do not combine values from different variants, captions and titles.
// When a seller provided selected options, a contradictory title cannot win.
function optionLabels(variant) {
  const attrs = variant?.variant_attributes || variant;
  const options = attrs?.selected_options ?? variant?.selected_options;
  if (options == null || (Array.isArray(options) && options.length === 0)) {
    return [attrs?.title || variant?.title].filter(Boolean);
  }
  if (!Array.isArray(options) || options.length > 8 ||
      options.some(o => typeof o?.value !== 'string' || !o.value.trim())) return [];
  return options.map(o => o.value);
}

// Product-level shade evidence survives neutral variant labels. Only
// normalize a prefix attached to a number, never a different option value.
function shadeTokens(value) {
  const tokens = terms(value);
  return /^(?:shade|no|number|colour|color)$/.test(tokens[0]) && /^\d/.test(tokens[1])
    ? tokens.slice(1) : tokens;
}

const sizeRole = /^(?:size|shoe size|volume|weight|capacity|pack size)$/;
const sizeLabel = /^(?:default title|(?:one|full|travel|value) size|standard|mini|small|medium|large|xx?s|[sml]|xx?l|(?:us|uk|eu) [1-9]\d?(?:\.\d+)?)$/;
const formatLabel = /^(?:pack of [1-9]\d*|set of [1-9]\d*|[1-9]\d* pack|refill|(?:deluxe )?sample)$/;
const finishLabel = /^(?:matte|soft matte|velvet matte|high shine|satin|glossy|shimmer|metallic|sheer|cream|dewy|radiant|velvet)$/;
const measure = '\\d+(?:\\.\\d+)? ?(?:ml|g|(?:fl ?)?oz|kg|cm|mm|l|lbs?)';
const measureLabel = new RegExp('^' + measure + '(?: (?:' + measure + ')){0,2}$');
const singleUnit = /^(?:1 pack|(?:pack|set) of 1)$/;
const width = /^(?:narrow|regular|wide|extra wide)$/;
// Only use the product phrase preceding the code for shade context.
// A brand, modifier or later option must not classify the whole listing.
const shadeKind = /^(?:lipstick|blush|tint|serum|foundation|powder|gloss|eyeliner|eyeshadow|palette|polish|concealer|mascara|balm|liner|makeup|rouge|highlighter|bronzer|lipgloss|primer|shadow|skincare|cream|cushion|contour|corrector|pigment|blusher|lacquer|lipliner|stain|luminizer|sunscreen|shade|kohl|shadowstick|kajal)$/;
const shadePhrase = /\b(?:eye|lip|hair|brow|lash|cheek|nail|skin|beard|kohl|eyebrow) (?:pencil|dye|colou?r|gel|paint|stain|tint|glaze)$/;
function shadeProduct(title, code) {
  const name = code ? title.slice(0, title.indexOf(code)) : title;
  return shadeKind.test(name.at(-1)) || shadePhrase.test(name.join(' '));
}

// Normalize the complete size, including the audience/fit. Separators
// in "Petite / L" and "X-Large" never turn those into a plain L.
const fit = /^(?:youth|kids?|junior|petite|tall|plus|adult|baby|toddler|women|men|slim|regular)$/;
const plainSizes = new Map([['small', 's'], ['medium', 'm'], ['large', 'l']]);
function sizeKey(text) {
  if (/^(?:standard|mini|(?:one|full|travel|value) size)$/.test(text)) return text;
  if (!/(?:^| )(?:small|medium|large|x{0,5}[sl]|m|[2-6]x[sl])$/.test(text)) return '';
  const parts = text.split(' ');
  const group = fit.test(parts[0]) ? parts.shift() + ' ' : '';
  const last = parts.pop();
  const size = plainSizes.get(last) || last;
  if (!/^(?:x{0,5}[sl]|m|[2-6]x[sl])$/.test(size)) return '';
  if (!parts.every(p => /^(extra|x{1,5})$/.test(p))) return '';
  const prefix = parts.join('').replace(/extra/g, 'x');
  if (prefix && (!/^x{1,5}$/.test(prefix) || !/^[ls]$/.test(size))) return '';
  return group + prefix + size.replace(/^([2-6])x/, (_, n) => 'x'.repeat(Number(n)));
}

const widthValue = /^(?:narrow|regular|wide|extra wide|medium|[2-6]e|[abcde]{1,3})$/;
const dimensionsLabel = /^\d+(?:\.\d+)?(?: ?x ?\d+(?:\.\d+)?){1,2}$/;
const colorRole = /^(?:colou?r|shade)$/;
const ambiguousFinish = /^(?:cream|velvet|metallic)$/;

// Parse full suffixes longest first. Only infer a finish from an
// ambiguous product name when a code + shade or explicit request
// separates it from the base ("Lip Cream" vs "Fig Velvet").
function qualifiers(tokens, { role = '', productName = false, shade = false } = {}) {
  const facets = {};
  let end = tokens.length;
  const color = colorRole.test(role);
  while (end > 0) {
    let found = false;
    for (let i = Math.max(0, end - 5); i < end; i++) {
      const tail = tokens.slice(i, end).join(' ');
      const size = sizeKey(tail);
      const finish = tail.replace(/ finish$/, '');
      let kind, key = tail;
      if (role === 'width' && widthValue.test(tail)) kind = 'width';
      // Some merchants place a size after the color in a single field.
      // Compare that complete suffix too, without truncating shade names.
      else if (size && (!color || i > 0) && role !== 'finish' &&
          !(tail === 'medium' && tokens[i - 1] === 'light')) {
        kind = 'size';
        key = size;
      } else if (finishLabel.test(finish) && (!color || (shade && i > 0)) && !sizeRole.test(role)) {
        if (productName && ambiguousFinish.test(tail) && !shade) continue;
        kind = 'finish';
        key = finish;
      } else if (width.test(tail) && !color) kind = 'width';
      else if (measureLabel.test(tail) || /^(?:us|eu|uk) [1-9]\d?(?:\.\d+)?$/.test(tail)) kind = 'measure';
      else continue;
      if (kind !== 'measure') {
        if (facets[kind] && facets[kind] !== key) facets.conflict = true;
        facets[kind] = key;
      }
      end = i;
      found = true;
      break;
    }
    if (!found) break;
  }
  return { facets, end };
}

// For search planning only. A potential variant still requires independent
// title or bound option evidence before it can be ranked.
function possibleOptionSuffix(product, suffix) {
  if (!product.length || suffix.length < 1 || suffix.length > 2) return false;
  return shadeProduct(product) || qualifiers(suffix).end === 0;
}

function offeredFacets(variant, labels, shade) {
  const options = variant?.variant_attributes?.selected_options ?? variant?.selected_options;
  const result = {};
  for (const [i, label] of labels.entries()) {
    if (typeof label !== 'string' || label.length > 512) continue;
    const role = optionRole(options, i);
    const pieces = variantPieces(label.normalize('NFKC').trim(), role);
    for (const piece of pieces) {
      const words = terms(piece);
      const { facets } = qualifiers(words, { role, shade });
      // A real Size field must not silently agree with an explicit size
      // by virtue of carrying a placeholder or a suffix of another size.
      if (role === 'size' && words.join(' ') === 'default title') facets.size = 'unknown';
      for (const [key, value] of Object.entries(facets)) {
        if (result[key] && result[key] !== value) result.conflict = true;
        result[key] = value;
      }
    }
  }
  return result;
}

function disagrees(requested, offered) {
  return requested.conflict || offered.conflict ||
    Object.keys(requested).some(key => offered[key] && offered[key] !== requested[key]);
}

// A variant title may combine a real shade with a selling format. Keep
// both pieces so a conflicting shade can never be rescued by a suffix.
function optionRole(options, i) {
  const role = String(options?.[i]?.name || '').trim().toLowerCase();
  // Shopify emits Title for the default unstructured option.
  return role === 'title' ? '' : role;
}

function variantPieces(value, role) {
  const combined = value.replace(/\b(\p{L}+)\s*[/|]\s*(?=(?:x{0,5}[sml]|small|medium|large|extra|x[- ])\b)/giu,
    (full, word) => fit.test(word.toLowerCase()) ? word + ' ' : full);
  const parts = role && !colorRole.test(role) ? [combined] : combined.split(/\s*[/|]\s*|\s+[-–—]\s+/u);
  return parts.flatMap(piece => {
    const suffix = /^(.+?)\s+\(?((?:deluxe )?sample|refill|(?:pack|set) of [1-9]\d*|[1-9]\d*[ -]pack)\)?$/iu.exec(piece);
    return suffix && !formatLabel.test(terms(piece).join(' ')) ? [suffix[1], suffix[2]] : [piece];
  });
}

function formatPiece(text, role) {
  if (singleUnit.test(text)) return false;
  return ((!role || sizeRole.test(role) || /^(?:pack|quantity|style|type|format)$/.test(role)) && formatLabel.test(text)) ||
    (/^(?:pack|pack size|quantity)$/.test(role) && /^(?:[2-9]|[1-9]\d+)$/.test(text));
}

function eligibleVariant(variant) {
  const attrs = variant?.variant_attributes ?? variant;
  return [variant, attrs].every(v => record(v) && v.available !== false && v.in_stock !== false &&
    v.available_for_sale !== false && v.availability?.available !== false);
}

function otherFormatOnly(query, variants) {
  if (!Array.isArray(variants) || !variants.length || variants.length > 100) return false;
  const requested = ' ' + terms(query).join(' ') + ' ';
  let found = false;
  for (const variant of variants) {
    const attrs = variant?.variant_attributes || variant;
    if (!eligibleVariant(variant)) continue;
    const options = attrs?.selected_options ?? variant?.selected_options;
    if (!optionLabels(variant).some((label, i) => {
      if (typeof label !== 'string' || label.length > 512) return false;
      const role = optionRole(options, i);
      const pieces = variantPieces(label.normalize('NFKC').trim(), role);
      return pieces.some(piece => {
        const text = terms(piece).join(' ');
        return !piece.includes('#') && formatPiece(text, pieces.length === 1 ? role : '') && !requested.includes(' ' + text + ' ');
      });
    })) return false;
    found = true;
  }
  return found;
}

function relatedFormatCandidate(query, row) {
  const title = terms(row?.title || row?.canonical_title || row?.name);
  const brand = terms(row?.brand || row?.vendor);
  const key = terms(query).join(' ');
  if (![title, [...brand, ...title], [...title, ...brand]].some(base => base.join(' ') === key)) return false;
  // A different shade in the same listing is not a standard option for this shade.
  if (typeof query === 'string' && /#\d/u.test(query.normalize('NFKC')) && row?.variants?.length) return exactProductRank(query, row) === 1;
  return otherFormatOnly(query, row?.variants);
}

function sizeOnly(value, role) {
  if (value.includes('#')) return false;
  const text = terms(value).join(' ');
  return sizeLabel.test(text) || !!sizeKey(text) || measureLabel.test(text) || dimensionsLabel.test(text) ||
    (sizeRole.test(role) && /^[1-9]\d*(?:\.\d+)?$/.test(text));
}

// Only peel a complete unit-bearing or recognized size suffix. Never drop
// arbitrary numbers or treat an isolated code as a measurement.
function titleSuffix(text) {
  // A standalone Medium can be part of a shade such as Light Medium.
  // Neither shade words nor unmatched numbers are removable suffixes.
  if (/^(?:standard|small|medium|large|x{0,5}[sml])(?: |$)/.test(text)) return false;
  return formatLabel.test(text) || (text.length > 0 && qualifiers(text.split(' ')).end === 0);
}

function withoutSizeSuffix(piece) {
  const words = piece.trim().split(/\s+/u);
  for (let i = Math.max(1, words.length - 6); i < words.length; i++) {
    const tail = words.slice(i).join(' ');
    if (!tail.includes('#') && titleSuffix(terms(tail).join(' '))) return words.slice(0, i).join(' ');
  }
  return piece;
}

function matchesTitleShade(value, role, code, title) {
  const parts = shadeTokens(value);
  const numbered = parts[0] === code || parts.at(-1) === code;
  const name = numbered ? (parts[0] === code ? parts.slice(1) : parts.slice(0, -1)) : parts;
  if (!parts.length || name.some(t => /\p{N}/u.test(t))) return false;
  if (!name.length) return numbered;
  if (!numbered && (value.includes('#') || name.join('').length < 2)) return false;
  const pos = title.indexOf(code);
  const after = title.slice(pos + 1);
  const label = name.join(' ');
  const suffix = qualifiers(after);
  const modelOptions = !shadeProduct(title, code) && suffix.end === 0 && !suffix.facets.finish;
  if (after.length && !modelOptions) {
    if (label === after.join(' ')) return true;
    // An explicit finish may follow the full shade. Other trailing words
    // are significant, including the second word of "Rose Gold".
    return name.every((word, i) => after[i] === word) &&
      titleSuffix(after.slice(name.length).join(' '));
  }
  if (shadeProduct(title, code)) {
    const before = title.slice(0, pos);
    while (shadeKind.test(before.at(-1))) before.pop();
    if (before.length && before.join(' ') === label) return true;
    return numbered;
  }
  // A model or print number is independent of a clothing or hardware color.
  return numbered || (modelOptions && /^colou?r$/.test(role) && !width.test(label) && !sizeKey(label) &&
    !sizeLabel.test(label) && !formatLabel.test(label));
}

// Compare only like units. A second printed equivalent (50 ml / 1.7 oz)
// is not evidence of a conversion rate. Never assemble a request from
// measurements on different SKUs.
function measures(text) {
  return Array.from(text.matchAll(/(?:^| )(?:(\d+(?:\.\d+)?) ?(ml|kg|g|fl ?oz|oz|cm|mm|l|lbs?)|(us|eu|uk) (\d+(?:\.\d+)?))(?= |$)/g),
    ([, amount, unit, system, size]) => [system || unit.replace(' ', '').replace(/^lbs$/, 'lb'), (size || amount).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')]);
}

function contradictsMeasure(requested, labels) {
  return requested.length > 0 && labels.some(label => measures(terms(label).join(' ')).some(([unit, amount]) =>
    requested.some(([u, n]) => unit === u && n !== amount)));
}

function conflictingVariantOptions(query, variant, listingTitle) {
  const title = terms(query);
  const labels = optionLabels(variant);
  const name = terms(listingTitle).join(' ');
  const requested = qualifiers(title, { productName: (' ' + title.join(' ')).endsWith(' ' + name) }).facets;
  return contradictsMeasure(measures(title.join(' ')), labels) ||
    (Object.keys(requested).length > 0 && disagrees(requested, offeredFacets(variant, labels, false)));
}

// Accept aliases such as L and Large only with an exact product prefix
// and explicit size evidence on this SKU. Never substitute query words.
function matchesSizeSuffix(query, title, brand, variant) {
  const words = terms(query);
  const product = terms(title);
  if (!product.length || !eligibleVariant(variant)) return false;
  for (const base of [product, [...terms(brand), ...product]]) {
    if (words.length <= base.length || !base.every((w, i) => words[i] === w)) continue;
    const requested = sizeKey(words.slice(base.length).join(' '));
    if (!requested) continue;
    const supplied = offeredFacets(variant, optionLabels(variant), false);
    return !supplied.conflict && supplied.size === requested;
  }
  return false;
}

function sellingSuffix(tokens) {
  for (let i = Math.max(0, tokens.length - 6); i < tokens.length; i++) {
    const tail = tokens.slice(i).join(' ');
    if (titleSuffix(tail)) return tail;
  }
  return '';
}

// 1 keeps a related format as a candidate without claiming the buyer
// requested it. 3 requires all options to agree on this single variant.
function titleVariantRank(variant, labels, code, title, needsOption = false, required = '') {
  const attrs = variant?.variant_attributes ?? variant;
  const options = attrs.selected_options ?? variant.selected_options;
  const shade = shadeProduct(title, code);
  const after = title.slice(title.indexOf(code) + 1);
  const requested = qualifiers(after, { productName: !required, shade: shade && after.length > 1 }).facets;
  const offered = offeredFacets(variant, labels, shade);
  if (contradictsMeasure(measures(after.join(' ')), labels) || disagrees(requested, offered)) return 0;
  if (required) {
    const amounts = measures(required);
    const supplied = labels.flatMap(value => measures(terms(value).join(' ')));
    if (!amounts.every(([u, n]) => supplied.some(([unit, amount]) => unit === u && amount === n))) return 0;
    const facets = qualifiers(terms(required)).facets;
    if (!Object.keys(facets).every(key => offered[key] === facets[key])) return 0;
    if (!amounts.length && !Object.keys(facets).length &&
        !labels.some(value => (' ' + terms(value).join(' ') + ' ').includes(' ' + required + ' '))) return 0;
  }
  if (!labels.length) {
    return !needsOption && (options == null || (Array.isArray(options) && !options.length)) &&
      [attrs.title, variant.title].every(t => t == null || t === '') ? 3 : 0;
  }
  let hasShade = false, hasNumber = false, numberField = false, explicitName = false, rank = 3;
  for (const [i, raw] of labels.entries()) {
    if (typeof raw !== 'string' || raw.length > 512) return 0;
    const role = optionRole(options, i);
    const value = raw.normalize('NFKC').trim();
    if (/^(?:(?:shade|color|colour) )?(?:number|code|no\.?)$/.test(role)) {
      const tokens = shadeTokens(value);
      if (numberField || tokens.length !== 1 || tokens[0] !== code) return 0;
      numberField = true;
      hasNumber = true;
      continue;
    }
    // Non-shade attributes do not need to repeat a model number.
    // Refuse malformed codes and alternative formats in those fields.
    if (!shade && /^(?:fabric|material|scent|frame colou?r)$/.test(role) &&
        /^[\p{L}\p{M} -]+$/u.test(value) && !formatLabel.test(terms(value).join(' '))) continue;
    let pieces = variantPieces(value, role);
    const sized = !role && pieces.some(piece => sizeOnly(piece, ''));
    // A structured color can contain several tones. Never split it into
    // independent options or let it supply a size, width or second code.
    const compound = !role && pieces.length > 1 && !shade;
    if (/^(?:shade|colou?r)$/.test(role) || sized || compound) {
      const tones = pieces.filter(piece => {
        const text = terms(piece).join(' ');
        return /^\p{L}[\p{L}\p{M} ]*$/u.test(text) && !sizeLabel.test(text) &&
          (!finishLabel.test(text) || colorRole.test(role)) && !sizeKey(text) && !width.test(text) && !formatLabel.test(text);
      });
      const suffixedFormat = /\([^()]*\)$/.test(value) && formatLabel.test(terms(pieces.at(-1)).join(' '));
      if (role && pieces.length > 1 && tones.length !== pieces.length && !suffixedFormat) return 0;
      if (tones.length > 1) pieces = [tones.join(' '), ...pieces.filter(piece => !tones.includes(piece))];
    }
    for (const piece of pieces) {
      const text = terms(piece).join(' ');
      if (!text) return 0;
      const formatRole = pieces.length > 1 ? '' : role;
      if ((!formatRole || /^(?:pack|quantity|pack size|size|style|type|format)$/.test(formatRole)) &&
          !piece.includes('#') && (singleUnit.test(text) || (/^(?:pack|quantity|pack size)$/.test(formatRole) && text === '1'))) continue;
      if (formatPiece(text, formatRole) && !piece.includes('#')) {
        if (!(' ' + title.join(' ') + ' ').includes(' ' + text + ' ')) rank = 1;
        continue;
      }
      if (!role && !piece.includes('#') && qualifiers(terms(piece)).end === 0) continue;
      if ((!role || sizeRole.test(role)) && piece.split(/[/|]/).every(v => sizeOnly(v, role))) continue;
      if ((!role || role === 'finish') && finishLabel.test(text) && !piece.includes('#')) continue;
      if (role === 'width' && widthValue.test(text) && !piece.includes('#')) continue;
      if (!shade && role === 'finish' && !requested.finish && /^[\p{L}\p{M} -]+$/u.test(piece) && !formatLabel.test(text)) continue;
      const effectiveRole = (sized || compound) && !shade ? 'color' : role;
      // Try the complete label first. Stripping "Medium" from "Light Medium"
      // would otherwise manufacture a conflict on an exact variant.
      if (role === 'finish' || sizeRole.test(role) || hasShade) return 0;
      let label = piece;
      if (!matchesTitleShade(label, effectiveRole, code, title)) {
        label = withoutSizeSuffix(piece);
        if (label === piece || !matchesTitleShade(label, effectiveRole, code, title)) return 0;
      }
      const tokens = shadeTokens(label);
      if (tokens.includes(code)) hasNumber = true;
      explicitName = tokens.some(w => w !== code);
      hasShade = true;
    }
  }
  if (needsOption && (!hasNumber || (title.at(-1) !== code && !explicitName))) return 0;
  return rank;
}

// 3 indicates a whole title, optionally with the brand or an exact variant.
// 2 is a contiguous title phrase or a complete reordered model name. Loose
// matches are ordering hints only. Nothing here assigns a selected variant.
function exactProductRank(query, row) {
  const q = terms(query);
  if (q.length < 2 || !row) return 0;
  const title = terms(row.title || row.canonical_title || row.name);
  if (!title.length) return 0;
  const brand = terms(row.brand || row.vendor);
  const bases = [title, [...brand, ...title], [...title, ...brand]];
  const key = q.join(' ');
  const includes = (tokens, phrase) => (' ' + tokens.join(' ') + ' ').includes(' ' + phrase + ' ');
  const codes = (query.normalize('NFKC').match(/#\d+[\p{L}\p{N}]*/gu) || []).map(code => terms(code)[0]);
  const variants = Array.isArray(row.variants) ? row.variants : [];
  if (variants.length > 100 || (variants.length && !variants.some(eligibleVariant))) return 0;
  const whole = bases.some(tokens => tokens.join(' ') === key);
  if (whole && !codes.length) {
    const dimensions = measures(key);
    const requested = qualifiers(title, { productName: true }).facets;
    if (variants.length && (dimensions.length || Object.keys(requested).length)) {
      const compatible = variants.filter(v => eligibleVariant(v) && !contradictsMeasure(dimensions, optionLabels(v)) &&
        !disagrees(requested, offeredFacets(v, optionLabels(v), false)));
      if (!compatible.length) return 0;
      return otherFormatOnly(query, compatible) ? 1 : 3;
    }
    return otherFormatOnly(query, variants) ? 1 : 3;
  }
  let candidateRank = 0;
  for (const v of variants.slice(0, 100)) {
    if (!eligibleVariant(v)) continue;
    const rawLabels = optionLabels(v);
    if (codes.length) {
      // Match the product words separately so a code before the title cannot
      // swallow its next word. A supplied shade name must be on the same label.
      if (codes.length !== 1) continue;
      const code = codes[0];
      const pos = q.indexOf(code);
      if (pos < 0) continue;
      if (whole && title.includes(code)) {
        const rank = titleVariantRank(v, rawLabels, code, title);
        if (rank === 3) return rank;
        candidateRank = Math.max(candidateRank, rank);
        continue;
      }
      // A buyer can append a requested size or format to an already
      // numbered product. The listing supplies the shade, the SKU the suffix.
      if (title.includes(code)) {
        const suffix = bases.map(base => q.length > base.length && q.slice(0, base.length).join(' ') === base.join(' ')
          ? q.slice(base.length).join(' ') : '').find(value => titleSuffix(value) || (value &&
            (qualifiers(terms(value)).end === 0 || rawLabels.some((label, i) =>
              colorRole.test(optionRole(v.variant_attributes?.selected_options ?? v.selected_options, i)) &&
              terms(label).join(' ') === value))));
        if (suffix && titleVariantRank(v, rawLabels, code, [...title, ...terms(suffix)], false, suffix) === 3) return 3;
        continue;
      }
      // Remove the known base title before interpreting a leading code.
      // A split Number and Color must be explicitly named on this option.
      for (const base of bases) {
        const extra = q.length - base.length;
        if (extra < 1 || pos + extra > q.length ||
            [...q.slice(0, pos), ...q.slice(pos + extra)].join(' ') !== base.join(' ')) continue;
        const requested = [...title, ...q.slice(pos, pos + extra)];
        const suffix = sellingSuffix(q.slice(pos + 1, pos + extra));
        const rank = titleVariantRank(v, rawLabels, code, requested, true, suffix);
        if (rank === 3) return rank;
        candidateRank = Math.max(candidateRank, rank);
      }
      continue;
    }
    if (conflictingVariantOptions(query, v, title.join(' '))) continue;
    if (matchesSizeSuffix(query, title.join(' '), brand.join(' '), v) && !otherFormatOnly(query, [v])) return 3;
    const labels = rawLabels.map(terms).filter(tokens => tokens.length);
    if (whole || labels.some(option => bases.some(tokens => [...tokens, ...option].join(' ') === key)) ||
        (labels.length && bases.some(tokens => [...tokens, ...labels.flat()].join(' ') === key))) return 3;
  }
  if (codes.length && (variants.length || !codes.every(code => includes(title, code)))) return candidateRank;
  if (whole) return 3;
  if (bases.some(tokens => includes(tokens, key))) return 2;
  const available = new Set([...title, ...brand]);
  if (new Set(q).size < 2 || !q.every(t => available.has(t)) || !title.some(t => q.includes(t))) return 0;
  // A manufacturer can precede or follow a model. Require equality of the
  // full token multiset, preserving fractions and repeated terms.
  if (q.some(t => /\d/.test(t)) && q.length >= 3) {
    const sorted = q.slice().sort().join(' ');
    if (bases.some(tokens => tokens.slice().sort().join(' ') === sorted)) return 2;
  }
  return 1;
}

function eligibleCatalogRow(row) {
  return !!row && row.in_stock !== false && row.available !== false &&
    row.available_for_sale !== false && row.availability?.available !== false &&
    !row.suppressed_at && !row.suppression_reason && !row.excluded_by_admission_id &&
    row.serving_eligible !== false && !!terms(row.title || row.canonical_title || row.name).length;
}

// The product is right. Is this option one a buyer could be shown as named?
function variantDecision(query, row, rank, witness) {
  if (!witness || !eligibleVariant(witness) || ['sold_out', 'out_of_stock', 'outofstock'].includes(witness.availability) ||
      (Array.isArray(row.offers) && row.offers.some(offer => offer?.variant_id === (witness.variant_id ?? witness.id) &&
        offer.availability?.in_stock === false)) ||
      otherFormatOnly(query, [witness])) return 'parent';
  // A structured positive can recover a complete size or a reversed
  // shade label that the legacy title ranker cannot parse.
  const name = row.title || row.canonical_title || row.name;
  return rank === 3 || (!/#\d/u.test(name) && terms(query).length >= 2 &&
    !conflictingVariantOptions(query, witness, name)) ? 'named' : 'parent';
}

// Ranking remains a retrieval hint. Stopping retrieval and declaring a
// specific miss both require a separate decision about option evidence.
function catalogDecision(query, row) {
  if (!eligibleCatalogRow(row)) return 'other';
  const rank = exactProductRank(query, row);
  const facts = { title: row.title || row.canonical_title || row.name, brand: row.brand || row.vendor, model: row.model };
  // Only a positive. Without a named row, the listing is judged as if the shop's
  // own option list had never arrived, so that list can not hide or reject it.
  const listed = optionEvidence.listedChoice(query, { ...row, ...facts });
  if (listed) return variantDecision(query, row, rank, listed);
  const comparison = optionEvidence.assess(query, {
    ...facts, variants: row.variants, options: row.options, variant_count: row.variant_count,
    variants_page_info: row.variants_page_info,
  });
  if (comparison?.status === 'unknown' || (row.variants_incomplete && comparison?.status !== 'not_requested')) return 'parent';
  if (comparison?.status === 'supported') {
    if (optionEvidence.coverage(row, { native: true }) !== 'complete') return 'parent';
    return variantDecision(query, row, rank, comparison.choice);
  }
  const ranked = rankedProductMatch(query, row, rank);
  if (ranked && Array.isArray(row.variants) && row.variants.length) {
    const title = row.title || row.canonical_title || row.name;
    const variantDependent = optionEvidence.hasOptionRequest(query, { title, brand: row.brand || row.vendor }) ||
      (/#\d/u.test(query) && !/#\d/u.test(title));
    if (variantDependent && optionEvidence.coverage(row, { native: true }) !== 'complete') return 'parent';
  }
  return ranked ? 'named' : 'other';
}

function strongCatalogMatch(query, row) {
  return catalogDecision(query, row) === 'named';
}

// Generic query broadening cannot recover missing siblings for a listing
// that already matches every search term. This does not authorize a named
// decision, suppress a scoped provider or grant any live lookup.
function needsNoQueryExpansion(query, row) {
  const decision = catalogDecision(query, row);
  return decision === 'named' || (decision === 'parent' && exactProductRank(query, row) === 3);
}

function rankedProductMatch(query, row, rank) {
  if (rank === 3) return true;
  // A phrase inside a longer listing is only a ranking hint. Reordered
  // models require equality of every token, including multiplicity.
  const words = terms(query);
  if (rank !== 2 || words.length < 3 || !words.some(w => /\d/.test(w))) return false;
  const title = terms(row.title || row.canonical_title || row.name);
  const brand = terms(row.brand || row.vendor);
  const target = words.sort().join(' ');
  return [title, [...brand, ...title]].some(tokens => tokens.sort().join(' ') === target);
}

// Prove exhaustion on the original upstream envelope, before projections
// rewrite counts to the number of rows kept by the gateway.
function completeCatalogPage(page) {
  if (!Array.isArray(page?.products)) return false;
  const count = page.products.length;
  let proven = false;
  for (const fields of [page, page.pagination, page.metadata, page.metadata?.pagination]) {
    if (fields == null) continue;
    if (!record(fields) || fields.next || fields.next_page || fields.next_cursor || fields.next_page_token ||
        fields.nextPageToken || fields.truncated || fields.partial || fields.incomplete ||
        (fields.page != null && fields.page !== 1) || (fields.offset != null && fields.offset !== 0) ||
        (fields.total_pages != null && ![0, 1].includes(fields.total_pages))) return false;
    for (const total of [fields.total, fields.total_count, fields.total_results]) {
      if (total == null) continue;
      if (total !== count) return false;
      proven = true;
    }
    for (const more of [fields.has_more, fields.has_next_page, fields.hasMore]) {
      if (more == null) continue;
      if (more !== false) return false;
      proven = true;
    }
  }
  return proven;
}

// A precise reference can legitimately miss the primary catalog. A broad
// category, repeated search terms or the mere presence of a number cannot
// establish that intent. The brand must also be in the original query.
function specificProductText(query, brands = []) {
  const words = terms(query);
  if (words.length < 3 || new Set(words).size < 3) return false;
  if (/(?:^|\s)#\d+[a-z]*\b|(?:^|\s)\d+\/\d+(?:\s|$)/i.test(query) ||
      words.some(w => /^(?!spf|pa)[a-z]{1,8}\d{2,}[a-z]*$/i.test(w))) return true;
  return brands.some(brand => {
    const name = terms(brand);
    return name.length && words.length >= name.length + 2 &&
      words.slice(0, name.length).join(' ') === name.join(' ');
  });
}

// Used both before the gateway decides whether a plain product title needs
// clarification, and before a hosted caller considers another source. Never
// reinterpret an earlier decision or a constraint as a successful empty page.
// Callers check seedStatus separately as timeout recovery is source-specific.
// no_match: plainEmptyPage.js, a page that says that nothing was found
const ordinaryDecisions = new Set(['products_returned', 'empty', 'no_candidates', 'no_match']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function eligibleCatalogResponse(value) {
  if (!record(value) || value.success === false || value.ok === false || value.market_assumed ||
      value.error || value.isError || value.clarification ||
      (value.status && !['success', 'ok'].includes(value.status)) ||
      (value.ucp && value.ucp.status !== 'success') ||
      (value.messages != null && (!Array.isArray(value.messages) ||
        value.messages.some(m => !m || m.type !== 'info'))) ||
      (value.safety && (!record(value.safety) || value.safety.contraindications_blocked?.length ||
        value.safety.rules_applied?.length || (value.safety.risk_level && value.safety.risk_level !== 'info')))) return false;
  const m = value.metadata;
  for (const fields of [value, m, m?.route_health, m?.proxy_search_fallback, m?.search_decision]) {
    if (fields == null) continue;
    if (!record(fields) || fields.decision_locked || fields.strict_empty_triggered || fields.strict_empty ||
        fields.strict_empty_reason || fields.clarify_triggered || fields.failure_class || fields.degraded_reason ||
        fields.search_quality_contract_applied || fields.pivot_contract_version || fields.low_quality_nonempty_detected ||
        (fields.final_decision && !ordinaryDecisions.has(fields.final_decision)) ||
        (fields.upstream_status != null && !(Number(fields.upstream_status) >= 200 && Number(fields.upstream_status) < 300))) return false;
  }
  return true;
}

function rankCatalogPage(query, products) {
  if (!generalCatalogEnabled()) return products;
  const ranked = products.map(product => ({ product, rank: exactProductRank(query, product) }));
  return ranked.sort((a, b) => b.rank - a.rank).map(r => r.product);
}

// V2 can carry the public listing for a gated seed independently of a click
// destination. Preserve its host only when it agrees with that exact page.
function seedLookupPage(card) {
  if (!publicSeedLookupEnabled() || card?.source !== 'external_seed' || card.platform !== 'external' ||
      typeof card.canonical_url !== 'string' || card.canonical_url.length > 2048 || !card.merchant_domain) return null;
  try {
    // Reuse the store reader's local host checks. This only parses the URL.
    const url = require('./publicUrlFetch').parsePublicHttpUrl(card.canonical_url);
    if (url.protocol !== 'https:' || url.host !== card.merchant_domain || url.port ||
        /[?#]/.test(card.canonical_url) || url.href !== card.canonical_url ||
        !/^(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+\/?$/.test(url.pathname) ||
        /\/(?:checkout|cart|account|orders?|session|login|token|admin|private)(?:\/|$)/i.test(url.pathname) ||
        !/\/(?:p|products?|item|goods|pd|dp)\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*\/?$/i.test(url.pathname)) return null;
    return url.href;
  } catch { return null; }
}

// A literal category query needs evidence of its subject. Never use
// descriptions (which commonly list unrelated products), or turn a
// rejected page into a definitive catalog miss or a new source grant.
function literalRelevance(query, row) {
  const title = terms(row?.title || row?.name || row?.canonical_title);
  const requested = terms(query);
  if (!title.length || !requested.length) return 0;
  if (exactProductRank(query, row) === 3) return 3;
  const classes = [row.product_type, row.category, row.canonical_category].map(terms);
  const words = new Set([...title, ...terms(row.brand || row.vendor), ...classes.flat()]);
  if (subject.accessoryOnly(requested, title)) return 0;
  if (requested.every(t => words.has(t))) return 2;
  if (title.some(t => /^(?:peels?|peeling|masks?)$/.test(t) && !requested.some(q => subject.same(q,t)))) return 0;
  // Inflections and related subjects provide weak evidence only. Avoid
  // joining fragments of a phrase across fields or borrowing a brand.
  if ([title, ...classes].some(field => subject.subjectMatch(requested, field))) return 1;
  if (classes.some(c => c.length && c.every(t => requested.some(q => subject.same(q,t)) &&
      title.some(w => subject.same(w,t))))) return 1;
  if (optionEvidence.hasOptionRequest(query, { title: row.title || row.name, brand: row.brand }) &&
      Array.isArray(row.variants) && row.variants.length) return 1;
  // Subject alone can be a candidate, never an exact match. For example
  // "wireless headphones" may be titled "Bluetooth Headphones".
  if ([title, ...classes].some(field => field.some(w => subject.same(w, requested.at(-1))))) return 1;
  return 0;
}

// Evaluate once per product, outside the sibling loop. This does not
// expand provider queries, override exact brand constraints or grant access.
function relatedSubject(query, title) {
  return /^[\p{L} -]+$/u.test(query) && subject.subjectMatch(terms(query), terms(title));
}

function finalizeCatalogPage(body, search) {
  if (!Array.isArray(body?.products)) return body;
  const decision = body.metadata?.search_decision;
  const simple = generalCatalogEnabled() && body.metadata?.primary_lane === 'general_catalog' &&
    !body.metadata?.partial && !body.metadata?.incomplete && !body.metadata?.fallback_triggered &&
    generalCatalogSearch(search, false) && eligibleCatalogResponse(body) &&
    !decision?.catalog_match && !seedStatus(body.metadata) &&
    /^[\p{L} -]+$/u.test(search.query) && terms(search.query).length <= 4;
  const rows = body.products;
  let products = rows, weak = false;
  if (simple && rows.length) {
    const scored = rows.map(row => ({ row, score: literalRelevance(search.query, row) }));
    const sorted = scored.filter(x => x.score).sort((a,b) => b.score - a.score);
    products = sorted.map(x => x.row);
    weak = sorted[0]?.score === 1;
  }
  const n = products.length, filtered = n !== rows.length;
  const stale = !n && (body.has_good_match || body.match_confidence > 0 ||
    decision?.final_decision === 'products_returned' || body.final_decision === 'products_returned');
  if (!filtered && !weak && !stale && products.every((p,i) => p === rows[i])) return body;
  const out = { ...body, products };
  if (filtered || weak || stale) {
    out.has_good_match = false;
    out.match_confidence = 0;
    delete out.match_tier;
    if (!body.clarification) delete out.reply;
  }
  if (filtered || stale) {
    // Limit counts to the visible page. Preserve real cursors on a
    // subsequent page rather than implying the catalog is exhausted.
    if (firstCatalogPage(search)) {
      const more = body.next_cursor || body.next_page_token || body.pagination?.next_cursor ||
        body.pagination?.cursor || body.pagination?.next_page_token ||
        (rows.length > 0 && body.total > rows.length && (body.has_more || body.pagination?.has_more));
      if (more) delete out.total;
      else out.total = n;
      if (body.pagination) {
        const { total_count, total_pages, ...rest } = body.pagination;
        out.pagination = more ? rest : { ...rest, total_count: n, total_pages: n ? 1 : 0, has_more: false };
      }
      if ('has_more' in out && !more) out.has_more = false;
    }
    // Emptied by our own filters after the decision: the search did complete. `partial` would tell the agent it did not.
    out.metadata = { ...body.metadata, ...(n || rows.length ? { partial: true } : { rows_withheld: true }) };
    if (!n && out.final_decision === 'products_returned') out.final_decision = 'no_candidates';
    if (!n && decision?.final_decision === 'products_returned') {
      out.metadata.search_decision = { ...decision, final_decision: 'no_candidates' };
      delete out.metadata.search_decision.catalog_match;
    }
  }
  return out;
}

module.exports = {
  possibleOptionSuffix, isColorRole: text => colorRole.test(text),
  finalizeCatalogPage, literalRelevance, relatedSubject, terms,
  generalCatalogEnabled, publicSeedLookupEnabled, seedTimedOut, seedStatus, emptySeedFailure, emptyTimedOutSearch, generalCatalogSearch,
  productSearchText, firstCatalogPage, completeCatalogPage, eligibleCatalogRow, catalogDecision, strongCatalogMatch, needsNoQueryExpansion, conflictingVariantOptions, matchesSizeSuffix, otherFormatOnly, relatedFormatCandidate, specificProductText, eligibleCatalogResponse, exactProductRank, rankCatalogPage, seedLookupPage,
};

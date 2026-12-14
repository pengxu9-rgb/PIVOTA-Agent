'use strict';

// What of a product's `seed_data` may leave the invoke route.
//
// WHY. buildExternalSeedProduct attaches the stored external-seed blob to every product it builds
// (`seed_data: runtimeSeedData`), and buildApprovedRuntimeSeedData only deletes a fixed list of keys from
// it. Everything else the backend keeps in seed_data -- price-read bookkeeping, refresh state, review
// aggregates, authority sources, recall internals, canonicalised variant pricing and inventory -- rides on
// the product. In-process readers need it (pdpBuilder, RecommendationEngine, the relationship graph, ...),
// so it cannot be stripped at build time. But several invoke exits serialize the product whole:
// get_discovery_feed's default 'full' detail, find_products_multi's discovery bridge and its creator
// human-apparel lane, and anything else that returns a built product before an allowlist projection.
//
// WHAT. An ALLOWLIST, not a denylist: a key added to seed_data later is dropped here unless someone adds it
// below on purpose. The kept fields are exactly the ones a known consumer reads off an invoke response:
//   - agent-ui (src/lib/api.ts, src/features/pdp/adapter/mapToPdpPayload.ts): image fallbacks from
//     seed_data and seed_data.snapshot (image_url / imageUrl / image / images / image_urls);
//   - agent-ui (src/lib/productCardPresentation.ts): derived.recall.retrieval_summary and
//     snapshot.description as card-text fallbacks, snapshot.variants[0].option_name for the variant badge;
//   - checkoutHandoffResolver.deriveWarmHandoffVariantGid: a client may echo a product back as the handoff
//     descriptor, and the warm-handoff lane reads variant ids + stock from descriptor.seed_data
//     (shopifyVariantResolver.resolveVariantFromSeed: variants / snapshot.variants).
// Nothing else on the invoke surface reads seed_data from a response (checked: agent-ui, creator-ui,
// aurora-chatbox, glow-agent, agents-portal, marketing, the backend's gateway callers, and the gateway's own
// loopback callers -- those all read seed_data from DB rows in-process, which this module never touches).
//
// VALUES are cut too, the same rule as the backend's detail-route twin (pivota-backend
// services/seed_data_egress_projection.py, project_seed_data): an image is a non-empty URL string, or an
// object cut to its string URL keys; snapshot.description and retrieval_summary are strings; variant fields
// are scalars. So an allowlisted KEY cannot carry an internal object through.
//
// When nothing allowlisted is present the key is dropped entirely rather than sent as `{}`.

const SEED_IMAGE_FIELDS = Object.freeze(['image_url', 'imageUrl', 'image', 'images', 'image_urls']);
const SEED_IMAGE_OBJECT_URL_FIELDS = Object.freeze(['url', 'image_url', 'imageUrl', 'src']);
const SEED_SNAPSHOT_TEXT_FIELDS = Object.freeze(['description']);
const SEED_VARIANT_FIELDS = Object.freeze([
  'variant_id',
  'variant_gid',
  'selected_variant_id',
  'id',
  'sku',
  'option_name',
  'stock',
  'availability',
  'availability_status',
]);


function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function text(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function scalar(value) {
  if (typeof value === 'string') return text(value);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return undefined;
}

function imageItem(value) {
  if (typeof value === 'string') return text(value);
  if (!isPlainObject(value)) return undefined;
  const kept = {};
  for (const field of SEED_IMAGE_OBJECT_URL_FIELDS) {
    const url = text(value[field]);
    if (url !== undefined) kept[field] = url;
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}

function imageValue(value) {
  if (!Array.isArray(value)) return imageItem(value);
  const items = value.map(imageItem).filter((item) => item !== undefined);
  return items.length > 0 ? items : undefined;
}

// Copy each listed field whose value survives `cut` (a value it returns undefined for is left out).
function pickCut(source, fields, cut, out = {}) {
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(source, field)) continue;
    const kept = cut(source[field]);
    if (kept !== undefined) out[field] = kept;
  }
  return out;
}

function projectSeedVariants(variants) {
  if (!Array.isArray(variants)) return undefined;
  const projected = [];
  for (const variant of variants) {
    if (!isPlainObject(variant)) continue;
    const kept = pickCut(variant, SEED_VARIANT_FIELDS, scalar);
    if (Object.keys(kept).length > 0) projected.push(kept);
  }
  return projected.length > 0 ? projected : undefined;
}

// One seed_data value -> its allowlisted projection, or undefined when nothing allowlisted is present.
// A seed_data that is not a plain object (a JSON string, an array) projects to undefined, so the key is
// dropped: it is never passed through whole. The same holds for a snapshot stored as JSON text.
function projectSeedData(seedData) {
  if (!isPlainObject(seedData)) return undefined;
  const out = pickCut(seedData, SEED_IMAGE_FIELDS, imageValue);

  const variants = projectSeedVariants(seedData.variants);
  if (variants) out.variants = variants;

  if (isPlainObject(seedData.snapshot)) {
    const snapshot = pickCut(seedData.snapshot, SEED_IMAGE_FIELDS, imageValue);
    pickCut(seedData.snapshot, SEED_SNAPSHOT_TEXT_FIELDS, text, snapshot);
    const snapshotVariants = projectSeedVariants(seedData.snapshot.variants);
    if (snapshotVariants) snapshot.variants = snapshotVariants;
    if (Object.keys(snapshot).length > 0) out.snapshot = snapshot;
  }

  const recall = isPlainObject(seedData.derived) && isPlainObject(seedData.derived.recall)
    ? seedData.derived.recall
    : null;
  const summary = recall ? text(recall.retrieval_summary) : undefined;
  if (summary !== undefined) out.derived = { recall: { retrieval_summary: summary } };

  return Object.keys(out).length > 0 ? out : undefined;
}

// What JSON.stringify writes as a value of its own rather than by walking own enumerable keys. A Date or a
// Buffer has its own toJSON; a typed array or a DataView is written from its indices. None can hold a key.
function isSerializedLeaf(value) {
  return value instanceof Date || ArrayBuffer.isView(value) || value instanceof ArrayBuffer;
}

// Walk a response body and replace every `seed_data` value, at any depth, with its projection.
//
// FAIL CLOSED. This is the anti-leak rule, so the walk follows what the SERIALIZER writes, not a guess at it:
//   - NO DEPTH BOUND. A bound that passed the subtree below it through unchanged let a seed_data down there
//     leave whole. A cycle guard takes its place (below). A body deep enough to exhaust the stack throws, and
//     projectSeedDataFailClosed then projects it through the serializer itself.
//   - EVERY OBJECT the serializer would walk is walked, not only plain ones. res.json writes a class
//     instance's own enumerable keys, so a seed_data on a class-instance product or wrapper would otherwise
//     leave whole. An object with a toJSON method is written as what toJSON returns, so THAT is what is
//     walked. Only Date / typed arrays / ArrayBuffer (isSerializedLeaf) are left alone.
//   - A seed_data VALUE that is not a plain object is dropped (projectSeedData), never passed through.
//
// CYCLES AND SHARED REFERENCES. A WeakMap remembers what each object became, so an object shared by two
// products is projected once and both get the same projection. A body cannot be cyclic once serialised,
// but cached objects can be: on a back-reference the walk returns the object as it is, and the serializer
// then refuses the cyclic body as it always did. Nothing is sent from a cycle, so nothing leaks from one.
//
// COPY-ON-WRITE: response bodies are often shared objects (feed and search caches hand out the same
// product objects to later requests), so the input is never mutated, and a subtree with no seed_data in it
// is returned as the SAME reference. A body with no seed_data anywhere therefore comes back as the very
// object that went in. A subtree that does change is rebuilt as a plain object or array, which serialises
// exactly as the original did minus the projected seed_data (JSON keeps no prototype).
function projectSeedDataDeep(value, seen = new WeakMap(), key = '') {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  seen.set(value, value);
  const result = projectObject(value, seen, key);
  seen.set(value, result);
  return result;
}

function projectObject(value, seen, key) {
  if (Array.isArray(value)) {
    let copy = null;
    for (let i = 0; i < value.length; i += 1) {
      const next = projectSeedDataDeep(value[i], seen, String(i));
      if (next !== value[i]) {
        if (!copy) copy = value.slice();
        copy[i] = next;
      }
    }
    return copy || value;
  }
  if (isSerializedLeaf(value)) return value;
  if (typeof value.toJSON === 'function') {
    // The serializer writes what toJSON returns, so the projection is taken of that.
    const serialized = value.toJSON(key);
    const next = projectSeedDataDeep(serialized, seen, key);
    return next === serialized ? value : next;
  }

  let copy = null;
  for (const field of Object.keys(value)) {
    const current = value[field];
    if (field === 'seed_data') {
      const next = projectSeedData(current);
      if (!copy) copy = { ...value };
      // A missing projection drops the key; even an already-empty seed_data is rewritten so the
      // contract "seed_data on the wire is allowlisted" has no exceptions.
      if (next === undefined) delete copy[field];
      else copy[field] = next;
      continue;
    }
    const next = projectSeedDataDeep(current, seen, field);
    if (next === current) continue;
    if (!copy) copy = { ...value };
    copy[field] = next;
  }
  return copy || value;
}

// The same rule applied BY the serializer: a JSON.stringify replacer sees every key at every depth exactly as
// res.json will write it (after toJSON, through class instances, at any depth the serializer can reach).
// Slower (a full serialise + parse), so it is the fallback, not the path.
function projectSeedDataBySerializer(body) {
  if (body === undefined) return body;
  return JSON.parse(
    JSON.stringify(body, (field, value) => (field === 'seed_data' ? projectSeedData(value) : value)),
  );
}

const EGRESS_PROJECTION_FAILED_BODY = Object.freeze({
  error: 'EGRESS_PROJECTION_FAILED',
  message: 'The response could not be completed.',
});

// THE ENTRY POINT the invoke egress door calls. It never throws, and it never returns an unprojected body:
//   1. the walk (copy-on-write, identity when there is no seed_data);
//   2. if the walk throws (a stack-exhausting body, a throwing getter, a throwing toJSON), the serializer
//      pass above;
//   3. if that throws too, the body cannot be serialised at all (a cycle, a BigInt, the same throwing
//      getter), so res.json would have failed on the original body as well: a fixed error body is sent
//      instead of the original.
// This matters because the door, by design, sends the UNPROJECTED body when a projector throws (an outage
// is worse than a leak for its other policies). For seed_data a throw must not become a leak, so no throw
// leaves this function. `onFallback(stage, err)` is told when steps 2 or 3 are taken.
function projectSeedDataFailClosed(body, onFallback = null) {
  const report = (stage, err) => {
    try {
      if (typeof onFallback === 'function') onFallback(stage, err);
    } catch (_) {
      // a report must never decide what is sent
    }
  };
  try {
    return projectSeedDataDeep(body);
  } catch (walkErr) {
    report('serializer', walkErr);
  }
  try {
    return projectSeedDataBySerializer(body);
  } catch (serializeErr) {
    report('error_body', serializeErr);
  }
  return { ...EGRESS_PROJECTION_FAILED_BODY };
}

module.exports = {
  EGRESS_PROJECTION_FAILED_BODY,
  projectSeedData,
  projectSeedDataBySerializer,
  projectSeedDataDeep,
  projectSeedDataFailClosed,
  SEED_IMAGE_FIELDS,
  SEED_IMAGE_OBJECT_URL_FIELDS,
  SEED_SNAPSHOT_TEXT_FIELDS,
  SEED_VARIANT_FIELDS,
};

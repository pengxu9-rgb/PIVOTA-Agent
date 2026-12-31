'use strict';

// Exact cosine reference for bounded local catalog shards. Never choose a
// seller, infer compatibility, or return an offer from the vector index.
// Supply a frozen catalog snapshot and the identical local model revision
// at query time. Keep one index per authorized visibility scope and market.
function createCatalogVectorIndex({market, currency, revision, keys, vectors, dimensions, encode}) {
  if (typeof encode !== 'function' || !Array.isArray(keys) || keys.length < 1 || keys.length > 20000 ||
      typeof revision !== 'string' || !revision || !/^[A-Z]{2}$/.test(market) || !/^[A-Z]{3}$/.test(currency) ||
      !Number.isInteger(dimensions) || dimensions < 2 || dimensions > 2048 ||
      !(vectors instanceof Float32Array) || vectors.length !== keys.length*dimensions ||
      keys.some(k => typeof k !== 'string' || !/^[a-z0-9][a-z0-9:_.-]{0,254}$/iu.test(k)) ||
      new Set(keys).size !== keys.length) throw new TypeError('invalid catalog shard');
  const ids = keys.slice();
  const data = new Float32Array(vectors);
  function unit(x, offset) {
    let s = 0;
    for (let j=0; j<dimensions; j++) s += x[offset+j] ** 2;
    return Math.abs(s-1) < 1e-4;
  }
  for (let i=0;i<ids.length;i++) if (!unit(data,i*dimensions)) throw new TypeError('expected normalized embeddings');
  return function semanticCatalogCandidates(text, scope) {
    // Called only after the reader's local privacy, intent and market checks.
    if (typeof text !== 'string' || !text.trim() || text.length>256 ||
        scope?.market !== market || scope?.currency !== currency ||
        !Number.isInteger(scope.limit) || scope.limit<1 || scope.limit>20) return [];
    let response;
    try { response=encode(text); } catch {return [];}
    const query=response?.vector;
    if (response?.revision!==revision || !(query instanceof Float32Array) ||
        query.length!==dimensions || !unit(query,0)) return [];
    const out=[];
    for (let i=0;i<ids.length;i++) {
      let dot=0;
      for (let j=0, k=i*dimensions;j<dimensions;j++) dot+=data[k+j]*query[j];
      const score=Math.min(1,Math.max(-1,dot));
      if (out.length===scope.limit && score<out[out.length-1].score) continue;
      const item={product_key:ids[i],score};
      let at=out.length;
      while (at && (score>out[at-1].score ||
             (score===out[at-1].score && ids[i]<out[at-1].product_key))) at--;
      out.splice(at,0,item);
      if (out.length>scope.limit) out.pop();
    }
    return out;
  };
}
module.exports = {createCatalogVectorIndex};

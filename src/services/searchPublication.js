'use strict';

// The SQL queue and index are separate commit domains. Read exact versions,
// then condition every write on the prior document. Keep retired IDs as small
// non-public documents so a delayed create cannot resurrect a former group.
const axios = require('axios');

function requireComplete(condition) {
  if (!condition) throw new Error('Search publication incomplete or concurrent modification');
}

const validVersion = (row) => Number.isSafeInteger(row._seq_no) && row._seq_no >= 0
  && Number.isSafeInteger(row._primary_term) && row._primary_term > 0;

async function publishDocuments({
  docs, priorDocumentIds, sourceRefs, config, httpClient = axios, verifyOwner,
}) {
  const index = config.index_name;
  const headers = config.api_key ? { Authorization: `ApiKey ${config.api_key}` } : {};
  const url = `${config.base_url}/${encodeURIComponent(index)}`;
  const post = async (path, body, type) => {
    // Don't propagate axios request config, source data or credentials to job logs.
    const response = await httpClient.post(url + path, body, {
      timeout: 8000, maxRedirects: 0, headers: { ...headers, 'Content-Type': type },
    }).catch(() => { throw new Error('Search publication transport failed'); });
    requireComplete(response?.status === 200 && !response.data?.error);
    return response.data;
  };
  requireComplete(Array.isArray(docs) && docs.length > 0);
  const next = new Map();
  const pending = new Set(sourceRefs);
  for (const doc of docs) {
    requireComplete(typeof doc.doc_id === 'string' && doc.doc_id.startsWith('sellable:')
      && !next.has(doc.doc_id) && doc.publish_state === 'public'
      && Array.isArray(doc.source_refs) && doc.source_refs.length);
    for (const ref of doc.source_refs) requireComplete(pending.delete(ref));
    next.set(doc.doc_id, doc);
  }
  requireComplete(!pending.size);
  const retired = priorDocumentIds.filter(id => !next.has(id));
  const ids = [...next.keys(), ...retired];
  const records = await post('/_mget?_source_includes=doc_id,source_refs,publish_state', { ids }, 'application/json');
  requireComplete(!records?.errors && Array.isArray(records?.docs) && records.docs.length === ids.length);
  const versions = new Map();
  const allowed = new Set(sourceRefs);
  for (const [i, row] of records.docs.entries()) {
    const id = ids[i];
    requireComplete(row && !row.error && row._id === id && row._index === index && typeof row.found === 'boolean');
    if (row.found) {
      const previous = row._source;
      requireComplete(validVersion(row) && previous?.doc_id === id && Array.isArray(previous.source_refs)
        && (previous.publish_state === 'retired' ? !previous.source_refs.length : previous.source_refs.length)
        && new Set(previous.source_refs).size === previous.source_refs.length
        && previous.source_refs.every(ref => allowed.has(ref)));
    }
    versions.set(id, row);
  }

  async function write(batch) {
    if (!batch.length) return;
    const operations = batch.map(doc => {
      const prior = versions.get(doc.doc_id);
      const action = prior.found ? 'index' : 'create';
      const metadata = { _id: doc.doc_id, ...(prior.found
        ? { if_seq_no: prior._seq_no, if_primary_term: prior._primary_term } : {}) };
      return { action, doc, line: JSON.stringify({ [action]: metadata }) };
    });
    const body = operations.map(op => op.line + '\n' + JSON.stringify(op.doc) + '\n').join('');
    requireComplete(Buffer.byteLength(body) <= 8 * 1024 * 1024);
    await verifyOwner();
    const result = await post('/_bulk?refresh=true', body, 'application/x-ndjson');
    requireComplete(result?.errors === false && Array.isArray(result.items)
      && result.items.length === operations.length);
    for (const [i, operation] of operations.entries()) {
      const receipt = result.items[i];
      const row = receipt?.[operation.action];
      const prior = versions.get(operation.doc.doc_id);
      requireComplete(row && Object.keys(receipt).length === 1 && !row.error
        && row._index === index && row._id === operation.doc.doc_id
        && row.status === (operation.action === 'create' ? 201 : 200)
        && row.result === (operation.action === 'create' ? 'created' : 'updated')
        && validVersion(row) && (!prior.found || (row._seq_no > prior._seq_no && row._primary_term >= prior._primary_term))
        && row._shards?.failed === 0 && Number.isSafeInteger(row._shards.successful) && row._shards.successful > 0);
    }
  }

  // A partly failed replacement batch must never retire previous documents.
  await write(docs);
  await write(retired.map(doc_id => ({ doc_id, publish_state: 'retired', source_refs: [] })));
  return { source: 'opensearch_compatible', indexed: docs.length, retired: retired.length };
}

module.exports = { publishDocuments };

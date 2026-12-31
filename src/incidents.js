const crypto = require('crypto');
const { db } = require('./db');

const OPERATION = 'POST:/incidents';
const TTL_HOURS = 24;

function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }

  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')}}`;
  }

  return JSON.stringify(value);
}

function hashRequest(body) {
  return crypto
    .createHash('sha256')
    .update(stableStringify(body))
    .digest('hex');
}

async function createIncident(req, res) {
  const key = req.get('Idempotency-Key');

  if (!key || !key.trim()) {
    return res.status(400).json({ error: 'idempotency_key_required' });
  }

  const { title, severity, serviceId } = req.body || {};

  if (!title || !severity || !serviceId) {
    return res.status(400).json({ error: 'invalid_request' });
  }

  if (!['P1', 'P2', 'P3', 'P4'].includes(severity)) {
    return res.status(400).json({ error: 'invalid_request' });
  }

  const tenantId = req.user.tenantId;
  const requestHash = hashRequest(req.body);

  const result = await db.tx(async t => {
    // Remove expired record so its key can be reused.
    await t.none(
      `DELETE FROM idempotency_keys
       WHERE tenant_id = $1
         AND operation = $2
         AND key = $3
         AND expires_at <= now()`,
      [tenantId, OPERATION, key]
    );

    // Claim the key. The unique constraint handles concurrent requests.
    const claimed = await t.oneOrNone(
      `INSERT INTO idempotency_keys
         (tenant_id, operation, key, request_hash, state, expires_at)
       VALUES ($1, $2, $3, $4, 'processing', now() + interval '24 hours')
       ON CONFLICT (tenant_id, operation, key) DO NOTHING
       RETURNING id`,
      [tenantId, OPERATION, key, requestHash]
    );

    if (!claimed) {
      const existing = await t.one(
        `SELECT request_hash, state, response_status, response_body
         FROM idempotency_keys
         WHERE tenant_id = $1 AND operation = $2 AND key = $3`,
        [tenantId, OPERATION, key]
      );

      if (existing.request_hash !== requestHash) {
        return {
          status: 409,
          body: { error: 'idempotency_key_conflict' }
        };
      }

      if (existing.state === 'processing') {
        return {
          status: 409,
          body: { error: 'operation_in_progress' }
        };
      }

      if (existing.state === 'failed') {
        return {
          status: 409,
          body: { error: 'prior_operation_failed' }
        };
      }

      return {
        status: existing.response_status,
        body: existing.response_body,
        replayed: true
      };
    }

    const incident = await t.one(
      `INSERT INTO incidents
         (tenant_id, service_id, title, severity)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [tenantId, serviceId, title, severity]
    );

    // Durable paging job: committed together with the incident.
    await t.none(
      `INSERT INTO paging_jobs (tenant_id, incident_id, payload)
       VALUES ($1, $2, $3)`,
      [tenantId, incident.id, {
        incidentId: incident.id,
        tenantId,
        serviceId
      }]
    );

    await t.none(
      `UPDATE idempotency_keys
       SET state = 'completed',
           response_status = 201,
           response_body = $4
       WHERE tenant_id = $1 AND operation = $2 AND key = $3`,
      [tenantId, OPERATION, key, incident]
    );

    return {
      status: 201,
      body: incident,
      replayed: false
    };
  });

  if (result.replayed) {
    res.set('Idempotent-Replayed', 'true');
  }

  return res.status(result.status).json(result.body);
}

module.exports = { createIncident, hashRequest };
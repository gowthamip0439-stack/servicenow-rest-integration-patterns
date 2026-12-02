'use strict';

/**
 * HR worker -> sys_user transform.
 *
 * Equivalent of a ServiceNow Transform Map with coalesce on employee_number
 * plus an onBefore script: validate, normalise, and either map or skip with a reason.
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normaliseEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function normalisePhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return digits ? `+${digits}` : '';
}

/**
 * @param {object} worker  record from the HR system (synthetic shape)
 * @returns {{ ok: true, user: object } | { ok: false, reason: string, source: object }}
 */
function transformWorker(worker) {
  if (!worker || typeof worker !== 'object') return { ok: false, reason: 'not an object', source: worker };
  const id = String(worker.worker_id || '').trim();
  if (!id) return { ok: false, reason: 'missing worker_id (coalesce field)', source: worker };

  const email = normaliseEmail(worker.work_email);
  if (!EMAIL_RE.test(email)) return { ok: false, reason: `invalid work_email "${worker.work_email}"`, source: worker };

  if (!worker.legal_name || !worker.legal_name.first || !worker.legal_name.last) {
    return { ok: false, reason: 'missing legal first/last name', source: worker };
  }

  const status = String(worker.employment_status || '').toLowerCase();
  if (!['active', 'leave', 'terminated'].includes(status)) {
    return { ok: false, reason: `unknown employment_status "${worker.employment_status}"`, source: worker };
  }

  return {
    ok: true,
    user: {
      employee_number: id,
      user_name: email.split('@')[0],
      first_name: worker.preferred_name?.first?.trim() || worker.legal_name.first.trim(),
      last_name: worker.legal_name.last.trim(),
      email,
      phone: normalisePhone(worker.work_phone),
      title: (worker.job_title || '').trim(),
      department: (worker.department || '').trim(),
      location: (worker.location_code || '').trim(),
      manager_employee_number: worker.manager_id ? String(worker.manager_id).trim() : '',
      active: status !== 'terminated',
    },
  };
}

function transformAll(workers) {
  const users = [];
  const skipped = [];
  for (const w of workers) {
    const r = transformWorker(w);
    if (r.ok) users.push(r.user);
    else skipped.push({ worker_id: w && w.worker_id, reason: r.reason });
  }
  // Manager references must resolve to someone in the same feed or already in the target.
  return { users, skipped };
}

module.exports = { transformWorker, transformAll, normaliseEmail, normalisePhone };

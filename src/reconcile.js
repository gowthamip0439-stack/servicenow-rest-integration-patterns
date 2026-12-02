'use strict';

/**
 * Compare incoming users (from the HR feed) with existing sys_user records
 * and produce an idempotent change plan. Running the same feed twice produces
 * an empty plan the second time.
 */

const SYNC_FIELDS = ['first_name', 'last_name', 'email', 'phone', 'title', 'department', 'location', 'manager_employee_number', 'active'];

function diffFields(existing, incoming) {
  const changes = {};
  for (const f of SYNC_FIELDS) {
    const a = existing[f] ?? '';
    const b = incoming[f] ?? '';
    if (a !== b) changes[f] = { from: a, to: b };
  }
  return changes;
}

/**
 * @param {object[]} incoming  transformed users (coalesce key: employee_number)
 * @param {object[]} existing  current sys_user rows managed by this integration
 * @param {object} [opts]
 * @param {boolean} [opts.deactivateMissing=true] deactivate users that disappeared from a full feed
 */
function reconcile(incoming, existing, opts = {}) {
  const deactivateMissing = opts.deactivateMissing !== false;
  const byId = new Map(existing.map((u) => [u.employee_number, u]));
  const seen = new Set();
  const plan = { create: [], update: [], deactivate: [], unchanged: 0, warnings: [] };

  const knownIds = new Set([...existing.map((u) => u.employee_number), ...incoming.map((u) => u.employee_number)]);

  for (const user of incoming) {
    if (seen.has(user.employee_number)) {
      plan.warnings.push(`duplicate employee_number ${user.employee_number} in feed; later record ignored`);
      continue;
    }
    seen.add(user.employee_number);

    if (user.manager_employee_number && !knownIds.has(user.manager_employee_number)) {
      plan.warnings.push(`manager ${user.manager_employee_number} for ${user.employee_number} not found; manager left blank`);
      user.manager_employee_number = '';
    }

    const current = byId.get(user.employee_number);
    if (!current) {
      plan.create.push(user);
      continue;
    }
    const changes = diffFields(current, user);
    if (Object.keys(changes).length) plan.update.push({ employee_number: user.employee_number, changes });
    else plan.unchanged++;
  }

  if (deactivateMissing) {
    for (const u of existing) {
      if (!seen.has(u.employee_number) && u.active) plan.deactivate.push(u.employee_number);
    }
  }
  return plan;
}

module.exports = { reconcile, diffFields, SYNC_FIELDS };

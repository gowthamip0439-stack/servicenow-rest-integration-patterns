/**
 * Script Include: HRUserSync  (scoped app: x_demo_hr_sync)
 *
 * Applies the change plan produced by the transform + reconcile logic
 * (src/transform.js and src/reconcile.js, copied into Script Include HRSyncLogic).
 *
 * Outbound call uses a REST Message record ("HR Workers API") whose
 * authentication is an OAuth 2.0 / Basic Auth profile stored in ServiceNow,
 * so no credential ever appears in script.
 *
 * Scheduled job:
 *   new x_demo_hr_sync.HRUserSync({ dryRun: false }).run();
 */
var HRUserSync = Class.create();
HRUserSync.prototype = {
  MAX_RETRIES: 3,

  initialize: function (options) {
    this.options = options || {};
    this.dryRun = this.options.dryRun !== false;
    this.logic = new x_demo_hr_sync.HRSyncLogic();
  },

  run: function () {
    var workers = this._fetchAllWorkers();
    var transformed = this.logic.transformAll(workers);
    var plan = this.logic.reconcile(transformed.users, this._existingUsers());
    gs.info('[HRUserSync] fetched={0} skipped={1} create={2} update={3} deactivate={4} dryRun={5}',
      workers.length, transformed.skipped.length, plan.create.length, plan.update.length,
      plan.deactivate.length, this.dryRun);
    if (!this.dryRun) this._apply(plan);
    return plan;
  },

  _fetchAllWorkers: function () {
    var items = [];
    var cursor = '';
    do {
      var body = this._callWithRetry(cursor);
      items = items.concat(body.items || []);
      cursor = body.next_cursor || '';
    } while (cursor);
    return items;
  },

  _callWithRetry: function (cursor) {
    for (var attempt = 0; attempt <= this.MAX_RETRIES; attempt++) {
      var rm = new sn_ws.RESTMessageV2('x_demo_hr_sync.HR Workers API', 'list');
      rm.setStringParameterNoEscape('limit', '100');
      rm.setStringParameterNoEscape('cursor', cursor);
      rm.setHttpTimeout(10000);
      var resp = rm.execute();
      var status = resp.getStatusCode();
      if (status >= 200 && status < 300) return JSON.parse(resp.getBody());
      var retryable = [408, 429, 500, 502, 503, 504].indexOf(status) > -1 || resp.haveError();
      gs.warn('[HRUserSync] HTTP {0} on attempt {1}: {2}', status, attempt, resp.getErrorMessage());
      if (!retryable || attempt === this.MAX_RETRIES) break;
      gs.sleep(Math.min(5000, 200 * Math.pow(2, attempt))); // scoped alternative: schedule a retry event
    }
    throw new Error('HR Workers API call failed after retries');
  },

  _existingUsers: function () {
    var out = [];
    var gr = new GlideRecord('sys_user');
    gr.addQuery('source', 'hr_sync'); // only users this integration owns
    gr.query();
    while (gr.next()) {
      out.push({
        employee_number: gr.getValue('employee_number'),
        first_name: gr.getValue('first_name') || '',
        last_name: gr.getValue('last_name') || '',
        email: gr.getValue('email') || '',
        phone: gr.getValue('phone') || '',
        title: gr.getValue('title') || '',
        department: gr.getDisplayValue('department') || '',
        location: gr.getDisplayValue('location') || '',
        manager_employee_number: gr.manager.employee_number + '',
        active: gr.getValue('active') === '1',
      });
    }
    return out;
  },

  _apply: function (plan) {
    // Production version stages rows into an Import Set table so the Transform Map,
    // coalesce, and transform history remain auditable; shown inline here for brevity.
    var i;
    for (i = 0; i < plan.create.length; i++) this._upsert(plan.create[i]);
    for (i = 0; i < plan.update.length; i++) this._update(plan.update[i]);
    for (i = 0; i < plan.deactivate.length; i++) this._deactivate(plan.deactivate[i]);
  },

  _upsert: function (u) {
    var gr = new GlideRecord('sys_user');
    gr.initialize();
    gr.setValue('employee_number', u.employee_number);
    gr.setValue('user_name', u.user_name);
    gr.setValue('first_name', u.first_name);
    gr.setValue('last_name', u.last_name);
    gr.setValue('email', u.email);
    gr.setValue('phone', u.phone);
    gr.setValue('title', u.title);
    gr.setValue('source', 'hr_sync');
    gr.insert();
  },

  _update: function (change) {
    var gr = new GlideRecord('sys_user');
    if (!gr.get('employee_number', change.employee_number)) return;
    for (var field in change.changes) {
      if (field === 'manager_employee_number' || field === 'department' || field === 'location') continue; // reference fields resolved separately
      gr.setValue(field, change.changes[field].to);
    }
    gr.update();
  },

  _deactivate: function (employeeNumber) {
    var gr = new GlideRecord('sys_user');
    if (gr.get('employee_number', employeeNumber)) {
      gr.setValue('active', false);
      gr.setValue('locked_out', true);
      gr.update();
    }
  },

  type: 'HRUserSync',
};

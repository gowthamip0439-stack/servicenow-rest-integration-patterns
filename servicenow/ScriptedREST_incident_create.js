/**
 * Scripted REST API: x_demo_hr_sync / Monitoring Events
 * Resource: POST /api/x_demo_hr_sync/events/incident
 *
 * Inbound pattern for a monitoring tool that opens incidents.
 *  - Requires an authenticated integration user with a narrow role (x_demo_hr_sync.event_writer).
 *  - Validates the payload and returns 400 with field-level errors.
 *  - Deduplicates on the source event id (correlation_id), so retries do not create duplicates.
 */
(function process(/*RESTAPIRequest*/ request, /*RESTAPIResponse*/ response) {
  var body = request.body && request.body.data;
  var errors = [];

  if (!body) errors.push('request body is required');
  else {
    if (!body.event_id) errors.push('event_id is required');
    if (!body.short_description || body.short_description.length > 160) errors.push('short_description is required (max 160 chars)');
    if (['1', '2', '3', '4', '5'].indexOf(String(body.severity)) === -1) errors.push('severity must be 1-5');
  }
  if (errors.length) {
    response.setStatus(400);
    response.setBody({ errors: errors });
    return;
  }

  // Idempotency: an existing open incident with the same correlation_id is updated, not duplicated.
  var inc = new GlideRecord('incident');
  inc.addQuery('correlation_id', body.event_id);
  inc.addActiveQuery();
  inc.query();
  var created = false;
  if (!inc.next()) {
    inc.initialize();
    inc.setValue('correlation_id', body.event_id);
    inc.setValue('contact_type', 'monitoring');
    created = true;
  }
  inc.setValue('short_description', body.short_description);
  inc.setValue('impact', Math.min(3, Number(body.severity)));
  inc.setValue('urgency', Math.min(3, Number(body.severity)));
  if (body.ci_name) {
    var ci = new GlideRecord('cmdb_ci');
    if (ci.get('name', body.ci_name)) inc.setValue('cmdb_ci', ci.getUniqueValue());
  }
  var sysId = created ? inc.insert() : (inc.update(), inc.getUniqueValue());

  response.setStatus(created ? 201 : 200);
  response.setBody({ sys_id: sysId, number: inc.getValue('number'), created: created });
})(request, response);

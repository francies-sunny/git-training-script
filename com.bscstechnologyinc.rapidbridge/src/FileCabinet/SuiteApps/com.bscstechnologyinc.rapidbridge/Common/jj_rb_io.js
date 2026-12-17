/**
 * @NApiVersion 2.1
 * @NModuleScope SameAccount
 *
 * jj_rb_io — the log writer and the HTTP client.
 *
 * The two halves live in one file because EVERY HTTP call produces EXACTLY ONE
 * Sync Log record (§12.1). Keeping them together makes that invariant provable
 * by reading a single file instead of trusting two to agree.
 *
 * This is the ONLY file that calls N/https, and the ONLY file that writes
 * customrecord_jj_rb_sync_log.
 *
 * ══ WHEN A ROW IS CREATED, AND WHEN IT IS NOT ═══════════════════════════════
 *
 * FOUR ADMISSIBLE REASONS — C.LOG_REASON:
 *
 *   CALL    an API call was made, or was about to be and was suppressed
 *           (kill switch, dry run, environment gate)
 *   ERROR   something failed, expected or not
 *   ACTION  a person must do something before this can proceed
 *   NOTICE  something must be said that the NetSuite record cannot carry —
 *           in practice, the record is gone and there is nothing to stamp
 *
 * ROUTINE PROCESSING WRITES NOTHING. No change, feature disabled, not
 * eligible, nothing to do: those are stamped on the RECORD's own Last Sync Try
 * fields by `stampTry`, which creates no row at all. An account saving two
 * thousand items a day must not produce two thousand rows saying nothing
 * happened — the rows that matter drown in them.
 *
 * ONLY FOUR FUNCTIONS CREATE A ROW. Everything else in this file writes to one
 * that already exists:
 *
 *   openCall       CALL    — one row per HTTP call, opened before it goes out
 *   openDeferred   ACTION  — real work, unsent, still owed. Always OPEN, and it
 *                            JOINS an existing open work item rather than
 *                            minting a second one for the same subject
 *   recordInbound  CALL/ERROR — the Middleware called us. A clean READ writes
 *                            nothing; see jj_rl_rb_read.js rule 2
 *   recordNoCall   NOTICE  — no call, no record left to stamp. The only writer
 *                            that can REFUSE: it enforces the rule above and
 *                            returns null for a row that would be routine
 *
 * Master Data Developer Guide v3.4 §7.6, §12, §20.2.
 */
define(['N/https', 'N/record', 'N/search', 'N/runtime', './jj_rb_core'],
  (https, record, search, runtime, core) => {

    const { C, util, lists, config } = core;

    const ENV = Object.freeze({
      PRODUCTION: runtime.EnvType.PRODUCTION,
      SANDBOX: runtime.EnvType.SANDBOX,
      BETA: runtime.EnvType.BETA
    });

    // ═══════════════════════════════════════════════════════════════════════════
    // The execution-environment gate — §20.2
    // ═══════════════════════════════════════════════════════════════════════════

    /**
     * May this environment call out at all?
     *
     * A sandbox refresh copies the configuration row, host and API Secret GUID
     * included. Without this gate the first item saved in that sandbox reaches
     * the PRODUCTION Middleware and becomes a real product record.
     *
     * SAFE Q1.20. Read `runtime.envType` every execution — a cached value
     * survives a refresh, which is the one thing it must not do.
     *
     * @returns {{allowed:boolean, reason:string, env:string}}
     */
    const envGate = (cfg) => {
      const env = runtime.envType;
      log.debug("Environment gate", { env: env, envLabel: cfg.envLabel, allowNonprod: cfg.allowNonprod });
      if (env === ENV.PRODUCTION) {
        return cfg.envLabel === 'PRODUCTION'
          ? { allowed: true, reason: '', env: env }
          : {
            allowed: false, env: env,
            reason: 'Config is labelled ' + cfg.envLabel +
              ' but this is a PRODUCTION account'
          };
      }
      if (!cfg.allowNonprod) {
        return {
          allowed: false, env: env,
          reason: 'Non-production environment (' + env + ') and allow_nonprod_calls is off'
        };
      }
      if (cfg.envLabel === 'PRODUCTION') {
        // The refresh case. Refuse loudly — nobody has re-pointed it yet.
        return {
          allowed: false, env: env,
          reason: 'Refusing to call a PRODUCTION-labelled host from ' + env +
            '. Re-point the configuration after the refresh.'
        };
      }
      return { allowed: true, reason: '', env: env };
    };

    // ═══════════════════════════════════════════════════════════════════════════
    // log — the ONLY writer of customrecord_jj_rb_sync_log
    // ═══════════════════════════════════════════════════════════════════════════

    const L = C.LOG;
    const lid = (list, v) => lists.id(list, v);

    /** Human-readable, quotable reference: RB-LOCATION-20260916T0921-4A7 */
    const makeRef = (entry, unit) => {
      const now = new Date();
      const stamp = util.isoUtc(now).replace(/[-:]/g, '').replace(/\..*$/, '');
      return 'RB-' + entry.key + '-' + stamp + '-' +
        String(unit.recordId).slice(-4) + '-' + util.uuid().substring(0, 3).toUpperCase();
    };

    /**
     * §12.5 — is this call's record a MAIN record, or a CHILD of an open one?
     *
     * Case A: triggered FROM a main record (a retry) → CHILD of it. No search.
     * Case B: anything else → search for an open main record for this unit.
     *          0 found → MAIN.  1 found → CHILD of it.  >1 → anomaly, see below.
     */
    /**
     * Every write to a Sync Log record goes through here.
     *
     * A single unusable value — a list lookup that returned null, a field that
     * is not on the form — makes NetSuite reject the WHOLE submitFields call.
     * That is how a work item ends up stranded reading "Open - Retrying" with
     * Open still ticked while its own Success flag says the call worked: the
     * close ran, threw on one field, and the status update was lost with it.
     *
     * So: drop the unusable values first, and if the write still fails, retry
     * with the handful of fields that decide whether the work item is open.
     * Losing a decoration is acceptable; losing the close is not.
     */
    const CLOSE_ESSENTIALS = [L.status, L.open, L.success, L.lastAt, L.notBefore];

    const submitLog = (o) => {
      const clean = {};
      const dropped = [];
      Object.keys(o.values || {}).forEach((k) => {
        const v = o.values[k];
        if (v === null || v === undefined) { dropped.push(k); return; }
        clean[k] = v;
      });
      if (dropped.length)
        log.audit({
          title: 'RB sync log write dropped unusable values',
          details: { id: o.id, dropped: dropped }
        });

      try {
        util.writeFields(C.REC.LOG, o.id, clean, { ignoreMandatoryFields: true });
        return true;
      } catch (e) {
        log.error({ title: 'RB-IO-001 submitLog', details: e });
      }

      const essential = {};
      CLOSE_ESSENTIALS.forEach((f) => {
        if (Object.prototype.hasOwnProperty.call(clean, f)) essential[f] = clean[f];
      });
      if (!Object.keys(essential).length) return false;

      try {
        util.writeFields(C.REC.LOG, o.id, essential, { ignoreMandatoryFields: true });
        log.audit({
          title: 'RB sync log write recovered',
          details: { id: o.id, wrote: Object.keys(essential) }
        });
        return true;
      } catch (e2) {
        log.error({ title: 'RB-IO-002 submitLog', details: { context: 'RB sync log write failed outright ' + o.id, error: e2 } });
        return false;
      }
    };

    /**
     * The NetSuite Internal ID written on a log row, and the value every log
     * lookup keys on.
     *
     * It is normally the record's own internal id. An ADDRESS is the exception:
     * an address is not a NetSuite record of its own, so its log rows used to
     * carry the PARENT's id — which meant every address shared one work-item
     * key with its parent and with each other. Closing the parent's work item
     * closed theirs, and nothing said which address a row was about.
     *
     * An address unit therefore carries `logNsId`, the parent id plus the
     * NetSuite address id, and that is what is stored and searched.
     */
    const nsKey = (unit) => String((unit && unit.logNsId) || (unit && unit.recordId) || '');

    /**
     * Every OPEN main work item for this subject, newest first.
     *
     * One definition, two callers — resolveLogTarget (to attach a retry to it)
     * and closeStaleWorkItem (to close it when no call is coming). If these two
     * ever disagreed on the key, a work item would be invisible to one of them.
     */
    const findOpenMain = (unit) => {
      const open = [];
      try {
        const filters = [
          [L.parent, 'anyof', '@NONE@'], 'AND',
          [L.open, 'is', 'T'], 'AND',
          [L.recType, 'is', String(unit.recordType)], 'AND',
          [L.nsId, 'is', nsKey(unit)]
        ];
        if (unit.uomId) filters.push('AND', [L.uom, 'anyof', unit.uomId]);
        else filters.push('AND', [L.uom, 'anyof', '@NONE@']);

        search.create({
          type: C.REC.LOG, filters: filters,
          columns: [search.createColumn({ name: 'internalid', sort: search.Sort.DESC })]
        }).run().each((r) => { open.push(r.getValue('internalid')); return true; });
      } catch (e) {
        log.error({ title: 'RB-IO-003 findOpenMain', details: e });
      }
      return open;
    };

    const resolveLogTarget = (o) => {
      const { entry, unit, payload } = o;

      if (o.triggeringParentId)
        return {
          mode: 'CHILD', parentId: o.triggeringParentId,
          attemptNo: nextAttemptNo(o.triggeringParentId)
        };

      const open = findOpenMain(unit);

      if (open.length === 0) {
        log.debug({
          title: 'RB resolveLogTarget MAIN',
          details: {
            recordType: unit.recordType, recordId: unit.recordId,
            uomId: unit.uomId || null, reason: 'no open work item'
          }
        });
        return { mode: 'MAIN' };
      }

      log.debug({
        title: 'RB resolveLogTarget CHILD',
        details: {
          recordType: unit.recordType, recordId: unit.recordId,
          uomId: unit.uomId || null, parentId: open[0],
          openFound: open.length
        }
      });

      // The main record's target payload always tracks the LATEST intent.
      try {
        util.writeFields(C.REC.LOG, open[0], { [L.payload]: util.clip(payload || '', 100000) }, { ignoreMandatoryFields: true });
      } catch (e) {
        log.error({ title: 'RB-IO-004 resolveLogTarget', details: (e && e.message) || String(e) }); /* non-fatal */
      }

      if (open.length > 1) {
        // ANOMALY, not an error. Two executions raced, or an earlier build
        // minted a second parent. §12.6 — keep the NEWEST as the survivor and
        // close the rest as Closed - Merged, pointing at it.
        //
        // Previously this only TAGGED them 'Duplicate open work items' and left
        // them all open, so every extra parent stayed on the reconciliation
        // page for ever and the next save made another one.
        log.audit({
          title: 'RB duplicate open work items',
          details: {
            recordType: unit.recordType, recordId: unit.recordId,
            uomId: unit.uomId || null, survivor: open[0],
            merged: open.slice(1)
          }
        });
        mergeDuplicates(open[0], open);
      }
      return { mode: 'CHILD', parentId: open[0], attemptNo: nextAttemptNo(open[0]) };
    };

    const nextAttemptNo = (parentId) => {
      try {
        const v = search.lookupFields({ type: C.REC.LOG, id: parentId, columns: [L.attempts] });
        return (Number(v[L.attempts]) || 0) + 1;
      } catch (e) {
        log.error({ title: 'RB-IO-005 nextAttemptNo', details: (e && e.message) || String(e) }); return 1;
      }
    };

    /** Subject block — written on every record, main and child alike. */
    const subjectValues = (entry, unit, cfg, operation, direction) => {
      const v = {};
      // Outbound unless a caller says otherwise. The INBOUND path is the
      // Middleware calling NetSuite (§2.4 directions 2 and 3): the same log
      // record, the same subject block, one value different.
      v[L.direction] = lid(C.LIST.direction, direction || C.DIRECTION.OUTBOUND);
      v[L.type] = lid(C.LIST.syncType, entry.syncType);
      v[L.operation] = lid(C.LIST.operation, operation || C.OPERATION.UPDATE);
      v[L.recType] = String(unit.recordType);
      v[L.nsId] = nsKey(unit);
      if (unit.storedUuid) v[L.uuid] = unit.storedUuid;
      if (cfg && cfg.id) v[L.config] = cfg.id;
      if (cfg && cfg.subsidiary) v[L.subsidiary] = cfg.subsidiary;
      // Typed subject references (Dosage Form, Location, Entity, Item, UOM,
      // Bin) are List/Record fields, and NetSuite validates them on save. Once
      // the record is DELETED its internal id is no longer a valid value:
      //
      //   INVALID_FLD_VALUE — You have entered an Invalid Field Value 5 for
      //   the following field: custrecord_jj_rb_sl_dosage
      //
      // and the whole log row is lost — the one row that existed to record the
      // delete. A try/catch around setValue does not help: the value is
      // accepted when set and rejected at save().
      //
      // After a delete the identity lives in the two TEXT fields, Record Type
      // and NetSuite Internal ID. Nothing validates those against a record, so
      // they keep working, and together they are the key every log lookup
      // already uses.
      //
      // For an ITEM the unit IS the UOM Detail row, so recordId is the row —
      // the Item field has to take itemId, or a log row can never be traced
      // back to its item.
      if (!unit.subjectDeleted) {
        if (entry.logSubjectField)
          v[entry.logSubjectField] = unit.itemId || unit.recordId;
        if (unit.itemId) v[L.item] = unit.itemId;
        if (unit.uomId) v[L.uom] = unit.uomId;
      }
      return v;
    };

    /**
     * Create the ONE record for this call. Nothing else creates a Sync Log row.
     * @returns {{id:string, target:Object, startedAt:number}}
     */
    const openCall = (target, o) => {
      const { entry, unit, cfg, operation } = o;
      const rec = record.create({ type: C.REC.LOG });
      const v = subjectValues(entry, unit, cfg, operation);

      v[L.ref] = makeRef(entry, unit);
      v[L.correlation] = o.correlation || util.uuid();
      v[L.role] = lid(C.LIST.logRole,
        target.mode === 'MAIN' ? C.ROLE.PARENT : C.ROLE.CHILD);
      // A row for a call that will NOT be made (dry run, environment gate, kill
      // switch) is not an attempt. Attempt 0, and it must not bump the parent's
      // attempt count — otherwise the retry cap is spent on calls that never
      // happened and the work item exhausts itself without ever trying.
      const noCall = !!o.noCall;

      v[L.attemptNo] = noCall ? 0
        : (target.mode === 'MAIN' ? 1 : (target.attemptNo || 1));
      if (target.mode === 'CHILD') v[L.parent] = target.parentId;

      // call detail. §3 list 7: `Initial` appears only on a MAIN record. A save
      // that joins an already-open work item is a New Sync, not an Initial one.
      let trigger = o.trigger || C.TRIGGER.INITIAL;
      if (target.mode === 'CHILD' &&
        (trigger === C.TRIGGER.INITIAL || trigger === C.TRIGGER.CSV))
        trigger = C.TRIGGER.NEW_SYNC;
      v[L.trigger] = lid(C.LIST.trigger, trigger);
      v[L.started] = new Date();
      v[L.endpoint] = util.clip(o.endpoint, 300);
      v[L.method] = lid(C.LIST.httpMethod, o.method);
      v[L.context] = String(runtime.executionContext);
      v[L.user] = runtime.getCurrentUser().id;
      if (o.requestUuid) v[L.requestUuid] = o.requestUuid;
      if (o.payload) v[L.attemptPayload] = util.clip(o.payload, 100000);
      if (capturing(cfg, 'request')) v[L.request] = captureBody(o.request, cfg);

      // main-record-only roll-up
      if (target.mode === 'MAIN') {
        v[L.status] = lid(C.LIST.syncStatus, C.STATUS.OPEN_RETRYING);
        v[L.open] = true;
        v[L.success] = false;
        v[L.payload] = util.clip(o.payload || '', 100000);
        v[L.attempts] = noCall ? 0 : 1;
        v[L.firstAt] = new Date();
        v[L.lastAt] = new Date();
        if (o.reason) v[L.reason] = lid(C.LIST.reconReason, o.reason);
      } else {
        // §4.2.3 — a CHILD describes one call and nothing else. These fields
        // have RECORD-LEVEL DEFAULTS (status 'Open - Retrying', open T), so
        // leaving them unset does not leave them blank: every child would claim
        // to be an open, retrying work item. They have to be blanked by hand.
        v[L.status] = '';
        v[L.open] = false;
        v[L.success] = false;
        v[L.attempts] = '';
        v[L.firstAt] = '';
        v[L.notBefore] = '';
        v[L.exhausted] = false;
        v[L.reconStatus] = '';
      }

      Object.keys(v).forEach((f) => {
        if (v[f] !== null && v[f] !== undefined) {
          try { rec.setValue({ fieldId: f, value: v[f] }); } catch (e) {
            log.error({ title: 'RB-IO-006 openCall', details: (e && e.message) || String(e) }); /* skip */
          }
        }
      });

      const id = rec.save({ ignoreMandatoryFields: true });

      log.debug({
        title: 'RB openCall ' + id,
        details: {
          role: target.mode, parentId: target.parentId || null,
          attemptNo: v[L.attemptNo], operation: operation || C.OPERATION.UPDATE,
          method: o.method, endpoint: o.endpoint,
          recordType: unit.recordType, recordId: unit.recordId,
          uomId: unit.uomId || null, uuid: unit.storedUuid || null,
          correlation: v[L.correlation], requestUuid: o.requestUuid || null
        }
      });

      if (target.mode === 'CHILD') bumpParentAttempt(target.parentId, noCall);
      return {
        id: id, target: target, startedAt: Date.now(),
        correlation: v[L.correlation]
      };
    };

    const bumpParentAttempt = (parentId, noCall) => {
      try {
        if (noCall) {
          // Touch the clock so the work item does not look abandoned, but do
          // NOT spend an attempt and do NOT claim it is retrying.
          submitLog({
            type: C.REC.LOG, id: parentId, values: { [L.lastAt]: new Date() },
            options: { ignoreMandatoryFields: true }
          });
          return;
        }
        const cur = search.lookupFields({
          type: C.REC.LOG, id: parentId,
          columns: [L.attempts]
        });
        submitLog({
          type: C.REC.LOG, id: parentId, values: {
            [L.attempts]: (Number(cur[L.attempts]) || 0) + 1,
            [L.lastAt]: new Date(),
            [L.status]: lid(C.LIST.syncStatus, C.STATUS.OPEN_RETRYING)
          }, options: { ignoreMandatoryFields: true }
        });
      } catch (e) {
        log.error({ title: 'RB-IO-007 bumpParentAttempt', details: (e && e.message) || String(e) }); /* non-fatal */
      }
    };

    /**
     * Close this call's own record. Append-only: call detail is never rewritten.
     * @returns {Object} the call result the engine branches on
     */
    const closeCall = (logRec, o) => {
      const v = {};
      v[L.completed] = new Date();
      v[L.duration] = o.durationMs !== undefined
        ? o.durationMs : (Date.now() - logRec.startedAt);
      v[L.outcome] = lid(C.LIST.outcome, o.outcome);

      // The record's own Success flag follows its own Call Outcome. A CHILD
      // record is a call in its own right: if that call came back 2xx, the
      // record that describes it is a success, whatever the work item ends up
      // as. Previously only the MAIN record was ever flipped, so a retry that
      // finally worked left its own row reading Success = false.
      v[L.success] = (o.outcome === C.OUTCOME.SUCCESS);

      v[L.units] = remainingUnits();
      // Always written, never gated on the capture preference: the value is
      // already redacted and is a few hundred bytes, unlike the payload
      // bodies that preference exists to control.
      if (logRec.redactedHeaders)
        v[L.headers] = util.clip(JSON.stringify(logRec.redactedHeaders), 3900);
      if (o.httpStatus !== undefined) v[L.httpStatus] = o.httpStatus;
      if (o.errorClass) v[L.errorClass] = lid(C.LIST.errorClass, o.errorClass);
      if (o.errorCode) v[L.errorCode] = util.clip(o.errorCode, 60);
      if (o.errorMessage) v[L.error] = util.clip(o.errorMessage, 3900);
      if (o.uuid) v[L.uuid] = o.uuid;

      log.debug({
        title: 'RB closeCall ' + logRec.id + ' ' + o.outcome,
        details: {
          role: logRec.target && logRec.target.mode, success: v[L.success],
          httpStatus: o.httpStatus, durationMs: v[L.duration],
          errorCode: o.errorCode || null, uuid: o.uuid || null,
          unitsLeft: v[L.units]
        }
      });

      try {
        submitLog({
          type: C.REC.LOG, id: logRec.id, values: v,
          options: { ignoreMandatoryFields: true }
        });
      } catch (e) { log.error({ title: 'RB-IO-008 closeCall', details: e }); }

      return {
        ok: o.outcome === C.OUTCOME.SUCCESS,
        suppressed: !!o.suppressed,
        dryRun: o.outcome === C.OUTCOME.DRY_RUN,
        skipped: o.outcome === C.OUTCOME.SKIPPED,
        uuid: o.uuid || null,
        httpStatus: o.httpStatus,
        errorClass: o.errorClass || null,
        errorCode: o.errorCode || null,
        errorMessage: o.errorMessage || null,
        logId: logRec.id,
        target: logRec.target
      };
    };

    /** Roll the WORK ITEM up on the main record. Success closes it. §12.4. */
    const closeSuccess = (target, res) => {
      const mainId = target.mode === 'MAIN' ? res.logId : target.parentId;
      log.debug({
        title: 'RB closeSuccess work item ' + mainId,
        details: {
          closedBy: res.logId, role: target.mode,
          uuid: res.uuid || null, httpStatus: res.httpStatus
        }
      });
      try {
        submitLog({
          type: C.REC.LOG, id: mainId, values: {
            [L.status]: lid(C.LIST.syncStatus, C.STATUS.CLOSED_SUCCESS),
            [L.open]: false,
            [L.success]: true,
            [L.lastAt]: new Date(),
            [L.notBefore]: '',
            [L.error]: '',
            [L.errorCode]: '',
            [L.exhausted]: false,
            [L.reconStatus]: lid(C.LIST.reconStatus, 'Resolved'),
            [L.resolvedOn]: new Date()
          }, options: { ignoreMandatoryFields: true }
        });
      } catch (e) { log.error({ title: 'RB-IO-009 closeSuccess', details: e }); }
    };

    /**
     * A child row recorded a call that never went out. openCall already moved
     * the parent to 'Open - Retrying'; that is now false. Move it back to
     * 'Open - Pending Retry' and say why, without touching its attempt count
     * (bumpParentAttempt already skipped that for a no-call row).
     */
    const restoreParent = (parentId, note) => {
      if (!parentId) return;
      try {
        submitLog({
          type: C.REC.LOG, id: parentId, values: {
            [L.status]: lid(C.LIST.syncStatus, C.STATUS.OPEN_PENDING),
            [L.open]: true,
            [L.lastAt]: new Date(),
            [L.reason]: lid(C.LIST.reconReason, C.REASON.AWAITING_DECISION),
            [L.reconStatus]: lid(C.LIST.reconStatus, 'Open'),
            [L.error]: util.clip(note || '', 3900)
          }, options: { ignoreMandatoryFields: true }
        });
      } catch (e) { log.error({ title: 'RB-IO-010 restoreParent', details: e }); }
    };

    /**
     * §12.9 — the call was built, stringified and logged, but deliberately NOT
     * sent: dry-run mode, or the environment gate refusing a non-production
     * account. The work item CLOSES as "Closed - No Action Needed"; the record
     * keeps Call Outcome "Dry Run" and the stored payload, so a human can read
     * exactly what would have gone over the wire.
     *
     * MAIN records only. A dry run that landed as a CHILD of an open work item
     * proves nothing about that work item — the real change is still unsent,
     * and closing its parent would hide it.
     */
    const closeNoAction = (target, res, note) => {
      if (target.mode !== 'MAIN') {
        // The parent's real change is still unsent, so it stays OPEN — but
        // openCall flipped it to 'Open - Retrying' and nothing is retrying.
        // Put it back to Pending Retry with the reason on it.
        restoreParent(target.parentId, note);
        log.debug({
          title: 'RB no-action call under an open work item ' + target.parentId,
          details: { child: res.logId, note: note, parentLeftOpen: true }
        });
        return false;
      }
      try {
        submitLog({
          type: C.REC.LOG, id: res.logId, values: {
            [L.status]: lid(C.LIST.syncStatus, C.STATUS.CLOSED_NO_ACTION),
            [L.open]: false,
            [L.success]: false,
            [L.lastAt]: new Date(),
            [L.notBefore]: '',
            [L.exhausted]: false,
            [L.reconStatus]: lid(C.LIST.reconStatus, 'Resolved'),
            [L.resolvedOn]: new Date(),
            [L.resolution]: util.clip(note, 3900)
          }, options: { ignoreMandatoryFields: true }
        });
        log.debug({
          title: 'RB closeNoAction work item ' + res.logId,
          details: { outcome: res.dryRun ? 'Dry Run' : 'Skipped', note: note }
        });
        return true;
      } catch (e) {
        log.error({ title: 'RB-IO-011 closeNoAction', details: e });
        return false;
      }
    };

    /**
     * The call was refused locally and the change is STILL UNSENT: the kill
     * switch. The work item must stay open — queuing the work until someone
     * turns the switch back on is the entire point — but not as
     * "Open - Retrying", because nothing is retrying. Park it as
     * "Open - Pending Retry" with a back-off and a reason a human can read.
     *
     * MAIN records only, for the same reason as closeNoAction.
     */
    const parkUnsent = (target, res, cfg, reason, note) => {
      if (target.mode !== 'MAIN') {
        restoreParent(target.parentId, note || res.errorMessage);
        return false;
      }
      try {
        submitLog({
          type: C.REC.LOG, id: res.logId, values: {
            [L.status]: lid(C.LIST.syncStatus, C.STATUS.OPEN_PENDING),
            [L.open]: true,
            [L.success]: false,
            [L.lastAt]: new Date(),
            [L.notBefore]: backoff(1, cfg),
            [L.reason]: lid(C.LIST.reconReason, reason || C.REASON.AWAITING_DECISION),
            [L.reconStatus]: lid(C.LIST.reconStatus, 'Open'),
            [L.error]: util.clip(note || res.errorMessage || '', 3900)
          }, options: { ignoreMandatoryFields: true }
        });
        log.debug({
          title: 'RB parkUnsent work item ' + res.logId,
          details: { reason: reason, note: note, errorCode: res.errorCode || null }
        });
        return true;
      } catch (e) {
        log.error({ title: 'RB-IO-012 parkUnsent', details: e });
        return false;
      }
    };

    /**
     * A no-change gate fired while an OPEN work item from an earlier FAILED
     * attempt is still sitting there.
     *
     * The case: record created and synced (payload P1). Someone edits it to P2.
     * That sync fails, so a main work item stays open, retrying. Someone then
     * edits the record back to P1. The engine now correctly decides there is
     * nothing to send — and because it sends nothing, nothing ever reaches
     * closeSuccess, and that open work item describes a problem that no longer
     * exists. It would sit on the reconciliation page for ever.
     *
     * So the no-change gates close it here instead.
     *
     * Closed as "No Action Needed", NOT as Success, and `success` is left
     * FALSE on purpose. Success is the flag lastSuccess() searches on, and this
     * record's attempt payload is the one the Middleware REFUSED. Flipping it
     * would publish a rejected payload as "what the destination currently has",
     * and the next genuine edit back to P2 would be skipped as no-change — a
     * silent, permanent desync. The work item closes; the call stays failed.
     *
     * @param {Object} unit
     * @param {string} note    why it closed, for the human reading the record
     * @param {string} [status] Closed - No Action Needed by default; pass
     *                          Closed - Cancelled when the reason is that the
     *                          subject stopped being in scope at all.
     * @returns {number} how many work items were closed
     */
    const closeStaleWorkItem = (unit, note, status) => {
      const open = findOpenMain(unit);
      if (!open.length) return 0;

      log.audit({
        title: 'RB closing stale work item(s)',
        details: {
          recordType: unit.recordType, recordId: unit.recordId,
          uomId: unit.uomId || null, logIds: open, note: note
        }
      });

      let closed = 0;
      open.forEach((id) => {
        try {
          submitLog({
            type: C.REC.LOG, id: id, values: {
              [L.status]: lid(C.LIST.syncStatus, status || C.STATUS.CLOSED_NO_ACTION),
              [L.open]: false,
              [L.lastAt]: new Date(),
              [L.notBefore]: '',
              [L.exhausted]: false,
              [L.reconStatus]: lid(C.LIST.reconStatus, 'Resolved'),
              [L.resolvedOn]: new Date(),
              [L.resolution]: util.clip(note, 3900)
            }, options: { ignoreMandatoryFields: true }
          });
          closed++;
        } catch (e) {
          log.error({ title: 'RB-IO-013 closeStaleWorkItem', details: { context: 'RB closeStaleWorkItem ' + id, error: e } });
        }
      });
      return closed;
    };

    /** Failure leaves the work item OPEN with a back-off. §12.10. */
    const closeFailure = (target, res, cfg) => {
      const mainId = target.mode === 'MAIN' ? res.logId : target.parentId;
      let attempts = 1;
      try {
        const cur = search.lookupFields({ type: C.REC.LOG, id: mainId, columns: [L.attempts] });
        attempts = Number(cur[L.attempts]) || 1;
      } catch (e) {
        log.error({ title: 'RB-IO-014 closeFailure', details: (e && e.message) || String(e) }); /* default 1 */
      }

      const maxRetries = Number(cfg && cfg.maxRetries) || 6;
      const retryable = res.errorClass === C.ERRCLASS.RETRYABLE;
      const exhausted = !retryable || attempts > maxRetries;

      const v = {
        [L.lastAt]: new Date(),
        [L.success]: false,
        [L.errorClass]: lid(C.LIST.errorClass, res.errorClass || C.ERRCLASS.RETRYABLE),
        [L.errorCode]: util.clip(res.errorCode || '', 60),
        [L.error]: util.clip(res.errorMessage || '', 3900)
      };

      if (exhausted) {
        v[L.open] = true;
        v[L.exhausted] = !retryable ? false : true;
        v[L.status] = lid(C.LIST.syncStatus,
          retryable ? C.STATUS.OPEN_FAILED : C.STATUS.OPEN_REVIEW);
        v[L.reason] = lid(C.LIST.reconReason,
          retryable ? C.REASON.RETRY_EXHAUSTED : C.REASON.AWAITING_DECISION);
        v[L.reconStatus] = lid(C.LIST.reconStatus, 'Open');
      } else {
        v[L.open] = true;
        v[L.status] = lid(C.LIST.syncStatus, C.STATUS.OPEN_PENDING);
        v[L.notBefore] = backoff(attempts, cfg);
      }

      log.debug({
        title: 'RB closeFailure work item ' + mainId,
        details: {
          closedBy: res.logId, role: target.mode, attempts: attempts,
          maxRetries: maxRetries, errorClass: res.errorClass || null,
          errorCode: res.errorCode || null, retryable: retryable,
          exhausted: exhausted, notBefore: v[L.notBefore] || null
        }
      });

      try {
        submitLog({
          type: C.REC.LOG, id: mainId, values: v,
          options: { ignoreMandatoryFields: true }
        });
      } catch (e) { log.error({ title: 'RB-IO-015 closeFailure', details: e }); }
    };

    /**
     * A failure that no retry can cure, so it goes straight to a human.
     *
     * A failed DELETE is the case this exists for. `closeFailure` schedules a
     * back-off and waits for the retry sweep — but the sweep rebuilds a payload
     * from the MASTER RECORD, and for a delete that record no longer exists.
     * The work item would back off for ever and never be picked up, while the
     * Middleware quietly keeps an object NetSuite has thrown away.
     *
     * So: Open - Needs Review, retry exhausted, with a plain-language
     * instruction in Suggested Action.
     */
    const closeNeedsReview = (target, res, note, suggested) => {
      const mainId = target.mode === 'MAIN' ? res.logId : target.parentId;
      try {
        submitLog({
          type: C.REC.LOG, id: mainId, values: {
            [L.status]: lid(C.LIST.syncStatus, C.STATUS.OPEN_REVIEW),
            [L.open]: true,
            [L.success]: false,
            [L.lastAt]: new Date(),
            [L.notBefore]: '',
            [L.exhausted]: true,
            [L.errorClass]: lid(C.LIST.errorClass, res.errorClass || C.ERRCLASS.POISON),
            [L.errorCode]: util.clip(res.errorCode || '', 60),
            [L.error]: util.clip(note || res.errorMessage || '', 3900),
            [L.reason]: lid(C.LIST.reconReason, C.REASON.AWAITING_DECISION),
            [L.reconStatus]: lid(C.LIST.reconStatus, 'Open'),
            [L.suggested]: util.clip(suggested || '', 3900)
          }, options: { ignoreMandatoryFields: true }
        });
        log.audit({
          title: 'RB work item needs review ' + mainId,
          details: {
            closedBy: res.logId, role: target.mode,
            httpStatus: res.httpStatus, errorCode: res.errorCode || null,
            note: note
          }
        });
      } catch (e) { log.error({ title: 'RB-IO-016 closeNeedsReview', details: e }); }
    };

    /**
     * Exponential back-off with a ceiling.
     *
     * THE FALLBACKS HERE MUST EQUAL THE DEFAULTS ON THE CONFIGURATION RECORD.
     * They did not: the record and its help text said 30s and 14400s, this
     * said 60s and 3600s. A NEW configuration row is created with the record's
     * default and an EXISTING row with the field cleared falls through to
     * this one, so the same "unset" state produced two different retry curves
     * and the field told the implementer something untrue either way.
     */
    const backoff = (attempts, cfg) => {
      const base = Number(cfg && cfg.retryBase) || 30;
      const ceiling = Number(cfg && cfg.retryCeiling) || 14400;
      const secs = Math.min(base * Math.pow(2, Math.max(0, attempts - 1)), ceiling);
      return new Date(Date.now() + secs * 1000);
    };

    /**
     * Beyond the inline cap: record the work item, make no call, let the sweep
     * pick it up. §7.7.
     */
    const openDeferred = (o) => {
      const { entry, unit, cfg, reason } = o;

      // §12.9. These are the rows that exist WITHOUT an HTTP call, because a
      // human has to see them. Status is not one-size-fits-all:
      //   Blocked - no UOM Detail        → Open - Needs Review  (needs a person)
      //   Blocked - missing parent UUID  → Open - Pending Retry (fixes itself)
      //   Deferred - inline cap          → Open - Pending Retry (the sweep has it)
      // Call Outcome is Skipped on all of them: this record made no call, and a
      // blank Call Outcome reads as "not finished yet", which is a lie.
      const status = o.status || C.STATUS.OPEN_PENDING;
      const outcome = o.outcome || C.OUTCOME.SKIPPED;

      // A work item may ALREADY be open for this subject. Minting a second
      // parent is what produced three open parents for one dosage form: every
      // blocked or deferred evaluation created a brand-new main record and
      // ignored the one already sitting there. Join it instead.
      const already = findOpenMain(unit);
      if (already.length) {
        if (already.length > 1) mergeDuplicates(already[0], already);
        const survivor = already[0];
        try {
          const v2 = {
            [L.status]: lid(C.LIST.syncStatus, status),
            [L.open]: true,
            [L.lastAt]: new Date(),
            [L.reason]: lid(C.LIST.reconReason, reason || C.REASON.PAYLOAD_CHANGED),
            [L.reconStatus]: lid(C.LIST.reconStatus, 'Open')
          };
          // The work item always tracks the LATEST intent (§12.5).
          if (o.payload) v2[L.payload] = util.clip(o.payload, 100000);
          if (o.note) v2[L.error] = util.clip(o.note, 3900);
          submitLog({
            type: C.REC.LOG, id: survivor, values: v2,
            options: { ignoreMandatoryFields: true }
          });
        } catch (e) { log.error({ title: 'RB-IO-017 openDeferred', details: e }); }

        log.debug({
          title: 'RB openDeferred joined open work item ' + survivor,
          details: {
            recordType: unit.recordType, recordId: unit.recordId,
            uomId: unit.uomId || null, status: status,
            reason: reason || C.REASON.PAYLOAD_CHANGED
          }
        });
        return survivor;
      }

      try {
        const rec = record.create({ type: C.REC.LOG });
        const v = subjectValues(entry, unit, cfg, C.OPERATION.UPDATE);
        v[L.ref] = makeRef(entry, unit);
        v[L.correlation] = o.correlation || util.uuid();
        v[L.role] = lid(C.LIST.logRole, C.ROLE.PARENT);
        v[L.attemptNo] = 0;
        v[L.status] = lid(C.LIST.syncStatus, status);
        v[L.outcome] = lid(C.LIST.outcome, outcome);
        v[L.open] = true;
        v[L.success] = false;
        v[L.attempts] = 0;
        v[L.firstAt] = new Date();
        v[L.lastAt] = new Date();
        v[L.started] = new Date();
        v[L.completed] = new Date();
        v[L.duration] = 0;
        v[L.payload] = util.clip(o.payload || '', 100000);
        if (o.payload) v[L.attemptPayload] = util.clip(o.payload, 100000);
        v[L.reason] = lid(C.LIST.reconReason, reason || C.REASON.PAYLOAD_CHANGED);
        v[L.reconStatus] = lid(C.LIST.reconStatus, 'Open');
        if (o.note) v[L.error] = util.clip(o.note, 3900);
        v[L.trigger] = lid(C.LIST.trigger, o.trigger || C.TRIGGER.INITIAL);
        v[L.context] = String(runtime.executionContext);
        Object.keys(v).forEach((f) => {
          if (v[f] !== null && v[f] !== undefined) {
            try { rec.setValue({ fieldId: f, value: v[f] }); } catch (e) {
              log.error({ title: 'RB-IO-018 openDeferred', details: (e && e.message) || String(e) }); /* skip */
            }
          }
        });
        const id = rec.save({ ignoreMandatoryFields: true });
        log.debug({
          title: 'RB openDeferred ' + id,
          details: {
            recordType: unit.recordType, recordId: unit.recordId,
            uomId: unit.uomId || null, status: status, outcome: outcome,
            reason: reason || C.REASON.PAYLOAD_CHANGED
          }
        });
        return id;
      } catch (e) {
        log.error({ title: 'RB-IO-019 openDeferred', details: e });
        return null;
      }
    };

    /**
     * ONE Sync Log record for one INBOUND call — the Middleware called
     * NetSuite and NetSuite answered. §2.4 directions 2 and 3, §4.1.
     *
     * Why this is not `openCall` + `closeCall`: those two exist because an
     * OUTBOUND call has a gap between sending and hearing back, and a row has
     * to exist in the gap in case nothing comes back. An inbound call has no
     * gap — by the time this runs the work is already done or already refused —
     * so it is one write, and a row is never left half-open.
     *
     * The rule that nothing outside this file creates a Sync Log row still
     * holds; this is the inbound half of that rule.
     */
    const recordInbound = (o) => {
      const { entry, unit, cfg } = o;
      const ok = o.outcome === C.OUTCOME.SUCCESS;
      const status = o.status || (ok ? C.STATUS.CLOSED_SUCCESS : C.STATUS.OPEN_REVIEW);
      // Membership, not a prefix test. C.OPEN_STATUSES is the list the
      // find-open-main query uses, so the checkbox and the query can never
      // disagree. A prefix test on 'Open' fails silently the day a status
      // label is reworded, and the row drops out of every worklist.
      const isOpen = C.OPEN_STATUSES.indexOf(status) !== -1;
      try {
        const rec = record.create({ type: C.REC.LOG });
        // The DIRECTION is the caller's, not a constant. A write lands under
        // `Inbound (MW - NS)`; a READ lands under `Inbound Query (MW - NS
        // read)` and that one filter is what keeps a polling scanner out of
        // every worklist — Master Data Design v1.1 §11.12.
        const v = subjectValues(entry, unit, cfg, o.operation || C.OPERATION.CREATE,
          o.direction || C.DIRECTION.INBOUND);

        v[L.ref] = makeRef(entry, unit);
        v[L.correlation] = o.correlation || util.uuid();
        v[L.role] = lid(C.LIST.logRole, C.ROLE.PARENT);
        v[L.attemptNo] = 1;
        v[L.attempts] = 1;
        v[L.trigger] = lid(C.LIST.trigger, o.trigger || C.TRIGGER.INBOUND_CALL);
        v[L.status] = lid(C.LIST.syncStatus, status);
        v[L.outcome] = lid(C.LIST.outcome, o.outcome || C.OUTCOME.FAILURE);
        v[L.open] = isOpen;
        v[L.success] = ok;
        v[L.started] = o.startedAt ? new Date(o.startedAt) : new Date();
        v[L.completed] = new Date();
        v[L.duration] = o.startedAt ? (Date.now() - o.startedAt) : 0;
        v[L.firstAt] = new Date();
        v[L.lastAt] = new Date();
        v[L.context] = String(runtime.executionContext);
        v[L.user] = runtime.getCurrentUser().id;
        v[L.endpoint] = util.clip(o.endpoint || '', 300);
        v[L.method] = lid(C.LIST.httpMethod, o.method || 'POST');
        v[L.httpStatus] = o.httpStatus !== undefined ? o.httpStatus : (ok ? 200 : 400);

        // THE duplicate guard's key, and the one identifier that matters on
        // this path. It is a convenience copy here; the enforced one is the
        // record's own native externalId — §4.1.2.
        if (o.requestUuid) v[L.requestUuid] = o.requestUuid;
        if (o.shipmentUuid) v[L.shipmentUuid] = o.shipmentUuid;
        if (o.lineTotal !== undefined) v[L.lineTotal] = o.lineTotal;
        if (o.lineSent !== undefined) v[L.lineSent] = o.lineSent;

        if (capturing(cfg, 'request')) v[L.request] = captureBody(o.request, cfg);
        if (o.response !== undefined && (capturing(cfg, 'response') || !ok))
          v[L.response] = util.clip(
            typeof o.response === 'string' ? o.response : util.canonical(o.response),
            Number(cfg && cfg.payloadCap) || 100000);
        if (o.payload) v[L.payload] = util.clip(o.payload, 100000);

        if (o.errorClass) v[L.errorClass] = lid(C.LIST.errorClass, o.errorClass);
        if (o.errorCode) v[L.errorCode] = util.clip(o.errorCode, 60);
        if (o.errorMessage) v[L.error] = util.clip(o.errorMessage, 3900);
        if (o.suggested) v[L.suggested] = util.clip(o.suggested, 3900);
        if (o.reason) v[L.reason] = lid(C.LIST.reconReason, o.reason);
        if (o.uuid) v[L.uuid] = o.uuid;

        v[L.reconStatus] = lid(C.LIST.reconStatus, isOpen ? 'Open' : 'Resolved');
        if (!isOpen) v[L.resolvedOn] = new Date();
        v[L.units] = remainingUnits();

        Object.keys(v).forEach((f) => {
          if (v[f] !== null && v[f] !== undefined) {
            try { rec.setValue({ fieldId: f, value: v[f] }); } catch (e) {
              log.error({ title: 'RB-IO-020 recordInbound', details: (e && e.message) || String(e) }); /* skip */
            }
          }
        });
        const id = rec.save({ ignoreMandatoryFields: true });
        log.debug({
          title: 'RB recordInbound ' + id,
          details: {
            operation: o.operation, outcome: o.outcome, status: status,
            recordType: unit && unit.recordType, recordId: unit && unit.recordId,
            requestUuid: o.requestUuid || null, errorCode: o.errorCode || null
          }
        });
        return id;
      } catch (e) {
        // The record may already have been created. Losing the log row must
        // not lose the record, so this never throws.
        log.error({ title: 'RB-IO-021 recordInbound', details: e });
        return null;
      }
    };

    /**
     * §11.5 — the evaluation stamp. Called on EVERY path out of the engine,
     * including the ones that make no API call. One submitFields, always last.
     *
     * These fields are in SYNC_CONTROL_FIELDS, so stamping never re-triggers.
     */
    const stampTry = (unit, result, extra, errorText) => {
      if (!unit || !unit.recordId || !unit.tryResultField) return;
      const values = {};
      values[unit.lastTryField] = new Date();
      values[unit.tryResultField] = lid(C.LIST.tryResult, result);
      if (extra) Object.assign(values, extra);

      // The Last Error field on the MASTER record. Until now only an API
      // failure ever wrote it, so a record blocked before the call — a blank
      // Dosage Form code, a missing parent, no UOM row — showed a try result
      // of "Failed" with no explanation anywhere the user was looking. The
      // reason went only to the Sync Log.
      //
      //   undefined  leave the field alone (the outcome says nothing about it)
      //   ''         clear it (this evaluation resolved whatever was wrong)
      //   text       set it (this evaluation is why the record cannot sync)
      if (errorText !== undefined && unit.errorField)
        values[unit.errorField] = errorText ? util.clip(String(errorText), 3900) : '';

      log.debug({
        title: 'RB stampTry ' + unit.recordType + '/' + unit.recordId,
        details: {
          result: result, uomId: unit.uomId || null,
          errorField: unit.errorField || null,
          error: errorText === undefined ? '(unchanged)' : (errorText || '(cleared)')
        }
      });

      try {
        util.writeFields(unit.recordType, unit.recordId, values, { ignoreMandatoryFields: true });
      } catch (e) {
        log.error({ title: 'RB-IO-022 stampTry', details: { context: 'RB stampTry ' + unit.recordType + '/' + unit.recordId, error: e } });
      }
    };

    /** afterSubmit must never re-throw — the record is already committed. */
    const exception = (entry, rec, e, o) => {
      const message = (e && e.message) || String(e);

      // The execution log first, and unconditionally: whatever happens below,
      // the stack must survive.
      log.error({
        title: 'RB-IO-023 exception', details: {
          context: 'RB exception — ' + (entry && entry.key) + ' ' +
            (rec && rec.type) + '/' + (rec && rec.id), error: (e && e.stack) || message
        }
      });

      // Then a work item, because an exception only in the execution log is an
      // exception nobody is ever going to fix. It is opened as Needs Review:
      // an exception is by definition not something a retry will cure.
      //
      // Skipped when there is no dispatch entry (the beforeLoad catch, where
      // even the record type is unknown) or when the caller opts out.
      if (!entry || !rec || !rec.id || (o && o.silent === true)) return;

      // Put it on the master record as well, when the record still exists.
      // A user looking at the record they just saved should not have to open
      // the Sync Log to find out that something threw.
      if (!(o && o.subjectDeleted) && entry.fields && entry.fields.error) {
        try {
          const v = {};
          v[entry.fields.error] = util.clip(message, 3900);
          if (entry.fields.lastTry) v[entry.fields.lastTry] = new Date();
          if (entry.fields.tryResult)
            v[entry.fields.tryResult] = lid(C.LIST.tryResult, C.TRY.FAIL_PRE_API);
          if (entry.fields.synced) v[entry.fields.synced] = false;
          util.writeFields(rec.type, rec.id, v, { ignoreMandatoryFields: true });
        } catch (inner) {
          log.error({ title: 'RB-IO-024 exception', details: inner });
        }
      }

      try {
        recordNoCall({
          entry: entry,
          unit: {
            recordType: rec.type, recordId: rec.id,
            uomId: (o && o.uomId) || null, itemId: (o && o.itemId) || null,
            storedUuid: (o && o.uuid) || null,
            // Set by the delete path: the record is gone, so the typed subject
            // reference fields must be left blank or the row cannot be saved.
            subjectDeleted: !!(o && o.subjectDeleted)
          },
          cfg: (o && o.cfg) || config.get(),
          operation: (o && o.operation) || C.OPERATION.UPDATE,
          status: C.STATUS.OPEN_REVIEW,
          outcome: C.OUTCOME.FAILURE,
          errorClass: C.ERRCLASS.POISON,
          errorCode: (o && o.errorCode) || 'EXCEPTION',
          trigger: (o && o.trigger) || C.TRIGGER.INITIAL,
          reason: C.REASON.AWAITING_DECISION,
          correlation: (o && o.correlation) || null,
          note: (o && o.note ? o.note + ' ' : '') + message,
          suggested: (o && o.suggested) ||
            'The SuiteApp threw while handling this record. Read the execution ' +
            'log entry for the full stack, fix the cause, then re-save the ' +
            'record (or use Mass Update: Re-sync) to clear this work item.'
        });
      } catch (inner) {
        log.error({ title: 'RB-IO-025 exception', details: inner });
      }
    };

    /** §12.6 — keep the latest open main record, close the rest as Merged. */
    const mergeDuplicates = (survivorId, loserIds) => {
      let merged = 0;
      (loserIds || []).forEach((id) => {
        if (String(id) === String(survivorId)) return;
        try {
          submitLog({
            type: C.REC.LOG, id: id, values: {
              [L.status]: lid(C.LIST.syncStatus, C.STATUS.CLOSED_MERGED),
              [L.open]: false,
              [L.mergedInto]: survivorId,
              [L.reconStatus]: lid(C.LIST.reconStatus, 'Resolved'),
              [L.reconMethod]: lid(C.LIST.reconMethod, 'Merge duplicate work items'),
              [L.resolution]: 'Merged into ' + survivorId + '; duplicate open work item.'
            }, options: { ignoreMandatoryFields: true }
          });
          merged++;
        } catch (e) { log.error({ title: 'RB-IO-026 mergeDuplicates', details: e }); }
      });
      if (merged) {
        try {
          const cur = search.lookupFields({
            type: C.REC.LOG, id: survivorId,
            columns: [L.mergedCount]
          });
          submitLog({
            type: C.REC.LOG, id: survivorId, values: {
              [L.mergedCount]: (Number(cur[L.mergedCount]) || 0) + merged
            }, options: { ignoreMandatoryFields: true }
          });
        } catch (e) {
          log.error({ title: 'RB-IO-027 mergeDuplicates', details: (e && e.message) || String(e) }); /* non-fatal */
        }
      }
      return merged;
    };

    // ── capture ────────────────────────────────────────────────────────────────

    const capturing = (cfg, which) => {
      const mode = String((cfg && cfg.captureText) || (cfg && cfg.capture) || '').toUpperCase();
      if (mode.indexOf('NONE') !== -1) return false;
      if (mode.indexOf('ERROR') !== -1) return false;   // errors only: captured on close
      if (which === 'request' && mode.indexOf('RESPONSE') !== -1
        && mode.indexOf('REQUEST') === -1) return false;
      return true;
    };

    /**
     * The request body as it is stored on the Sync Log. Clipped to the
     * configured payload cap, nothing else.
     *
     * PII redaction was removed: it masked the very fields an address problem
     * is diagnosed from, and whether the log may hold this data is a decision
     * about who can see the Sync Log, not about what the SuiteApp writes into
     * it. Capture Mode still decides WHETHER a request is stored at all.
     */
    const captureBody = (body, cfg) => {
      if (util.blank(body)) return '';
      const cap = Number(cfg && cfg.payloadCap) || 100000;
      return util.clip(typeof body === 'string' ? body : util.canonical(body), cap);
    };

    const remainingUnits = () => {
      try { return runtime.getCurrentScript().getRemainingUsage(); } catch (e) {
        log.error({ title: 'RB-IO-028 remainingUnits', details: (e && e.message) || String(e) }); return null;
      }
    };

    /**
     * The payload the Middleware last ACCEPTED for this subject, read back from
     * the Sync Log instead of from the record.
     *
     * Why this exists. The stored payload field on the record is the fast path
     * and it is right almost always — but it can be blank while the Middleware
     * already holds the object: a sandbox refresh, a field cleared by hand, a
     * restored backup, a Mass Update that cleared it, a UOM row recreated.
     * Calling again in that state is not merely an extra call. With a blank
     * UUID it is a CREATE, and a CREATE of something that already exists is a
     * DUPLICATE product in the Middleware — the single most expensive mistake
     * this integration can make.
     *
     * So before every call the engine asks the log what it last got away with.
     *
     * Newest successful call wins. The search returns the id only; the payload
     * itself is then read with lookupFields, because a long-text column in a
     * search result can come back truncated and a truncated payload would
     * never compare equal.
     *
     * `attemptPayload` is written on EVERY record, main and child alike, so
     * this works whichever role actually closed the success. `payload` (the
     * work-item target, main-record-only) is the fallback.
     *
     * The Sync Type is part of the key. A customer and its addresses log
     * against the SAME record id, and without this filter an address success
     * would answer a question asked about the customer.
     *
     * @param   {Object} unit   the sync unit about to be sent
     * @param   {Object} entry  its C.MASTER dispatch entry, for the Sync Type
     * @returns {{logId:string, payload:string, uuid:string, at:string}|null}
     */
    const lastSuccess = (unit, entry) => {
      if (!unit || !unit.recordType || !unit.recordId) return null;

      try {
        const filters = [
          [L.recType, 'is', String(unit.recordType)], 'AND',
          [L.nsId, 'is', nsKey(unit)], 'AND',
          [L.success, 'is', 'T']
        ];
        if (entry && entry.syncType) {
          const typeId = lid(C.LIST.syncType, entry.syncType);
          if (typeId) filters.push('AND', [L.type, 'anyof', typeId]);
        }
        // An item is N products, one per UOM row; the unit IS the row, so
        // recType/nsId already separate them. Kept explicit for the case where
        // a caller passes an item-level unit.
        if (unit.uomId) filters.push('AND', [L.uom, 'anyof', unit.uomId]);

        let logId = null;
        search.create({
          type: C.REC.LOG,
          filters: filters,
          columns: [search.createColumn({ name: 'internalid', sort: search.Sort.DESC })]
        }).run().each((r) => { logId = String(r.getValue('internalid')); return false; });

        if (!logId) {
          log.debug({
            title: 'RB lastSuccess ' + unit.recordType + '/' + unit.recordId,
            details: 'no previous successful call on record'
          });
          return null;
        }

        const v = search.lookupFields({
          type: C.REC.LOG, id: logId,
          columns: [L.attemptPayload, L.payload, L.uuid, L.completed]
        });

        const hit = {
          logId: logId,
          payload: String(v[L.attemptPayload] || v[L.payload] || ''),
          uuid: String(v[L.uuid] || ''),
          at: String(v[L.completed] || '')
        };

        log.debug({
          title: 'RB lastSuccess ' + unit.recordType + '/' + unit.recordId,
          details: {
            logId: hit.logId, uuid: hit.uuid || null, at: hit.at,
            payloadLength: hit.payload.length
          }
        });
        return hit;

      } catch (e) {
        // A broken safety net must never break the call it is protecting.
        log.error({ title: 'RB-IO-029 lastSuccess', details: { context: 'RB lastSuccess search ' + unit.recordType + '/' + unit.recordId, error: e } });
        return null;
      }
    };

    /**
     * Every UUID the Middleware ever accepted for this item, one per UOM row,
     * newest first.
     *
     * Needed because `custrecord_jj_rb_uom_item` is declared
     * `onparentdelete = SET_NULL`: deleting an item does not delete its UOM
     * Detail rows, it NULLS their item link. By the time afterSubmit runs there
     * is no way left to search from the item to its rows. The Sync Log is the
     * only place that still knows which products belonged to it.
     *
     * @returns {Array<{uomId:string|null, uuid:string}>}
     */
    const syncedUnitUuids = (entry, itemId) => {
      const out = [];
      const seen = {};
      if (!itemId) return out;
      try {
        // ONE log record type serves every master-data sync, so an internal id
        // alone is ambiguous — id 42 is a different thing for each record type.
        // Record type and Sync Type are part of the key, always.
        const filters = [
          [L.recType, 'is', String(C.REC.UOM)], 'AND',
          [L.item, 'anyof', itemId], 'AND',
          [L.success, 'is', 'T'], 'AND',
          [L.uuid, 'isnotempty', '']
        ];
        if (entry && entry.syncType) {
          const typeId = lid(C.LIST.syncType, entry.syncType);
          if (typeId) filters.push('AND', [L.type, 'anyof', typeId]);
        }

        search.create({
          type: C.REC.LOG,
          filters: filters,
          columns: [
            search.createColumn({ name: 'internalid', sort: search.Sort.DESC }),
            L.uom, L.uuid
          ]
        }).run().each((r) => {
          const uomId = String(r.getValue(L.uom) || '');
          const uuid = String(r.getValue(L.uuid) || '');
          const key = uomId || uuid;
          if (!uuid || seen[key]) return true;          // newest per row wins
          seen[key] = true;
          out.push({ uomId: uomId || null, uuid: uuid });
          return true;
        });
      } catch (e) {
        log.error({ title: 'RB-IO-030 syncedUnitUuids', details: { context: 'RB syncedUnitUuids item ' + itemId, error: e } });
      }
      log.debug({
        title: 'RB syncedUnitUuids item ' + itemId,
        details: { found: out.length, units: out }
      });
      return out;
    };

    /**
     * A log row for something that happened with NO call and NO master record
     * left to stamp.
     *
     * A delete is the case that needs it. Once the record is gone `stampTry`
     * has nowhere to write, so the Sync Log is the ONLY place the decision can
     * be recorded — and "we deleted a record and deliberately sent nothing" is
     * exactly the kind of decision that has to be recorded.
     *
     * Unlike openDeferred this does not join an open work item and does not
     * have to leave the row open.
     *
     * ── IT CAN ALSO REFUSE ─────────────────────────────────────────────────
     * This is the one writer where a caller can ask for a row that should not
     * exist, because it is the one writer with no call behind it and no
     * obligation to stay open. It enforces C.LOG_REASON and returns null when
     * the row would be routine. Callers already handle a null (the row is
     * advisory on every path that reaches here), so refusing is safe.
     */
    const recordNoCall = (o) => {
      const { entry, unit, cfg } = o;
      const status = o.status || C.STATUS.CLOSED_NO_ACTION;
      const isOpen = C.OPEN_STATUSES.indexOf(status) !== -1;   // see recordInbound

      // ══ THE RULE, ENFORCED ═══════════════════════════════════════════════
      //
      // C.LOG_REASON: a row exists because a call was made, something failed,
      // a person must act, or something must be said that the record cannot
      // carry. A row that CLOSES immediately, carries no error, and asks
      // nothing of anyone is none of those — it is routine processing, and
      // routine processing writes nothing.
      //
      // An OPEN row is always admissible: open means somebody still owes the
      // work, which is reason 3 by definition.
      //
      // To record a closed notice on purpose — "this is finished, and you need
      // to know about it anyway" — give it a `suggested`. Saying what the
      // reader should do about it is the difference between a notice and
      // noise, and if nothing can be suggested there was nothing to say.
      if (!isOpen && !o.errorCode && !o.errorClass && !o.suggested) {
        log.audit({
          title: 'RB no Sync Log row — routine, nothing to report',
          details: {
            recordType: unit && unit.recordType, recordId: unit && unit.recordId,
            operation: o.operation, status: status, note: o.note || null,
            rule: 'C.LOG_REASON — a closed row with no error and no suggested ' +
              'action is routine processing. Add `suggested` if a person ' +
              'genuinely needs to see this.'
          }
        });
        return null;
      }

      try {
        const rec = record.create({ type: C.REC.LOG });
        const v = subjectValues(entry, unit, cfg, o.operation || C.OPERATION.UPDATE);
        v[L.ref] = makeRef(entry, unit);
        v[L.correlation] = o.correlation || util.uuid();
        v[L.role] = lid(C.LIST.logRole, C.ROLE.PARENT);
        v[L.attemptNo] = 0;
        v[L.attempts] = 0;
        v[L.status] = lid(C.LIST.syncStatus, status);
        v[L.outcome] = lid(C.LIST.outcome, o.outcome || C.OUTCOME.SKIPPED);
        v[L.open] = isOpen;
        v[L.success] = false;
        v[L.trigger] = lid(C.LIST.trigger, o.trigger || C.TRIGGER.INITIAL);
        v[L.started] = new Date();
        v[L.completed] = new Date();
        v[L.duration] = 0;
        v[L.firstAt] = new Date();
        v[L.lastAt] = new Date();
        v[L.context] = String(runtime.executionContext);
        if (o.payload) v[L.payload] = util.clip(o.payload, 100000);
        if (o.reason) v[L.reason] = lid(C.LIST.reconReason, o.reason);
        if (o.errorClass) v[L.errorClass] = lid(C.LIST.errorClass, o.errorClass);
        if (o.errorCode) v[L.errorCode] = util.clip(o.errorCode, 60);
        if (o.suggested) v[L.suggested] = util.clip(o.suggested, 3900);
        if (o.uuid || (unit && unit.storedUuid))
          v[L.uuid] = o.uuid || unit.storedUuid;
        if (o.exhausted) v[L.exhausted] = true;
        v[L.reconStatus] = lid(C.LIST.reconStatus, isOpen ? 'Open' : 'Resolved');
        if (!isOpen) v[L.resolvedOn] = new Date();
        if (o.note) {
          v[L.error] = util.clip(o.note, 3900);
          if (!isOpen) v[L.resolution] = util.clip(o.note, 3900);
        }

        Object.keys(v).forEach((f) => {
          if (v[f] !== null && v[f] !== undefined) {
            try { rec.setValue({ fieldId: f, value: v[f] }); } catch (e) {
              log.error({ title: 'RB-IO-031 recordNoCall', details: (e && e.message) || String(e) }); /* skip */
            }
          }
        });

        const id = rec.save({ ignoreMandatoryFields: true });
        log.debug({
          title: 'RB recordNoCall ' + id,
          details: {
            recordType: unit.recordType, recordId: unit.recordId,
            uomId: unit.uomId || null, operation: o.operation,
            status: status, outcome: o.outcome || C.OUTCOME.SKIPPED, note: o.note
          }
        });
        return id;
      } catch (e) {
        log.error({ title: 'RB-IO-032 recordNoCall', details: e });
        return null;
      }
    };

    /**
     * Every address of this parent that the Middleware has accepted, newest
     * state first, keyed by the NetSuite address id.
     *
     * This is how a DELETED address is noticed. NetSuite gives no event for
     * "an address book line was removed" — the line is simply not there on the
     * next save. Comparing the lines that exist now against the ones the log
     * says were accepted is the only way to see the difference, and the log is
     * the only place that survives the line disappearing.
     *
     * Rows whose newest successful operation is Delete are left out: that
     * address has already been removed remotely and must not be deleted twice.
     *
     * @returns {Array<{nsAddressId:string, uuid:string, logNsId:string}>}
     */
    const syncedAddresses = (parentRecordType, parentRecordId) => {
      const out = [];
      const seen = {};
      if (!parentRecordType || !parentRecordId) return out;

      const prefix = String(parentRecordId) + '#addr:';
      try {
        const filters = [
          [L.recType, 'is', String(parentRecordType)], 'AND',
          [L.nsId, 'startswith', prefix], 'AND',
          [L.success, 'is', 'T']
        ];
        const typeId = lid(C.LIST.syncType, C.SYNCTYPE.ADDRESS);
        if (typeId) filters.push('AND', [L.type, 'anyof', typeId]);

        search.create({
          type: C.REC.LOG, filters: filters,
          columns: [
            search.createColumn({ name: 'internalid', sort: search.Sort.DESC }),
            L.nsId, L.uuid, L.operation
          ]
        }).run().each((r) => {
          const key = String(r.getValue(L.nsId) || '');
          if (!key || seen[key]) return true;          // newest row per address
          seen[key] = true;

          const op = String(r.getText(L.operation) || '');
          if (op === C.OPERATION.DELETE) return true;  // already removed

          out.push({
            logNsId: key,
            nsAddressId: key.slice(prefix.length),
            uuid: String(r.getValue(L.uuid) || '')
          });
          return true;
        });
      } catch (e) {
        log.error({ title: 'RB-IO-033 syncedAddresses', details: { context: 'RB syncedAddresses ' + parentRecordType + '/' + parentRecordId, error: e } });
      }

      log.debug({
        title: 'RB addresses previously accepted ' + parentRecordType + '/' + parentRecordId,
        details: { found: out.length, addresses: out }
      });
      return out;
    };

    const logApi = {
      resolveLogTarget, openCall, closeCall, closeSuccess, closeFailure,
      openDeferred, stampTry, exception, mergeDuplicates, lastSuccess,
      findOpenMain, closeStaleWorkItem, closeNoAction, parkUnsent,
      syncedUnitUuids, syncedAddresses, recordNoCall, closeNeedsReview,
      recordInbound
    };

    // ═══════════════════════════════════════════════════════════════════════════
    // client — the ONLY place N/https is called
    // ═══════════════════════════════════════════════════════════════════════════

    /**
     * Build the URL. Trims slashes and encodes path params, so a blank segment
     * can never produce `…/locations//storage_areas`.
     */
    const buildUrl = (endpoint, pathParams, cfg) => {
      const host = String(cfg.domain || '').replace(/\/+$/, '');
      const ver = String(cfg.version || '').replace(/^\/+|\/+$/g, '');
      let path = String(endpoint.path);

      path = path.replace(/\{(\w+)\}/g, (m, key) => {
        const v = pathParams && pathParams[key];
        if (util.blank(v)) throw new Error('Path parameter "' + key + '" is empty for ' + path);
        return encodeURIComponent(v);
      });

      return host + (ver ? '/' + ver : '') + path;
    };

    /**
     * The API key never appears in source or in a log. It is the script id of an
     * API Secret; SecureString substitutes the value inside the platform.
     */
    const secureValue = (cfg) => {
      const secretId = String(cfg.secret || '');
      if (!secretId) throw new Error('No API Secret configured (custrecord_jj_rb_cf_secret)');
      // return https.createSecureString({ input: '{key}' })
      //   .replaceAll({ input: '{key}', replacement: secretId });
      return https.createSecureString({ input: `{${secretId}}` });
    };

    /** Map an HTTP status onto a retry policy. §17.3. */
    const classify = (status) => {
      if (status === 401 || status === 403) return C.ERRCLASS.AUTH;
      if (status === 408 || status === 429) return C.ERRCLASS.RETRYABLE;
      if (status >= 500) return C.ERRCLASS.RETRYABLE;
      if (status === 422 || status === 409) return C.ERRCLASS.BUSINESS;
      if (status >= 400) return C.ERRCLASS.BUSINESS;
      return C.ERRCLASS.POISON;
    };

    const messageFrom = (parsed, raw) => {
      if (parsed) {
        if (parsed.message) return parsed.message;
        if (parsed.error) return typeof parsed.error === 'string'
          ? parsed.error : util.canonical(parsed.error);
        if (parsed.detail) return parsed.detail;
      }
      return util.clip(raw, 900);
    };

    /**
     * DID THE WORK HAPPEN? — asked of the response BODY, not the status line.
     *
     * A 2xx means the request arrived and was understood. It does NOT mean the
     * Middleware accepted the payload: like this SuiteApp's own RESTlets, it
     * answers 200 and puts its verdict in the body. Three possible answers:
     *
     *   explicit false   the body refused it. A FAILURE whatever the status
     *                    line said
     *   explicit true    the body accepted it
     *   no opinion       the body carries no verdict at all, so the status
     *                    code is the only evidence there is and it decides.
     *                    An endpoint that signals purely by status keeps
     *                    working exactly as before
     *
     * A 2xx carrying a body that is not JSON is NOT silently a success. That
     * is a proxy page, a login form or an error page, and reading it as
     * acceptance is how a whole day of syncs comes back green having gone
     * nowhere.
     */
    const FAIL_WORDS = ['error', 'failed', 'failure', 'rejected', 'invalid', 'declined'];
    const PASS_WORDS = ['ok', 'success', 'succeeded', 'created', 'updated', 'accepted', 'queued'];

    const verdict = (parsed, raw, transportOk) => {
      const yes = { ok: true, code: '', message: '' };
      const no = (code, message) => ({ ok: false, code: code, message: message });

      if (!parsed) {
        // An EMPTY body on a 2xx is a legitimate "accepted" — a DELETE
        // commonly answers that way — so it is allowed through.
        if (util.blank(String(raw || '').trim())) return yes;
        if (!transportOk) return yes;             // the status already decided
        return no('NON_JSON_RESPONSE',
          'The call returned a success status with a body that is not JSON, ' +
          'so nothing confirms the Middleware received it. That is usually a ' +
          'proxy, a login page or an error page. First 300 characters: ' +
          util.clip(raw, 300));
      }

      // 1. An explicit boolean verdict.
      const flag = (parsed.success !== undefined) ? parsed.success
        : (parsed.ok !== undefined) ? parsed.ok : undefined;
      if (flag !== undefined && !util.truthy(flag))
        return no(parsed.error_code || parsed.errorCode || 'PAYLOAD_REJECTED',
          messageFrom(parsed, raw));

      // 2. An error the body names, with or without a flag beside it.
      const errCode = parsed.error_code || parsed.errorCode || '';
      const hasErr = !!errCode ||
        (parsed.error !== undefined && !util.blank(parsed.error)) ||
        (Array.isArray(parsed.errors) && parsed.errors.length > 0);
      if (hasErr)
        return no(errCode || 'PAYLOAD_REJECTED', messageFrom(parsed, raw));

      // 3. A word in a status / result / state field.
      const word = String(parsed.status || parsed.result || parsed.state || '')
        .trim().toLowerCase();
      if (word && FAIL_WORDS.indexOf(word) !== -1)
        return no(errCode || 'PAYLOAD_REJECTED', messageFrom(parsed, raw));
      if (word && PASS_WORDS.indexOf(word) !== -1) return yes;

      // 4. No opinion. The status code stands on its own.
      return yes;
    };

    /**
     * Header NAMES in full, credential VALUES never.
     *
     * The execution log is readable by anyone with script-log access and
     * NetSuite keeps it for 30 days, so an Authorization value written into it
     * is a disclosed credential — not a style problem.
     */
    const SECRET_HEADERS = ['authorization', 'proxy-authorization', 'cookie',
      'x-api-key', 'apikey', 'api-key', 'x-auth-token', 'token'];

    const redactHeaders = (headers, cfg) => {
      const named = String((cfg && cfg.authHeader) || 'Authorization').toLowerCase();
      const out = {};
      Object.keys(headers || {}).forEach((k) => {
        const lk = String(k).toLowerCase();
        out[k] = (lk === named || SECRET_HEADERS.indexOf(lk) !== -1)
          ? '[redacted]' : headers[k];
      });
      return out;
    };

    /**
     * One call. One log record. Always returns a closed call object — never
     * `false`, so no caller can read `.code` off a boolean.
     */
    const call = (o) => {
      log.debug("In call() for " + o.endpoint.method + " " + o.endpoint.path, {
        pathParams: o.pathParams, payload: o.payload, request: o.body,
        correlation: o.correlation, requestUuid: o.requestUuid
      });
      const cfg = o.cfg;

      // ── The gate comes first. Before the timeout, before capture, before
      //    https.request. One gate, inside the client, unbypassable: a new
      //    record type gets it for free and no developer can forget it.
      const gate = envGate(cfg);

      // Decide BEFORE the row is created whether a call will happen at all.
      // A row for a call that never goes out must not spend an attempt, must
      // not read as attempt 1, and must not flip its parent to 'Retrying'.
      const noCall = !gate.allowed || !!cfg.killswitch || !!cfg.dryRun;
      if (noCall) {
        log.audit({
          title: 'RB no call will be made',
          details: {
            envGateAllowed: gate.allowed, gateReason: gate.reason || null,
            killswitch: !!cfg.killswitch, dryRun: !!cfg.dryRun,
            recordType: o.unit && o.unit.recordType,
            recordId: o.unit && o.unit.recordId
          }
        });
      }

      let url;
      try {
        url = buildUrl(o.endpoint, o.pathParams, cfg);
      } catch (e) {
        log.error({ title: 'RB-IO-034 call', details: (e && e.message) || String(e) });
        const bad = openCall(o.target, {
          entry: o.entry, unit: o.unit, cfg: cfg, operation: o.operation,
          trigger: o.trigger, endpoint: String(o.endpoint.path), method: o.endpoint.method,
          payload: o.payload, request: o.body, correlation: o.correlation,
          requestUuid: o.requestUuid, noCall: noCall
        });
        return closeCall(bad, {
          outcome: C.OUTCOME.FAILURE,
          errorClass: C.ERRCLASS.BUSINESS, errorCode: 'BAD_PATH_PARAM',
          errorMessage: e.message
        });
      }

      const logRec = openCall(o.target, {
        entry: o.entry, unit: o.unit, cfg: cfg, operation: o.operation,
        trigger: o.trigger, endpoint: url, method: o.endpoint.method,
        payload: o.payload, request: o.body, correlation: o.correlation,
        requestUuid: o.requestUuid, noCall: noCall
      });

      if (!gate.allowed) {
        // Exactly a dry run: built, stringified, validated, logged — nothing sent.
        // Not an error: it does not increment retries and does not enter the
        // failure worklist.
        log.audit({ title: 'RB ENV GATE — call suppressed', details: gate });
        return closeCall(logRec, {
          outcome: C.OUTCOME.DRY_RUN, suppressed: true,
          errorCode: 'ENV_GATE', errorMessage: gate.reason
        });
      }

      if (cfg.killswitch)
        return closeCall(logRec, {
          outcome: C.OUTCOME.SKIPPED, durationMs: 0,
          errorClass: C.ERRCLASS.RETRYABLE, errorCode: 'KILLSWITCH',
          errorMessage: 'Kill switch is on; no call was made.'
        });

      if (cfg.dryRun)
        return closeCall(logRec, {
          outcome: C.OUTCOME.DRY_RUN, durationMs: 0, errorCode: 'DRY_RUN',
          errorMessage: 'Dry-run mode is on; the payload was built and stored ' +
            'but nothing was sent.'
        });

      const headers = {
        'Content-Type': cfg.contentType || 'application/x-www-form-urlencoded',
        'Accept': 'application/json'
      };
      // Stored on the log row by closeCall. Redacted here, at the one place
      // that knows which header carries the credential, so no exit path can
      // write a raw secret. Set before the auth try/catch: a NO_SECRET
      // failure still wants the headers that were about to be sent.
      logRec.redactedHeaders = redactHeaders(headers, cfg);
      try {
        // headers[cfg.authHeader || 'Authorization'] = secureValue(cfg);
        headers[cfg.authHeader || 'Authorization'] = String(cfg.secret || '');;
      } catch (e) {
        log.error({ title: 'RB-IO-035 call', details: (e && e.message) || String(e) });
        return closeCall(logRec, {
          outcome: C.OUTCOME.FAILURE,
          errorClass: C.ERRCLASS.AUTH, errorCode: 'NO_SECRET', errorMessage: e.message
        });
      }

      const noBody = o.endpoint.method === 'GET' || o.endpoint.method === 'DELETE';
      const started = Date.now();
      let res = null, thrown = null;

      try {
        log.audit("Requesting " + o.endpoint.method + " " + url, {
          headers: redactHeaders(headers, cfg),
          body: noBody ? undefined : util.encodeBody(o.body, cfg),
          timeout: (Number(cfg.timeout) || 8) * 1000
        });

        // TODO: The following is a stub for testing the call() function without making an actual HTTP request. In a real environment, the https.request code should be uncommented and used instead.
        // let testApiResponse = 'success';
        // if (testApiResponse === 'success') {
        //   res = { code: 200, body: JSON.stringify({ success: true, uuid: o.body?.custom_uuid || util.uuid() }) };
        // } else if (testApiResponse === 'error') {
        //   res = { code: 500, body: JSON.stringify({ success: false }) };
        // }

        // TODO: Uncomment the following code when running in a real environment with the https module available
        res = https.request({
          method: o.endpoint.method,
          url: url,
          headers: headers,
          body: noBody ? undefined : util.encodeBody(o.body, cfg),
          timeout: (Number(cfg.timeout) || 8) * 1000        // ALWAYS set
        });
        log.debug("Response", { code: res.code, body: res.body });
      } catch (e) {
        log.error({ title: 'RB-IO-036 call', details: (e && e.message) || String(e) }); thrown = e;
      }

      const ms = Date.now() - started;

      if (thrown)
        return closeCall(logRec, {
          outcome: C.OUTCOME.FAILURE, durationMs: ms,
          errorClass: C.ERRCLASS.RETRYABLE, errorCode: 'NO_RESPONSE',
          errorMessage: thrown.message || String(thrown)
        });

      const status = Number(res.code);
      const transportOk = status >= 200 && status < 300;   // the whole 2xx family
      const parsed = util.safeJson(res.body);

      // ══ THE BODY GETS A VOTE, AND WHEN IT HAS ONE IT WINS ════════════════
      //
      // A 2xx says the REQUEST arrived. It does not say the WORK was done.
      // The Middleware answers 200 and puts its verdict in the body — the
      // same convention this SuiteApp's own RESTlets use.
      //
      // Deciding on the status code alone marked a REFUSED payload as
      // Success, and the damage was not the log row. writeBackSuccess then
      // stored that payload as "what the Middleware has", cleared the error
      // and stamped the record Synced — so the next save compared equal and
      // never called again. One refusal, silent for ever.
      const v = verdict(parsed, res.body, transportOk);
      const ok = transportOk && v.ok;

      const closed = {
        outcome: ok ? C.OUTCOME.SUCCESS : C.OUTCOME.FAILURE,
        httpStatus: status, durationMs: ms
      };
      if (capturing(cfg, 'response') || !ok)
        closed.response = util.clip(res.body, Number(cfg.payloadCap) || 100000);
      if (ok) {
        closed.uuid = parsed && (parsed.uuid || (parsed.data && parsed.data.uuid));
      } else if (!transportOk) {
        closed.errorClass = classify(status);
        closed.errorCode = 'HTTP_' + status;
        closed.errorMessage = messageFrom(parsed, res.body);
      } else {
        // 2xx, and the body refused it. BUSINESS, not Retryable: the identical
        // payload sent again earns the identical refusal, so a retry loop
        // cannot win and would only burn attempts and fill the worklist. It
        // needs a person, and the work item says so.
        closed.errorClass = C.ERRCLASS.BUSINESS;
        closed.errorCode = util.clip(v.code || 'PAYLOAD_REJECTED', 60);
        closed.errorMessage = v.message || messageFrom(parsed, res.body);
        log.error({
          title: 'RB-IO-038 call payload refused on a 2xx',
          details: {
            httpStatus: status,
            errorCode: closed.errorCode,
            errorMessage: closed.errorMessage,
            effect: 'Recorded as a FAILURE. The record is NOT marked synced, ' +
              'its stored payload is left alone and its error is kept, so the ' +
              'next save sends again instead of comparing equal and skipping.'
          }
        });
      }

      log.debug("Call closed", { logRec, closed });

      const result = closeCall(logRec, closed);
      result.body = parsed;
      // Store the raw response on the record too, when capture allows it.
      if (closed.response) {
        try {
          util.writeFields(C.REC.LOG, logRec.id, { [L.response]: closed.response }, { ignoreMandatoryFields: true });
        } catch (e) {
          log.error({ title: 'RB-IO-037 call', details: (e && e.message) || String(e) }); /* non-fatal */
        }
      }
      log.debug("Returning result from call()", { result });
      return result;
    };

    const client = { call, envGate, buildUrl };

    // Exported as `logIo`, not `log`. A consumer that destructures `log` from
    // this module shadows the SuiteScript global of the same name and loses
    // log.debug / log.audit / log.error. `log` is kept as an alias so nothing
    // that still asks for it breaks.
    return { logIo: logApi, log: logApi, client };
  });

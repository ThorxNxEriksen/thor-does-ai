// Register hours in Workday's Enter My Time with the same HTTP calls the page makes, no clicking.
// Run it with the Playwright MCP's browser_run_code_unsafe while the browser shows Enter My Time
// (address /<tenant>/d/task/<id>.htmld). Pass the whole file as `code`, with the INPUT object at the
// bottom replaced. The session cookies and Workday's session token never leave the page.
//
// INPUT: { dryRun, entries: [{ date: 'YYYY-MM-DD', project: '<project number>', hours, comment?, again? }] }
//   dryRun  true: open each day's dialog, find the project, set hours and comment, and stop before OK.
//           Nothing is saved. Returns what would be saved and what the day already holds.
//   project searched in the Time Type picker; it must match exactly one bookable item.
//   again   true to allow a second entry on a project the day already has.
// Or { check: ['YYYY-MM-DD', ...] } to only read days back (total, entries, page errors). Read-only.
async (page) => page.evaluate(async (input) => {
  const path = location.pathname.match(/^\/([^/]+)\/d\/(task\/[^/]+)\.htmld$/);
  if (!path) throw new Error('Open Enter My Time first: the address must look like /<tenant>/d/task/<id>.htmld');
  const [, tenant, task] = path;
  if (!input?.entries?.length && !input?.check?.length) throw new Error('No entries given');
  for (const date of input.check ?? []) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Bad date "${date}": use YYYY-MM-DD`);
  }
  for (const e of input.entries ?? []) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(e.date ?? '')) throw new Error(`Bad date "${e.date}": use YYYY-MM-DD`);
    if (!(Number(e.hours) > 0)) throw new Error(`Bad hours "${e.hours}" for ${e.date}`);
    if (!String(e.project ?? '').trim()) throw new Error(`No project for ${e.date}`);
  }

  const rid = () => crypto.randomUUID().replace(/-/g, '');
  let secureToken;
  const getJ = async (url) => {
    const r = await fetch(`${url}${url.includes('?') ? '&' : '?'}clientRequestID=${rid()}`,
      { credentials: 'include', headers: { Accept: 'application/json' } });
    const j = JSON.parse(await r.text());
    secureToken = j.sessionSecureToken ?? secureToken;
    return j;
  };
  const post = async (url, fields) => {
    const r = await fetch(`${url}.htmld`, { method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams([...fields, ['sessionSecureToken', secureToken], ['clientRequestID', rid()]]) });
    const text = await r.text();
    // Workday reports a system error as XML with HTTP 200.
    if (text.includes('System_Error')) throw new Error('Workday: ' + (text.match(/<wml:Message>([^<]*)/)?.[1] ?? text.slice(0, 200)));
    return JSON.parse(text);
  };
  // Widget ids move between dialogs, so every field is found by its propertyName.
  const all = (o, out = []) => { if (o && typeof o === 'object') { if (o.propertyName) out.push(o); Object.values(o).forEach(v => all(v, out)); } return out; };
  const field = (o, prop, widget) => all(o).find(x => x.propertyName === prop && (!widget || x.widget === widget));
  const errorsIn = (o, out = []) => {
    if (o && typeof o === 'object') {
      if (Array.isArray(o.errors)) out.push(...o.errors.map(x => x.message ?? x.text ?? JSON.stringify(x)));
      Object.values(o).forEach(v => errorsIn(v, out));
    }
    return out;
  };
  const textOf = (x) => x?.value ?? x?.text ?? '';

  // The calendar week holding `date`: start at this week, step with Previous/Next Week.
  const weekOf = async (date) => {
    let root = await getJ(`/${tenant}/${task}.htmld`);
    for (let hops = 0; hops <= 10; hops++) {
      const cal = root.body?.children?.find(c => c.widget === 'calendar');
      if (!cal?.dayInfo) throw new Error('This page is not the Enter My Time calendar');
      const day = cal.dayInfo.find(d => d.date.value.V.startsWith(date));
      if (day) {
        const entries = (cal.consolidatedList?.children ?? []).filter(x => x.date?.text === day.date.text)
          .map(x => ({ title: textOf(x.title), hours: x.quantity?.text ?? x.quantity?.value, status: textOf(x.style) }));
        const pageErrors = root.body.children.flatMap(c => c.exceptions ?? []).map(x => x.message ?? x.text ?? JSON.stringify(x));
        return { day, entries, pageErrors, total: day.totalForDay?.text ?? '0' };
      }
      const forward = date > cal.endDate.value.V.slice(0, 10);   // ISO dates compare as strings
      root = await getJ((forward ? cal.nextButton : cal.previousButton).uri + '.htmld');
    }
    throw new Error(`${date} is more than 10 weeks from today`);
  };

  // Read days back: total, entries, and the week's page errors (a missing mandatory comment or a
  // day with absence whose hours plus absence exceed the scheduled day shows up only here, not at OK).
  const readBack = async (dates) => {
    const days = [];
    for (const date of [...new Set(dates)]) {
      const { total, entries, pageErrors } = await weekOf(date);
      days.push({ date, total, entries, pageErrors });
    }
    return days;
  };
  if (input.check?.length) return { days: await readBack(input.check) };

  const results = [];
  for (const e of input.entries) {
    const { day, entries: before } = await weekOf(e.date);
    const enterTime = day.children?.[0]?.children?.find(b => b.label === 'Enter Time');
    if (!enterTime) throw new Error(`${e.date}: no Enter Time on this day (week submitted or locked?)`);

    const dialog = await post(enterTime.uri, []);
    const flow = [['_flowExecutionKey', dialog.flowExecutionKey]];
    const timeType = field(dialog, 'wd:Time_Type_Prompt_for_Time_Tracking--IS')?.id;
    const okRef = field(dialog, 'wd:OK')?.id ?? '';
    if (field(dialog, 'wd:Date')?.text !== day.date.text || !timeType || !/^\d+\/wd:OK$/.test(okRef)) {
      throw new Error(`${e.date}: the Enter Time dialog did not look as expected`);
    }

    const search = await post(`/${tenant}/prompt/${dialog.pageContextId}/${timeType}`,
      [...flow, ['_eventId_prompt', timeType], ['q', String(e.project).trim()]]);
    const items = search.items ?? [];
    if (items.length !== 1) {
      throw new Error(`"${e.project}" matched ${items.length} time types` +
        (items.length ? `: ${items.map(i => i.text).join(' | ')}` : '') + '. Use the full project number.');
    }
    const { instanceId: iid, text: timeTypeText } = items[0];
    const twin = before.find(x => x.title && timeTypeText.includes(x.title));
    if (twin && !e.again) {
      throw new Error(`${e.date} already has ${twin.hours} h on "${twin.title}". Pass again: true to add another entry.`);
    }

    const picked = await post(`/${tenant}/flowController`, [...flow, ['_eventId_add', timeType], [timeType, iid],
      [`${iid}_DID`, timeTypeText], [`${iid}_IID`, iid], [`${iid}_V`, '1'], [`${iid}_PV`, '1']]);
    const hoursId = field(picked, 'wd:Time_Block_Reported_Quantity', 'numberInput')?.id;
    if (!hoursId) throw new Error(`${e.date}: no Hours field after picking ${timeTypeText}`);
    const steps = [await post(`/${tenant}/flowController`, [...flow, [hoursId, String(e.hours)], ['_eventId_validate', hoursId]])];
    if (e.comment) {
      const commentId = field(dialog, 'wd:Comment')?.id;
      if (!commentId) throw new Error(`${e.date}: no Comment field in the dialog`);
      steps.push(await post(`/${tenant}/flowController`, [...flow, [commentId, e.comment], ['_eventId_validate', commentId]]));
    }
    const fieldErrors = steps.flatMap(s => errorsIn(s));
    if (fieldErrors.length) throw new Error(`${e.date}: Workday refused the entry: ${fieldErrors.join('; ')}`);

    const result = { date: e.date, timeType: timeTypeText, hours: e.hours, comment: e.comment ?? '', dayHadBefore: before };
    if (!input.dryRun) {
      const changeSummary = '<wml:Change_Summary xmlns:wml="http://www.workday.com/ns/model/1.0" xmlns:wd="urn:com.workday/bsvc" ' +
        `xmlns:nyw="urn:com.netyourwork/aod"><wd:OK Ref="${okRef}" Replaced=""><V>1</V></wd:OK></wml:Change_Summary>`;
      // OK's event id is the OK field's number + 3, seen on every dialog so far.
      const saved = await post(`/${tenant}/flowController`,
        [...flow, ['_eventId_submit', String(Number(okRef.split('/')[0]) + 3)], ['change-summary', changeSummary]]);
      const title = textOf(saved.title) || saved.title;
      if (title !== 'Time Block In/Out Saved') throw new Error(`${e.date}: not saved (${title || errorsIn(saved).join('; ') || 'no title'})`);
      result.saved = true;
    }
    results.push(result);
  }

  if (input.dryRun) return { dryRun: true, wouldSave: results };
  return { saved: results, days: await readBack(input.entries.map(e => e.date)) };
}, /* INPUT */ { dryRun: true, entries: [] })

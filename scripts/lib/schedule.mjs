export function checkSchedule(policy, rrule) {
  const pairs = rrule.replace(/^RRULE:/, '').split(';').map(pair => pair.split('='));
  const allowed = new Set(['FREQ','BYHOUR','BYMINUTE','BYSECOND','INTERVAL']);
  if (pairs.some(pair => pair.length !== 2 || !allowed.has(pair[0]) || !pair[1])
    || new Set(pairs.map(pair=>pair[0])).size !== pairs.length) return false;
  const fields = Object.fromEntries(pairs);
  const actual = (fields.BYHOUR ?? '').split(',').map(Number).sort((a,b) => a-b);
  const expected = [...policy.schedule.scheduler_hours].sort((a,b) => a-b);
  return fields.FREQ === 'DAILY' && fields.BYMINUTE === '0'
    && JSON.stringify(actual) === JSON.stringify(expected)
    && (!fields.BYSECOND || fields.BYSECOND === '0')
    && !fields.BYDAY && (!fields.INTERVAL || fields.INTERVAL === '1');
}

export const REGULAR_CLOSE_FILE = 'HARVESTER_REGULAR_CLOSE_LATEST.json';
const SCHEMA = 'harvester-regular-close-v1';
const PROVIDER = 'YFINANCE_UNADJUSTED_REGULAR_DAILY';
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const HASH = /^[a-f0-9]{64}$/;
const EXCEPTIONS = new Set(['NO_EXPECTED_SESSION_BAR','INVALID_CLOSE_OR_VOLUME']);
const MIN_FRACTION = .98;
const MIN_BUFFER_MS = 15 * 60_000;
const NY = new Intl.DateTimeFormat('en-US',{year:'numeric',month:'2-digit',day:'2-digit',timeZone:'America/New_York'});

const instant = value => typeof value==='string' && UTC.test(value) ? Date.parse(value) : NaN;
const day = value => {
  const parts = Object.fromEntries(NY.formatToParts(new Date(value)).map(({type,value}) => [type,value]));
  return [parts.year,parts.month,parts.day].join('-');
};
const lookup = (o,k) => Object.hasOwn(o,k) ? o[k] : undefined;
const object = o => o && typeof o==='object' && !Array.isArray(o);
const positive = x => Number.isFinite(x) && x > 0;
const symbol = row => String(row?.symbol ?? '').trim().toUpperCase();

function windowMatches({schemaVersion,provider,session,previousSession,closedAt,validUntil,observedAt}, now) {
  const [close, until, collected, current] = [closedAt,validUntil,observedAt,now].map(instant);
  return schemaVersion===SCHEMA && provider===PROVIDER &&
    DATE.test(session ?? '') && DATE.test(previousSession ?? '') && previousSession < session &&
    [close,until,collected,current].every(Number.isFinite) && day(close)===session &&
    until>close && until-close<=7*86_400_000 && day(until)>session &&
    collected>=close+MIN_BUFFER_MS && collected<=current && current<until;
}

export function regularCloseEvidenceValid(e, now) {
  return Boolean(object(e) && windowMatches(e,now) && HASH.test(e.contentSha256 ?? '') &&
    [e.universeCount,e.pricedCount,e.excludedCount].every(Number.isSafeInteger) &&
    e.pricedCount>0 && e.excludedCount>=0 && e.universeCount===e.pricedCount+e.excludedCount &&
    e.pricedCount/e.universeCount>=MIN_FRACTION);
}

export function applyRegularCloseSnapshot(rows, snapshot, contentSha256, now) {
  if (!object(snapshot) || !windowMatches(snapshot,now) || !HASH.test(contentSha256 ?? '')) {
    throw new Error('REGULAR_CLOSE_SNAPSHOT_WINDOW_OR_ID_INVALID');
  }
  const {quotes,exceptions}=snapshot;
  if (!object(quotes) || !object(exceptions) || !Array.isArray(rows)) throw new Error('REGULAR_CLOSE_SNAPSHOT_SCOPE_INVALID');
  const expected=new Set(rows.map(symbol));
  const keys=[...Object.keys(quotes),...Object.keys(exceptions)];
  if (expected.has('') || expected.size!==rows.length || keys.length!==expected.size ||
      new Set(keys).size!==keys.length || keys.some(s=>!expected.has(s)) || snapshot.universeCount!==rows.length) {
    throw new Error('REGULAR_CLOSE_SNAPSHOT_SCOPE_INVALID');
  }
  for (const q of Object.values(quotes)) {
    if (!object(q) || q.session!==snapshot.session || !positive(q.close) || !Number.isSafeInteger(q.volume) ||
        q.volume<=0 || (q.previousClose!=null && !positive(q.previousClose))) throw new Error('REGULAR_CLOSE_QUOTE_INVALID');
  }
  if (Object.values(exceptions).some(reason=>!EXCEPTIONS.has(reason))) throw new Error('REGULAR_CLOSE_SNAPSHOT_SCOPE_INVALID');
  const pricedCount=Object.keys(quotes).length;
  if (!pricedCount) throw new Error('REGULAR_CLOSE_NO_PRICES');
  if (pricedCount/rows.length < MIN_FRACTION) throw new Error('REGULAR_CLOSE_COVERAGE_HOLD');
  const evidence={
    schemaVersion:snapshot.schemaVersion,provider:snapshot.provider,session:snapshot.session,
    previousSession:snapshot.previousSession,closedAt:snapshot.closedAt,validUntil:snapshot.validUntil,
    observedAt:snapshot.observedAt,contentSha256,universeCount:rows.length,pricedCount,excludedCount:rows.length-pricedCount
  };
  return {evidence,rows:rows.map(row=>{
    const q=lookup(quotes,symbol(row));
    if (!q) return {...row,analysisEligible:false,price:0,volume:0,prevClose:0,change:0,changeAmount:0,
      changeSource:'MISSING',changeStatus:'MISSING',quoteTimestamp:null,quoteAsOf:null,quoteSource:null,quoteRetrievedAt:null,
      quoteFreshnessStatus:'MISSING',quoteEvidenceStatus:'QUOTE_SOURCE_MISSING',
      evidenceQualityStatus:'EVIDENCE_PARTIAL', evidenceQualityReasons:[...(row.evidenceQualityReasons ?? []), 'REGULAR_CLOSE_MISSING'],
      regularCloseSession:snapshot.session,regularCloseStatus:lookup(exceptions,symbol(row))};
    const prev=q.previousClose ?? 0;
    return {...row,price:q.close,volume:q.volume,prevClose:prev,
      change:prev ? Number(((q.close-prev)/prev*100).toFixed(2)) : 0,
      changeAmount:prev ? Number((q.close-prev).toFixed(4)) : 0,
      changeSource:prev?'QUOTE':'MISSING',changeStatus:prev?'RECEIVED':'MISSING',
      quoteTimestamp:Math.trunc(instant(snapshot.closedAt)/1000),quoteAsOf:snapshot.closedAt,
      quoteSource:PROVIDER,quoteRetrievedAt:snapshot.observedAt,
      quoteFreshnessStatus:'FRESH',quoteEvidenceStatus:'QUOTE_EVIDENCE_VERIFIED',
      regularCloseSession:snapshot.session,regularCloseStatus:'VERIFIED_REGULAR_CLOSE'};
  })};
}

export function regularCloseRowsValid(e, universe, eligible, generatedAt) {
  return regularCloseEvidenceValid(e,generatedAt) && universe.length===e.universeCount &&
    universe.every(row=>row.regularCloseSession===e.session &&
      (row.regularCloseStatus==='VERIFIED_REGULAR_CLOSE' ? positive(row.price)&&row.quoteSource===PROVIDER&&row.quoteAsOf===e.closedAt
        : EXCEPTIONS.has(row.regularCloseStatus)&&row.analysisEligible===false&&row.price===0)) &&
    universe.filter(row=>row.regularCloseStatus==='VERIFIED_REGULAR_CLOSE').length===e.pricedCount &&
    eligible.every(row=>row.regularCloseSession===e.session&&row.regularCloseStatus==='VERIFIED_REGULAR_CLOSE'&&row.quoteAsOf===e.closedAt);
}

export const REGULAR_CLOSE_FILE = 'HARVESTER_REGULAR_CLOSE_LATEST.json';
const SCHEMA = 'harvester-regular-close-v2';
const PROVIDER = 'ALPACA_SIP_PRIMARY_OFFICIAL_M';
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const HASH = /^[a-f0-9]{64}$/;
const EXCEPTIONS = new Set(['PRIMARY_LISTING_UNKNOWN','PRIMARY_CLOSE_NOT_OBSERVED','PRIMARY_CLOSE_CONFLICT','PRIMARY_PROVIDER_ERROR']);
const REFERENCE = 'ALPACA_SIP_UNADJUSTED_DAILY_REFERENCE';
const VOLUME = 'SIP_DAILY_REPORTED_VOLUME';
const EXCH = /^[QNAFPMVZL]$/;
const EVENT_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const eventTime = x => typeof x==='string' && EVENT_UTC.test(x) ? Date.parse(x) : NaN;
const nullableVolume = x => x===null || (Number.isSafeInteger(x)&&x>=0);
const listingHashes = x => object(x) && Object.keys(x).length===2 && HASH.test(x.nasdaq ?? '') && HASH.test(x.other ?? '');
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
    Number.isSafeInteger(e.referenceOnlyCount) && e.referenceOnlyCount>=0 && e.referenceOnlyCount<=e.excludedCount &&
    listingHashes(e.listingSha256) && e.pricedCount>0 && e.excludedCount>=0 && e.universeCount===e.pricedCount+e.excludedCount &&
    e.pricedCount/e.universeCount>=MIN_FRACTION);
}

export function applyRegularCloseSnapshot(rows, snapshot, contentSha256, now) {
  if (!object(snapshot) || !windowMatches(snapshot,now) || !HASH.test(contentSha256 ?? '')) {
    throw new Error('REGULAR_CLOSE_SNAPSHOT_WINDOW_OR_ID_INVALID');
  }
  const {quotes,exceptions,referenceQuotes,listingSha256}=snapshot;
  if (!object(quotes) || !object(exceptions) || !object(referenceQuotes) || !listingHashes(listingSha256) || !Array.isArray(rows)) throw new Error('REGULAR_CLOSE_SNAPSHOT_SCOPE_INVALID');
  const expected=new Set(rows.map(symbol));
  const keys=[...Object.keys(quotes),...Object.keys(exceptions)];
  if (expected.has('') || expected.size!==rows.length || keys.length!==expected.size ||
      new Set(keys).size!==keys.length || keys.some(s=>!expected.has(s)) || snapshot.universeCount!==rows.length) {
    throw new Error('REGULAR_CLOSE_SNAPSHOT_SCOPE_INVALID');
  }
  for (const q of Object.values(quotes)) {
    const t=eventTime(q?.eventAt);
    if (!object(q) || q.session!==snapshot.session || !positive(q.close) || !nullableVolume(q.volume) ||
        (q.volume===null ? q.volumeSource!==null : q.volumeSource!==VOLUME) ||
        q.previousClose!==null || !EXCH.test(q.venue ?? '') || !HASH.test(q.eventSha256 ?? '') ||
        !Number.isFinite(t) || day(t)!==snapshot.session || t<instant(snapshot.closedAt) || t>instant(snapshot.observedAt))
      throw new Error('REGULAR_CLOSE_QUOTE_INVALID');
  }
  for (const [s,ref] of Object.entries(referenceQuotes)) {
    if (!Object.hasOwn(exceptions,s) || !object(ref) || ref.source!==REFERENCE || ref.session!==snapshot.session ||
        !positive(ref.close) || !Number.isSafeInteger(ref.volume) || ref.volume<=0)
      throw new Error('REGULAR_CLOSE_REFERENCE_INVALID');
  }
  if (Object.values(exceptions).some(reason=>!EXCEPTIONS.has(reason))) throw new Error('REGULAR_CLOSE_SNAPSHOT_SCOPE_INVALID');
  if (snapshot.volumeFetchErrorCount!==0 || Object.values(exceptions).some(r=>r==='PRIMARY_PROVIDER_ERROR'||r==='PRIMARY_CLOSE_CONFLICT'))
    throw new Error('REGULAR_CLOSE_PROVIDER_HOLD');
  const pricedCount=Object.keys(quotes).length;
  if (!pricedCount) throw new Error('REGULAR_CLOSE_NO_PRICES');
  if (pricedCount/rows.length < MIN_FRACTION) throw new Error('REGULAR_CLOSE_COVERAGE_HOLD');
  const evidence={
    schemaVersion:snapshot.schemaVersion,provider:snapshot.provider,session:snapshot.session,
    previousSession:snapshot.previousSession,closedAt:snapshot.closedAt,validUntil:snapshot.validUntil,
    observedAt:snapshot.observedAt,contentSha256,universeCount:rows.length,pricedCount,excludedCount:rows.length-pricedCount,
    referenceOnlyCount:Object.keys(referenceQuotes).length,listingSha256
  };
  return {evidence,rows:rows.map(row=>{
    const q=lookup(quotes,symbol(row));
    if (!q) return {...row,analysisEligible:false,price:0,volume:0,prevClose:0,change:0,changeAmount:0,
      changeSource:'MISSING',changeStatus:'MISSING',quoteTimestamp:null,quoteAsOf:null,quoteSource:null,quoteRetrievedAt:null,
      quoteFreshnessStatus:'MISSING',quoteEvidenceStatus:'QUOTE_SOURCE_MISSING',
      evidenceQualityStatus:'EVIDENCE_PARTIAL', evidenceQualityReasons:[...(row.evidenceQualityReasons ?? []), 'REGULAR_CLOSE_MISSING'],
      regularCloseReference:lookup(referenceQuotes,symbol(row))??null,
      regularCloseSession:snapshot.session,regularCloseStatus:lookup(exceptions,symbol(row))};
    const prev=q.previousClose ?? 0;
    return {...row,price:q.close,volume:q.volume??0,prevClose:prev,
      analysisEligible:row.analysisEligible===true && q.volume>0,
      regularCloseVenue:q.venue,regularCloseEventAt:q.eventAt,regularCloseEventSha256:q.eventSha256,
      regularCloseVolumeSource:q.volumeSource,regularCloseReference:null,
      change:prev ? Number(((q.close-prev)/prev*100).toFixed(2)) : 0,
      changeAmount:prev ? Number((q.close-prev).toFixed(4)) : 0,
      changeSource:prev?'QUOTE':'MISSING',changeStatus:prev?'RECEIVED':'MISSING',
      quoteTimestamp:Math.trunc(eventTime(q.eventAt)/1000),quoteAsOf:snapshot.closedAt,
      quoteSource:PROVIDER,quoteRetrievedAt:snapshot.observedAt,
      quoteFreshnessStatus:'FRESH',quoteEvidenceStatus:'QUOTE_EVIDENCE_VERIFIED',
      regularCloseSession:snapshot.session,regularCloseStatus:'VERIFIED_REGULAR_CLOSE'};
  })};
}

export function regularCloseRowsValid(e, universe, eligible, generatedAt) {
  const verified = row => {
    const t=eventTime(row.regularCloseEventAt);
    return row.regularCloseStatus==='VERIFIED_REGULAR_CLOSE' && positive(row.price) &&
      row.quoteSource===PROVIDER && row.quoteAsOf===e.closedAt && EXCH.test(row.regularCloseVenue ?? '') &&
      HASH.test(row.regularCloseEventSha256 ?? '') && Number.isFinite(t) && day(t)===e.session &&
      t>=instant(e.closedAt) && t<=instant(e.observedAt) && (row.analysisEligible!==true || row.volume>0) &&
      row.regularCloseReference===null;
  };
  const fallback = row => {
    const ref=row.regularCloseReference;
    return EXCEPTIONS.has(row.regularCloseStatus) && !['PRIMARY_PROVIDER_ERROR','PRIMARY_CLOSE_CONFLICT'].includes(row.regularCloseStatus) &&
      row.analysisEligible===false && row.price===0 && (ref===null || (object(ref) && ref.source===REFERENCE &&
        ref.session===e.session && positive(ref.close) && Number.isSafeInteger(ref.volume) && ref.volume>0));
  };
  return regularCloseEvidenceValid(e,generatedAt) && universe.length===e.universeCount &&
    universe.every(row=>row.regularCloseSession===e.session && (verified(row)||fallback(row))) &&
    universe.filter(verified).length===e.pricedCount &&
    universe.filter(row=>row.regularCloseReference!==null).length===e.referenceOnlyCount &&
    eligible.every(row=>row.regularCloseSession===e.session&&verified(row)&&row.analysisEligible===true);
}

import assert from 'node:assert/strict';
import fs from 'node:fs';
import {applyRegularCloseSnapshot, regularCloseEvidenceValid} from '../services/stage0RegularClose.mjs';

const expected = '2026-12-02';
const observed = '2026-12-02T21:18:00Z';
const validUntil = '2026-12-03T21:00:00Z';
const now = '2026-12-03T00:00:00Z';
const mark = {venue:'Q',eventAt:'2026-12-02T21:00:00.123456789Z',eventSha256:'b'.repeat(64),volumeSource:'SIP_DAILY_REPORTED_VOLUME'};
const snapshot = {
 schemaVersion:'harvester-regular-close-v2', session:expected, closedAt:'2026-12-02T21:00:00Z',
 observedAt:observed, validUntil, previousSession:'2026-12-01', provider:'ALPACA_SIP_PRIMARY_OFFICIAL_M',
 universeCount:2, listingSha256:{nasdaq:'a'.repeat(64),other:'b'.repeat(64)},volumeFetchErrorCount:0,
 quotes:{A:{...mark,session:expected,close:12,previousClose:null,volume:300}},
 exceptions:{B:'PRIMARY_CLOSE_NOT_OBSERVED'},referenceQuotes:{B:{session:expected,close:9,volume:100,source:'ALPACA_SIP_UNADJUSTED_DAILY_REFERENCE'}}
};
const digest='a'.repeat(64);
const extras = Array.from({length:48},(_,i)=>({symbol:'Z'+i,price:1,analysisEligible:true}));
const refs = Object.fromEntries(extras.map(({symbol})=>[symbol,{...mark,session:expected,close:11,previousClose:null,volume:100}]));
snapshot.universeCount=50;
Object.assign(snapshot.quotes,refs);
const legacy = [{symbol:'A', price:8, quoteAsOf:'2026-12-01T21:00:00Z', analysisEligible:true},
                {symbol:'B', price:9, analysisEligible:true}, ...extras];
const joined=applyRegularCloseSnapshot(legacy,snapshot,digest,now);
assert.equal(joined.rows[0].price,12);
assert.equal(joined.rows[0].changeStatus,'MISSING');
assert.equal(joined.rows[1].regularCloseReference.close,9);
assert.equal(joined.evidence.referenceOnlyCount,1);
const halted=applyRegularCloseSnapshot(legacy,{...snapshot,quotes:{...snapshot.quotes,A:{...snapshot.quotes.A,volume:0}}},digest,now);
assert.equal(halted.rows[0].price,12);
assert.equal(halted.rows[0].analysisEligible,false);
assert.throws(()=>applyRegularCloseSnapshot(legacy,{...snapshot,quotes:{...snapshot.quotes,A:{...snapshot.quotes.A,venue:'x'}}},digest,now),/QUOTE/);
assert.throws(()=>applyRegularCloseSnapshot(legacy,{...snapshot,referenceQuotes:{A:snapshot.referenceQuotes.B}},digest,now),/REFERENCE/);
assert.throws(()=>applyRegularCloseSnapshot(legacy,{...snapshot,exceptions:{B:'PRIMARY_PROVIDER_ERROR'}},digest,now),/PROVIDER/);
assert.equal(joined.rows[0].quoteAsOf,'2026-12-02T21:00:00Z');
assert.equal(joined.rows[1].price,0);
assert.equal(joined.rows[1].analysisEligible,false);
assert.equal(joined.rows[1].regularCloseStatus,'PRIMARY_CLOSE_NOT_OBSERVED');
assert.equal(legacy[0].price,8);
assert.equal(regularCloseEvidenceValid(joined.evidence,now),true);
assert.equal(regularCloseEvidenceValid(joined.evidence,validUntil),false);
assert.throws(()=>applyRegularCloseSnapshot(legacy,snapshot,digest,validUntil),/WINDOW/);
assert.throws(()=>applyRegularCloseSnapshot(legacy,{...snapshot,observedAt:'2026-12-02T21:02:00Z'},digest,now),/WINDOW/);
assert.throws(()=>applyRegularCloseSnapshot(legacy,{...snapshot,quotes:{...snapshot.quotes,A:{...snapshot.quotes.A,session:'2026-12-01'}}},digest,now),/QUOTE/);
assert.throws(()=>applyRegularCloseSnapshot(legacy,{...snapshot,exceptions:{}},digest,now),/SCOPE/);
assert.throws(()=>applyRegularCloseSnapshot(legacy,{...snapshot,quotes:{},exceptions:Object.fromEntries(legacy.map(x=>[x.symbol,'PRIMARY_CLOSE_NOT_OBSERVED']))},digest,now),/NO_PRICES/);
const marginal={...snapshot,quotes:{...snapshot.quotes},exceptions:{...snapshot.exceptions,Z0:'PRIMARY_CLOSE_NOT_OBSERVED'}};
delete marginal.quotes.Z0;
assert.throws(()=>applyRegularCloseSnapshot(legacy,marginal,digest,now),/COVERAGE_HOLD/);
assert.match(fs.readFileSync(new URL('../components/UniverseGathering.tsx',import.meta.url),'utf8'),/const quoteResult = applyRegularCloseSnapshot/);
assert.match(fs.readFileSync(new URL('../components/PreliminaryFilter.tsx',import.meta.url),'utf8'),/regularCloseEvidenceValid\(/);
console.log('Stage 0 regular close: guards and integration checks PASS');

// Optional archived real artifact: prove the new receipt participates in Stage 0 hash validation.
if (process.argv[2]) {
 const {buildStage0Artifact,validateStage0ArtifactForStage1} = await import('../services/stage0SourceEvidenceContract.mjs');
 const archive=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
 const m=archive.manifest;
 const legacyValidation=await validateStage0ArtifactForStage1(archive);
 assert.equal(legacyValidation.valid,true);
 assert.equal(regularCloseEvidenceValid(m.regularCloseEvidence,now),false);
 const synthetic={...snapshot, universeCount:archive.universe.length, exceptions:{},referenceQuotes:{},
   quotes:Object.fromEntries(archive.universe.map(r=>[r.symbol,{...mark,session:expected,close:10,previousClose:null,volume:300}]))};
 const overlay=applyRegularCloseSnapshot(archive.universe,synthetic,digest,now);
 const eligible=overlay.rows.filter(r=>r.analysisEligible===true);
 const artifact=await buildStage0Artifact({
   generatedAt:now,sourceFiles:m.sourceFiles,financialLineageContract:m.financialLineageContract,
   universe:overlay.rows,eligibleUniverse:eligible,monitoringUniverse:overlay.rows.filter(r=>r.analysisEligible!==true),
   regularCloseEvidence:overlay.evidence
 });
 assert.equal((await validateStage0ArtifactForStage1(artifact)).valid,true);
 artifact.manifest.regularCloseEvidence.contentSha256='b'.repeat(64);
 assert.equal((await validateStage0ArtifactForStage1(artifact)).valid,false);
 console.log('Archived Stage 0 source with synthetic exact-session overlay and receipt tampering: PASS');
}

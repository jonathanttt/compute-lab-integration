import {route} from './routing.mjs';
import {execute} from './execution.mjs';

export const defaults={requiredGiB:20, nearGiB:12, farGiB:16, net:"normal",
  queueMs:180, farMbps:200, requestMB:2, foreground:false, plugged:true,
  failWarm:false, providerFault:"ok"};
export const presets={
  split:{}, remote:{requiredGiB:10}, jitter:{requiredGiB:10,net:"jitter"},
  interrupted:{foreground:true}, down:{net:"outage"}, warm:{failWarm:true},
  mismatch:{providerFault:"wrong"}, migrate:{requiredGiB:10,queueMs:0,farMbps:320},
};
export function hostBudget(snapshot) {
  if (snapshot?.schema!=="compute-lab.host.v1" || snapshot.ready!==true ||
    snapshot.issue!==null || !Number.isSafeInteger(snapshot.freeMiB) ||
    !Number.isSafeInteger(snapshot.totalMiB) || snapshot.freeMiB>snapshot.totalMiB ||
    typeof snapshot.capturedAt!=="string" || !Number.isFinite(Date.parse(snapshot.capturedAt)) ||
    new Date(snapshot.capturedAt).toISOString()!==snapshot.capturedAt) {
    const code=typeof snapshot?.issue==="string" && /^WINDOWS_CODE_\d{1,3}$/.test(snapshot.issue)?snapshot.issue:"HOST_NOT_READY";
    throw Error(code);
  }
  const budget=Math.floor(snapshot.freeMiB/1024)-2;
  if (budget<1) throw Error("INSUFFICIENT_FREE_MEMORY");
  return Math.min(32,budget);
}
export function probeRows(report) {
  if (report?.schema!=="compute-lab.probes.v1" || !["loopback","lan"].includes(report.source) ||
    !Array.isArray(report.probes) || report.probes.length<18 || report.probes.length>200 ||
    report.probes.some(row=>["ethernet","wifi","relay"].some(k=>
      row?.[k]!==null && (!Number.isFinite(row?.[k])||row[k]<0||row[k]>160))))
    throw Error("INVALID_PROBES");
  // Run input validation before adopting a trace in the browser.
  route({probes:report.probes});
  return report.probes.map(({ethernet,wifi,relay})=>({ethernet,wifi,relay}));
}
export function runLab(settings={}, {near,far,trace}={}) {
  const input={...defaults,...settings};
  if (near!==undefined) input.nearGiB=hostBudget(near);
  if (far!==undefined) input.farGiB=hostBudget(far);
  if (trace!==undefined) input.probes=probeRows(trace);
  if (typeof input.failWarm!=="boolean") throw Error("INVALID_WARM_FLAG");
  const routing=route(input);
  const execution=execute(input,routing);
  return {simulation:true,inputs:{rtt:trace?.source??routing.source,near:near?"snapshot":"manual",far:far?"snapshot":"manual"},
    routing,execution};
}

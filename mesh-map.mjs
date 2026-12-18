// Local vector symbols. Vertices keep their own location at each zoom level.
const artwork={
  laptop:'M5 5h14v11H5zM2 19h20l-3-3H5z',
  pc:'M3 4h18v12H3zM12 16v4m-5 0h10',
  server:'M4 3h16v7H4zM4 14h16v7H4zM7 6.5h1m-1 11h1',
  gpu:'M2 5h20v13H2zM6 18v2h8v-2M6 11.5a3 3 0 1 0 6 0 3 3 0 1 0-6 0M16 9h2m-2 5h2',
  cloud:'M7 18a5 5 0 1 1 .4-10 6 6 0 0 1 11.1 2A4 4 0 0 1 18 18Z',
  R:'M2 14h20v6H2zM5 17h1m3 0h1m2-3V9M8 8q4-4 8 0M5 5q7-7 14 0',
  S:'M2 7h20v10H2zM6 11v2m4-2v2m4-2v2m4-2v2',
  P:'M2 7q10-8 20 0M5 11q7-6 14 0M8 15q4-4 8 0M11.5 19a.5.5 0 1 0 1 0 .5.5 0 1 0-1 0'
};
export function icon(id){
  const name=id.length>1?id[0]:["laptop","pc","gpu","laptop","server","gpu","pc","cloud"][(id.charCodeAt(0)-65)%8];
  return '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="'+artwork[name]+'"/></svg>';
}
export function moveMarker(marker,paths,segment,fraction){
  const entry=paths.get(segment.id);
  if(!entry)return;
  const t=entry.from===segment.from?fraction:1-fraction;
  const p=entry.line.getPointAtLength(entry.length*t);
  marker.setAttribute("cx",p.x);marker.setAttribute("cy",p.y);
}
export function atTime(stamp,job,paths,marker){
  const s=job.segments.find(s=>stamp>=s.departMs&&stamp<s.arriveMs);
  marker.setAttribute("visibility",s?"visible":"hidden");
  if(s){
    marker.setAttribute("fill",s.reply?"#ffce81":"#81c6ff");
    moveMarker(marker,paths,s,(stamp-s.departMs)/(s.arriveMs-s.departMs));
  }
}

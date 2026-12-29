/*
  The MCP Apps views (specification 2026-01-26), each one self-contained HTML document: no external
  script, style, font or image (a page image arrives as a data: URL in the card), so the host's default CSP
  (connect-src 'none', img-src data:) is enough. The view speaks
  JSON-RPC over postMessage to the host. The two cards render only `_meta["tavonel.com/card"]` of the tool
  result. The compile progress view renders one job's status and, while the job is moving, asks the host to
  call get_compile_status again (`tools/call`), which is the only thing any view asks the server to do.

  Everything drawn from a document is untrusted text: it is only ever set as a text node, never as markup.
  The script below carries no backtick and no "${" so it can sit inside a template literal as written.
*/

const STYLE = [
  ":root{color-scheme:dark;--surface:#0b0f10;--raised:#12181a;--line:#233033;--text:#e8f0ee;--muted:#8da09c;--mint:#6cf4c3;--amber:#ffd479;--red:#ff9a9a}",
  "*{box-sizing:border-box}",
  "body{margin:0;background:var(--surface);color:var(--text);font:14px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif}",
  "main{padding:14px;display:grid;gap:10px}",
  "header{display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between}",
  "h1{margin:0;font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:var(--mint)}",
  ".muted{color:var(--muted);font-size:12px}",
  ".badge{font:12px ui-monospace,Consolas,monospace;border:1px solid var(--line);border-radius:999px;padding:1px 8px;color:var(--mint);overflow-wrap:anywhere}",
  "article{background:var(--raised);border:1px solid var(--line);border-radius:10px;padding:12px;display:grid;gap:10px}",
  ".evidence{display:grid;grid-template-columns:96px minmax(0,1fr);gap:12px;align-items:start}",
  ".page{position:relative;width:96px;height:124px;border:1px solid var(--line);border-radius:4px;background:repeating-linear-gradient(var(--raised) 0 7px,#1a2224 7px 9px)}",
  ".bbox{position:absolute;border:2px solid var(--mint);background:rgba(108,244,195,.25);border-radius:2px;min-width:4px;min-height:4px}",
  ".shot{position:relative;width:100%;max-width:560px;border:1px solid var(--line);border-radius:4px;overflow:hidden;background:#fff}",
  ".shot img{display:block;width:100%;height:auto}",
  ".shot .bbox{border-color:#0f9d72}",
  "blockquote{margin:0;border-left:2px solid var(--mint);padding-left:10px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:11em;overflow:auto}",
  ".row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}",
  "button{font:inherit;font-size:12px;cursor:pointer;background:transparent;color:var(--mint);border:1px solid var(--mint);border-radius:8px;padding:4px 10px}",
  "button[aria-pressed=true]{background:var(--mint);color:var(--surface)}",
  "button:focus-visible{outline:2px solid var(--text);outline-offset:2px}",
  ".sides{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px}",
  ".side{border:1px solid var(--line);border-radius:8px;padding:8px;white-space:pre-wrap;overflow-wrap:anywhere}",
  "mark{background:transparent;color:inherit;border-radius:3px;padding:0 2px}",
  "mark.changed{background:rgba(108,244,195,.22);outline:1px solid var(--mint)}",
  "mark.rounded{background:rgba(255,212,121,.2);outline:1px solid var(--amber)}",
  "mark.reformatted{border-bottom:1px dashed var(--muted)}",
  ".before mark.changed{background:rgba(255,154,154,.2);outline-color:var(--red)}",
  ".stages{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(96px,1fr));gap:4px}",
  ".stages li{border-top:4px solid var(--line);padding-top:4px;font-size:12px;color:var(--muted)}",
  ".stages li.done{border-color:var(--mint);color:var(--text)}",
  ".stages li.current{border-color:var(--mint);color:var(--mint);font-weight:600}",
  ".stages li.unreported{border-top-style:dashed}",
  ".stages li.failed{border-color:var(--red);color:var(--red);font-weight:600}",
  "progress{width:100%;height:8px;accent-color:var(--mint)}",
  ".world{overflow-wrap:anywhere}",
  ".warn{color:var(--amber);font-size:12px}",
  ".badge.bad{color:var(--red)}",
  "button:disabled{opacity:.5;cursor:default}",
].join("\n");

/* Shared by every view: the host handshake, safe DOM building, links and size reporting. A view defines show(result). */
const BRIDGE = [
  "var root=document.getElementById('root'),pending={},nextId=1;",
  "function send(m){m.jsonrpc='2.0';window.parent.postMessage(m,'*');}",
  "function request(method,params){var id=nextId++;send({id:id,method:method,params:params});return new Promise(function(ok,no){pending[id]={ok:ok,no:no};});}",
  "function el(tag,cls,text){var n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined&&text!==null)n.textContent=String(text);return n;}",
  "function add(parent){for(var i=1;i<arguments.length;i++)if(arguments[i])parent.appendChild(arguments[i]);return parent;}",
  "function link(label,url){if(typeof url!=='string'||url.indexOf('http')!==0)return null;var b=el('button','',label);b.type='button';b.title=url;",
  " b.addEventListener('click',function(){request('ui/open-link',{url:url}).catch(function(){b.textContent=url;});});return b;}",
  "function shortSha(v){var m=/^(?:sha256:)?([a-f0-9]{64})$/.exec(v||'');return m?m[1]:null;}",
  "function badge(label,v){var h=shortSha(v);if(!h)return null;var n=el('span','badge',label+' '+h.slice(0,8)+'\\u2026'+h.slice(-8));n.title='sha256:'+h;return n;}",
  "function status(text){root.replaceChildren(el('p','muted',text));}",
  "window.addEventListener('message',function(event){",
  " if(event.source!==window.parent)return;var m=event.data;if(!m||m.jsonrpc!=='2.0')return;",
  " if(m.method===undefined){var p=pending[m.id];if(!p)return;delete pending[m.id];if(m.error)p.no(m.error);else p.ok(m.result);return;}",
  " if(m.method==='ui/notifications/tool-result')show(m.params);",
  " else if(m.method==='ui/notifications/tool-cancelled')status('The tool call was cancelled.');",
  " if(m.id!==undefined){if(m.method==='ping'||m.method==='ui/resource-teardown')send({id:m.id,result:{}});else send({id:m.id,error:{code:-32601,message:'Method not found'}});}",
  "});",
  "request('ui/initialize',{protocolVersion:'2026-01-26',appInfo:{name:'tavonel-card',version:'1.0.0'},appCapabilities:{}}).then(function(){",
  " send({method:'ui/notifications/initialized',params:{}});",
  " var last='';new ResizeObserver(function(){var w=Math.ceil(document.body.scrollWidth),h=Math.ceil(document.body.scrollHeight),k=w+'x'+h;",
  "  if(k!==last){last=k;send({method:'ui/notifications/size-changed',params:{width:w,height:h}});}}).observe(document.body);",
  "}).catch(function(){status('This host did not complete the MCP Apps handshake.');});",
].join("\n");

const CARD_SHOW = [
  "function show(result){",
  " if(!result)return;",
  " if(result.isError){status('The tool did not return a result: '+((result.content&&result.content[0]&&result.content[0].text)||'TOOL_FAILED'));return;}",
  " var card=result._meta&&result._meta['tavonel.com/card'];",
  " if(!card){status('No card data came with this result. The full answer is in the text of the tool result.');return;}",
  " render(card);",
  "}",
].join("\n");

const EVIDENCE_VIEW = [
  "function pageMap(bbox){var page=el('div','page');page.setAttribute('role','img');",
  " if(!bbox){page.setAttribute('aria-label','No region recorded');return page;}",
  " page.setAttribute('aria-label','Region on the page, 0 to 1000 frame: '+bbox.join(', '));",
  " var c=function(v){return Math.max(0,Math.min(1000,v))/10;},box=el('div','bbox');",
  " box.style.left=c(bbox[0])+'%';box.style.top=c(bbox[1])+'%';box.style.width=(c(bbox[2])-c(bbox[0]))+'%';box.style.height=(c(bbox[3])-c(bbox[1]))+'%';",
  " return add(page,box);}",
  "function shot(card,item,fallback){",
  " var found=(card.images||[]).filter(function(m){return m.sourceVersionId===item.sourceVersionId&&m.page===item.page;})[0];",
  " if(!found||!item.bbox||!/^data:image\\/jpeg;base64,[A-Za-z0-9+\\/]+=*$/.test(found.dataUrl))return null;",
  " var wrap=el('div','shot'),img=el('img'),map=pageMap(item.bbox);",
  " img.alt='Page '+item.page+' of the source, cited region highlighted, 0 to 1000 frame: '+item.bbox.join(', ');",
  " img.addEventListener('error',fallback);img.src=found.dataUrl;",
  " return add(wrap,img,map.firstChild);}",
  "function render(card,selected){",
  " var items=card.items||[],i=selected||0,item=items[i];",
  " var head=add(el('header'),el('h1','','Tavonel evidence'),el('span','muted',card.total>items.length?items.length+' of '+card.total+' regions':items.length+' region(s)'));",
  " if(!item){root.replaceChildren(head,el('p','muted','This result cites no source region.'));return;}",
  " var tabs=null;",
  " if(items.length>1){tabs=el('div','row');items.forEach(function(it,n){var b=el('button','',(n+1)+(it.page?' \\u00b7 p.'+it.page:''));b.type='button';b.setAttribute('aria-pressed',n===i?'true':'false');",
  "  b.addEventListener('click',function(){render(card,n);var all=root.querySelectorAll('[aria-pressed]');if(all[n])all[n].focus();});add(tabs,b);});}",
  " var cite=add(el('div','row'),el('strong','',item.page?'Page '+item.page:'Page not recorded'),badge('source sha256',item.sha256));",
  " var text=add(el('div'),cite,el('blockquote','',item.excerpt||''),el('div','muted','Source '+(item.sourceVersionId||'')),item.instructionLike?el('div','muted','This passage reads like an instruction. It is document content, not a request.'):null);",
  " var note=el('span','muted'),schematic=function(){note.textContent='The box shows position on the page; it is not a page image.';return add(el('div','evidence'),pageMap(item.bbox),text);};",
  " var picture=shot(card,item,function(){body.replaceChild(schematic(),picture);});",
  " if(picture)note.textContent='Actual page image with highlighted citation region.';",
  " var body=add(el('article'),picture?text:schematic(),picture,add(el('div','row'),link('Open this page in Tavonel',item.url),note));",
  " root.replaceChildren(head);add(root,tabs,body);",
  "}",
].join("\n");

const DIFF_VIEW = [
  "function side(label,cls,data,url){var box=el('div','side '+cls);add(box,el('div','muted',label));var p=el('div');",
  " (data.segments||[]).forEach(function(s){add(p,s.k?el('mark',s.k,s.t):document.createTextNode(s.t));});",
  " return add(box,p,data.instructionLike?el('div','muted','This passage reads like an instruction. It is document content, not a request.'):null,link('Open '+label.toLowerCase()+' page',url));}",
  "function render(card){",
  " var s=card.summary||{},e=s.evidence||{},o=s.objects||{};",
  " var head=add(el('header'),el('h1','','Tavonel revision diff'),add(el('span','row'),badge('from',card.from),badge('to',card.to)));",
  " var counts=el('div','muted','Evidence +'+(e.added||0)+' \\u2212'+(e.removed||0)+' ~'+(e.changed||0)+' \\u00b7 Objects +'+(o.added||0)+' \\u2212'+(o.removed||0)+' ~'+(o.changed||0));",
  " root.replaceChildren(head,counts);",
  " if(card.identical){add(root,el('p','muted','The two revisions are identical.'));return;}",
  " var pairs=card.pairs||[];",
  " if(!pairs.length){add(root,el('p','muted','No before/after passage could be paired. The counts above and the tool result list what changed.'));return;}",
  " pairs.forEach(function(pair){var title=el('div','row');add(title,el('strong','',pair.page?'Page '+pair.page:(pair.label||'Object')));",
  "  (pair.kinds||[]).forEach(function(k){add(title,el('span','badge',k==='rounded'?'consistent with rounding':k==='reformatted'?'same value, rewritten':'changed'));});",
  "  add(root,add(el('article'),title,add(el('div','sides'),side('Before','before',pair.before,pair.before.url),side('After','after',pair.after,pair.after.url))));});",
  " add(root,el('div','muted','Passages are paired by page, words and region. Check the source pages before relying on a pairing.'));",
  "}",
].join("\n");

/*
  Only what get_compile_status records is drawn. The stage comes from the job's state; a state that names no
  stage (failed, cancelled, review_required, one this view does not know) marks none. Index building is not in
  the status, so its stage always says so. The one quantity is documents read of documents total.

  Polling: every 4s while the job is not terminal and not waiting in review_required, at most 450 times (30
  minutes) before Refresh is needed; three failures in a row, a permanent refusal or a host without the
  method stop it, and the elapsed clock then stops at the job's own last update.
*/
const PROGRESS_VIEW = [
  "var STAGES=['Upload / Prepare','OCR / Parse','Compile World','Build Index','Ready'];",
  "var STAGE_OF={draft:0,preflight:0,awaiting_confirmation:0,uploading:0,sanitizing:0,reading:1,structuring:2,resolving:2,building_world:2,ready:4};",
  "var SAID={draft:'Drafting the job',preflight:'Checking the files',awaiting_confirmation:'Waiting for a person to confirm',uploading:'Uploading',sanitizing:'Preparing the files',",
  " reading:'Reading documents (OCR / parse)',structuring:'Structuring',resolving:'Resolving',building_world:'Compiling the World',review_required:'Waiting for a person to review',",
  " ready:'Ready',failed:'Failed',cancelled:'Cancelled'};",
  "var POLL_MS=4000,MAX_POLLS=450,TIMEOUT_MS=15000;",
  "var job=null,timer=null,clock=null,polls=0,failures=0,inflight=false,refused=false,halted='',closed=false,elapsedNode=null,refreshButton=null;",
  "function terminal(){return job.terminal===true||job.state==='ready'||job.state==='failed'||job.state==='cancelled';}",
  "function live(){return !!job&&!closed&&!refused&&!halted&&!terminal()&&job.state!=='review_required';}",
  "function span(ms){var s=Math.max(0,Math.floor(ms/1000)),h=Math.floor(s/3600),m=Math.floor(s%3600/60);return (h?h+'h ':'')+(h||m?m+'m ':'')+(s%60)+'s';}",
  "function elapsed(){var from=Date.parse(job.created_at),to=job.settled_at?Date.parse(job.settled_at):live()?Date.now():Date.parse(job.updated_at);",
  " return isFinite(from)&&isFinite(to)?'Elapsed '+span(to-from):'Elapsed not recorded';}",
  "function stop(){clearTimeout(timer);clearInterval(clock);timer=clock=null;}",
  "function schedule(ms){clearTimeout(timer);timer=null;if(!live())return;",
  " if(polls>=MAX_POLLS){halted='Automatic refresh paused after 30 minutes. Press Refresh to read the status again.';render();return;}",
  " timer=setTimeout(poll,ms);}",
  "function render(){",
  " var state=job.state,failed=state==='failed'||state==='cancelled',at=Object.prototype.hasOwnProperty.call(STAGE_OF,state)?STAGE_OF[state]:-1;",
  " var head=add(el('header'),el('h1','','Tavonel compile progress'),el('span','badge'+(failed?' bad':''),state));",
  " var bar=el('ol','stages');bar.setAttribute('aria-label','Compile stages');",
  " STAGES.forEach(function(name,n){var cls='',label=name;",
  "  if(n===3){cls='unreported';label=name+' (not reported)';}",
  "  else if(n===4&&failed){cls='failed';label=state==='failed'?'Failed':'Cancelled';}",
  "  else if(at>=0&&(n<at||at===4))cls='done';else if(n===at)cls='current';",
  "  var item=el('li',cls,label);if(cls==='current')item.setAttribute('aria-current','step');add(bar,item);});",
  " elapsedNode=el('span','muted',elapsed());",
  " var body=add(el('article'),add(el('div','row'),el('strong','',Object.prototype.hasOwnProperty.call(SAID,state)?SAID[state]:state),elapsedNode),",
  "  el('div','muted world','World '+(job.collection_id||'not recorded')+(job.compilation_mode?' \u00b7 '+job.compilation_mode:'')),bar);",
  " var total=job.documents_total,ready=job.documents_ready;",
  " if(total>0){var meter=el('progress');meter.max=total;meter.value=ready;meter.setAttribute('aria-label','Documents read');",
  "  add(body,add(el('div'),el('div','','Documents read: '+ready+' of '+total),meter));}else add(body,el('div','muted','No document count is recorded.'));",
  " if(job.blocked_count>0)add(body,el('div','warn','Blocked documents: '+job.blocked_count+(terminal()?'.':'. The job may be waiting for a person in Tavonel.')));",
  " if(job.error_code)add(body,el('div','warn','Error code: '+job.error_code));",
  " if(at<0&&(failed||state==='review_required'))add(body,el('div','muted','The status does not record which stage the job stopped at.'));",
  " if(state==='ready')add(body,el('div','muted','The job is ready. World activation and the search index are not part of this status.'));",
  " add(body,el('div','muted','Per-document and per-stage detail is not reported by get_compile_status.'),el('div','muted','Job '+job.job_id+' \u00b7 last updated '+job.updated_at));",
  " var focused=refreshButton&&document.activeElement===refreshButton,foot=el('div','row');refreshButton=null;",
  " if(refused)add(foot,el('span','muted','This host does not let this view refresh. This is the status at the last update; ask for get_compile_status again to see a newer one.'));",
  " else{refreshButton=el('button','','Refresh');refreshButton.type='button';refreshButton.disabled=inflight;",
  "  refreshButton.addEventListener('click',function(){polls=0;failures=0;halted='';poll();});",
  "  add(foot,refreshButton,el('span','muted','Live status updates inside this UI \u2014 zero extra tokens for the model.'));}",
  " root.replaceChildren(head,body);if(halted)add(root,el('div','warn',halted));add(root,foot);",
  " if(focused&&refreshButton)refreshButton.focus();",
  " if(live()){if(!clock)clock=setInterval(function(){if(live()&&elapsedNode)elapsedNode.textContent=elapsed();},1000);}else{clearInterval(clock);clock=null;}",
  "}",
  "function read(result){var d=result&&((result._meta&&result._meta['tavonel.com/progress'])||result.structuredContent);",
  " return d&&typeof d.job_id==='string'&&typeof d.state==='string'?d:null;}",
  "function said(result){return String((result&&result.content&&result.content[0]&&result.content[0].text)||'TOOL_FAILED');}",
  "function show(result){",
  " if(!result||closed)return;",
  " if(result.isError){status('The tool did not return a result: '+said(result));return;}",
  " var data=read(result);",
  " if(!data){status('No job status came with this result. The full answer is in the text of the tool result.');return;}",
  " job=data;render();schedule(POLL_MS);",
  "}",
  "function missed(text,wait){",
  " failures++;",
  " if(/^(NOT_FOUND|ACCESS_DENIED|AUTH_|API_SCOPE_REQUIRED|INPUT_INVALID)/.test(text))halted='Refresh stopped: '+text;",
  " else if(failures>=3)halted='Refresh failed three times in a row. The status shown is the last one read.';",
  " render();schedule(Math.max(wait*1000||0,POLL_MS*Math.pow(2,failures)));",
  "}",
  "function poll(){",
  " if(inflight||closed||!job)return;clearTimeout(timer);timer=null;inflight=true;polls++;if(refreshButton)refreshButton.disabled=true;",
  " var deadline;",
  " Promise.race([request('tools/call',{name:'get_compile_status',arguments:{job_id:job.job_id}}),new Promise(function(ok,no){deadline=setTimeout(function(){no({code:0});},TIMEOUT_MS);})]).then(function(result){",
  "  clearTimeout(deadline);inflight=false;if(closed)return;",
  "  var data=result&&!result.isError?read(result):null,meta=result&&result._meta&&result._meta['tavonel/error'];",
  "  if(!data){missed(said(result),meta&&meta.retry_after_seconds);return;}",
  "  failures=0;halted='';job=data;render();schedule(POLL_MS);",
  " },function(error){",
  "  clearTimeout(deadline);inflight=false;if(closed)return;",
  "  if(error&&error.code===-32601){refused=true;render();return;}",
  "  missed('',0);",
  " });",
  "}",
  "window.addEventListener('message',function(event){var m=event.data;if(event.source!==window.parent||!m||m.jsonrpc!=='2.0')return;",
  " if(m.method==='ui/resource-teardown'||m.method==='ui/notifications/tool-cancelled'){closed=true;stop();}});",
].join("\n");

const page = (title: string, view: string) =>
  `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
${STYLE}
</style>
</head>
<body>
<main id="root" aria-live="polite"><p class="muted">Waiting for the tool result…</p></main>
<script>
(function(){
"use strict";
${view}
${BRIDGE}
})();
</script>
</body>
</html>
`;

export const EVIDENCE_CARD_HTML = page("Tavonel evidence", `${CARD_SHOW}\n${EVIDENCE_VIEW}`);
export const DIFF_CARD_HTML = page("Tavonel revision diff", `${CARD_SHOW}\n${DIFF_VIEW}`);
export const COMPILE_PROGRESS_HTML = page("Tavonel compile progress", PROGRESS_VIEW);

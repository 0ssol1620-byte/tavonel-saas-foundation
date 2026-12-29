/*
  The two MCP Apps views (specification 2026-01-26), each one self-contained HTML document: no external
  script, style, font or image (a page image arrives as a data: URL in the card), so the host's default CSP
  (connect-src 'none', img-src data:) is enough. The view speaks
  JSON-RPC over postMessage to the host and renders only `_meta["tavonel.com/card"]` of the tool result.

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
].join("\n");

/* Shared by both views: the host handshake, safe DOM building, links and size reporting. */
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
  "function show(result){",
  " if(!result)return;",
  " if(result.isError){status('The tool did not return a result: '+((result.content&&result.content[0]&&result.content[0].text)||'TOOL_FAILED'));return;}",
  " var card=result._meta&&result._meta['tavonel.com/card'];",
  " if(!card){status('No card data came with this result. The full answer is in the text of the tool result.');return;}",
  " render(card);",
  "}",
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

export const EVIDENCE_CARD_HTML = page("Tavonel evidence", EVIDENCE_VIEW);
export const DIFF_CARD_HTML = page("Tavonel revision diff", DIFF_VIEW);

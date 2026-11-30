import { starWorkspaceCss } from './star-workspace.css.ts';
import { isStarAccessError } from './star-data-refresh.ts';

export interface StarRecord {
  id: string; t?: string; ts?: string; time?: string; region?: string; text?: string; gist?: string;
  level?: string; kind?: string; sourceCategory?: string; sourcePath?: string; sourceStatus?: string;
  provenanceStatus?: string; provenanceNote?: string; state?: string; status?: string; version?: unknown;
  expectedVersion?: unknown; legacyArchive?: boolean; visualOnly?: boolean; displayRedacted?: boolean;
  redactedFields?: string[]; feeling?: string; thought?: string; mood?: string; laili?: string;
  depth?: number; emotion?: number; fade?: number; linkCount?: number; pointers?: string[];
  moodAfter?: {mood?:string;by?:string;reason?:string;ts?:string} | null;
  src?: {file?: string; line?: number; chat?: string; speaker?: string; senderName?: string; senderId?: string} | null;
  srcLine?: {raw?: string} | null;
}
interface Snapshot { scope?: string; realmRef?: string; snapshotAt?: string }
interface MemoryPage extends Snapshot {items: StarRecord[]; total: number; all: number; regions: Record<string, number>}
interface WorkspaceOptions {
  read(path: string): Promise<any>;
  onSelect(id: string, region: string): void;
  onRevoke(reason: string): void;
  onFilter?(): void;
}
const regions: Record<string,string>={episode:'经历',relation:'关系',preference:'偏好',promise:'约定',constraint:'约束',fact:'事实',original:'原文',history:'历史',experience:'经验',task:'进展',knowledge:'知识',self:'自身',unknown:'未分类'};
const states: Record<string,string>={active:'现行',pending:'候选',paused:'已暂停',completed:'已完成',cancelled:'已取消',superseded:'已取代',retracted:'已撤回',invalid:'已失效',void:'已作废',deleted:'已删除',archived:'历史归档'};
const terminal=new Set(['completed','cancelled','superseded','retracted','invalid','void','deleted','archived']);
const sourceKinds: Record<string,string>={history:'历史资料',original:'原文账本',experience:'派生经验','legacy-visual-archive':'旧识海档案'};
const text=(value: unknown): string=>value==null?'':String(value);
const formatTime=(value: unknown): string=>{const raw=text(value);return raw&&Number.isFinite(Date.parse(raw))?new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date(raw)):'时间未知';};
const sourceLabel=(row: StarRecord): string=>row.legacyArchive||row.visualOnly?'旧档 · 原文未核':row.provenanceStatus==='verified-source'?'来源已核':row.sourceStatus==='current'?'来源当前有效':'来源状态未知';
const recordState=(row: StarRecord): string=>text(row.state||row.status);
const displayBody=(row:StarRecord):string=>{const hidden=new Set(row.redactedFields??(row.displayRedacted?['gist','feeling','thought']:[]));if(hidden.has('text'))return '正文已遮蔽';if(row.text)return row.text;return hidden.has('gist')?'摘要已遮蔽':row.gist||'正文未知';};

/** Read-only shell, bounded index and independent details for the actual 3D map. */
export function mountStarWorkspace(root: HTMLElement, options: WorkspaceOptions) {
  const doc=root.ownerDocument;
  const node=<K extends keyof HTMLElementTagNameMap>(tag:K, cls='', value='', id=''):HTMLElementTagNameMap[K]=>{const e=doc.createElement(tag);if(cls)e.className=cls;if(value)e.textContent=value;if(id)e.id=id;return e;};
  const control=(label:string,id=''):HTMLButtonElement=>{const b=node('button','fb-sea-control',label,id);b.type='button';return b;};
  const sectionHead=(title:string,subtitle:string):HTMLElement=>{const h=node('div','fb-sea-section-head');h.append(node('h2','',title),node('small','',subtitle));return h;};
  root.className='fb-sea';root.dataset.pane='map';
  const style=node('style');style.textContent=starWorkspaceCss;
  const header=node('header','fb-sea-head'),brand=node('div','fb-sea-brand'),mark=node('span','fb-sea-mark','◌');mark.setAttribute('aria-hidden','true');
  const brandCopy=node('div');brandCopy.append(node('h1','','记忆星图'),node('div','fb-sea-eyebrow','MEMORY OBSERVATORY'));brand.append(mark,brandCopy);
  const fresh=node('div','fb-sea-status','正在连接本机记忆…','ft-fresh');fresh.setAttribute('role','status');fresh.setAttribute('aria-live','polite');
  const actions=node('div','fb-sea-actions'),reload=control('刷新','ft-reload');actions.append(reload);header.append(brand,fresh,actions);
  const summary=node('div','fb-sea-counts');
  const metrics=new Map<string,HTMLElement>();
  for(const [id,label]of [['ft-total','全部记录'],['ft-shown','当前显示'],['ft-limit','采样上限']]){const box=node('div','fb-sea-metric'),value=node('strong','','—',id),labelNode=node('span','',label,id==='ft-total'?'ft-total-label':'');metrics.set(id,value);if(id==='ft-total')metrics.set('ft-total-label',labelNode);box.append(value,labelNode);summary.append(box);}
  const verified=node('div','fb-sea-verified','识海来源核验状态未知','ft-verified');summary.append(verified);
  const mobile=node('nav','fb-sea-mobile-nav');mobile.setAttribute('aria-label','星图工作区');const paneButtons=new Map<string,HTMLButtonElement>();
  const filterRegion=node('section','fb-sea-filterbar','','ft-filters');filterRegion.setAttribute('aria-label','星图检索与筛选');
  const bottom=node('div','fb-sea-bottom','','ft-bottom'),index=node('aside','fb-sea-index'),view=node('section','fb-sea-stage'),side=node('aside','fb-sea-inspector');
  index.setAttribute('aria-label','记忆索引');side.setAttribute('aria-label','记忆详情与来源');view.setAttribute('aria-label','真实三维记忆星图');
  const showPane=(pane:string,focus=false):void=>{root.dataset.pane=pane;for(const [key,b]of paneButtons)b.setAttribute('aria-pressed',String(key===pane));if(focus)(pane==='index'?search:pane==='detail'?detail:rendererFocus).focus();};
  const rendererFocus=node('div');rendererFocus.tabIndex=-1;
  for(const [key,label]of [['index','索引'],['map','星图'],['detail','详情']]){const b=control(label);b.setAttribute('aria-controls',key==='index'?'ft-index':key==='detail'?'ft-inspector':'ft-stage');b.setAttribute('aria-pressed',String(key==='map'));b.addEventListener('click',()=>showPane(key,true));mobile.append(b);paneButtons.set(key,b);}
  index.id='ft-index';view.id='ft-stage';side.id='ft-inspector';
  index.append(sectionHead('记忆索引','INDEX'));
  const searchForm=node('form','fb-sea-search'),search=node('input','fb-sea-input','','ft-q');search.type='search';search.maxLength=180;search.placeholder='检索正文、关键词…';search.setAttribute('aria-label','检索记忆正文');const submit=control('检索');submit.type='submit';searchForm.append(search,submit);
  const filters=node('div','fb-sea-filters');
  const select=(title:string,id:string,values:Array<[string,string]>):HTMLSelectElement=>{const label=node('label','fb-sea-label',title),s=node('select','fb-sea-input','',id);for(const [value,labelText]of values){const o=node('option','',labelText);o.value=value;s.append(o);}s.value=values[0][0];label.append(s);filters.append(label);return s;};
  const kind=select('来源类型','ft-source-kind',[['all','全部来源'],['original','原文账本'],['experience','派生经验'],['history','历史资料']]);
  const dayLabel=node('label','fb-sea-label','记录日期'),day=node('input','fb-sea-input','','ft-day');day.type='date';dayLabel.append(day);filters.append(dayLabel);
  const trust=select('本页来源状态','ft-trust',[['all','全部状态'],['verified','来源已核'],['legacy','未核旧档'],['unknown','状态未知']]);
  const lifecycle=select('本页生命周期','ft-lifecycle',[['all','全部状态'],['active','现行'],['pending','候选'],['paused','已暂停'],['terminal','历史 / 终态'],['unknown','状态未知']]);
  const filterNote=node('p','fb-sea-filter-note','日期与来源类型在授权查询内筛选；状态筛选只作用于当前页。');
  const chips=node('div','fb-sea-chips','','ft-chips'),listState=node('p','fb-sea-list-state','正在读取索引…','ft-list-state');listState.setAttribute('role','status');
  const list=node('div','fb-sea-list','','ft-list');list.setAttribute('role','list');list.setAttribute('aria-label','记忆结果');
  const pagination=node('div','fb-sea-pagination','','ft-more'),prev=control('上一页','ft-prev'),next=control('下一页','ft-next'),pageCount=node('span','','','ft-mem-count');pagination.append(prev,pageCount,next);
  const idForm=node('form','fb-sea-idlookup'),idInput=node('input','fb-sea-input','','ft-entry-id');idInput.placeholder='粘贴完整记忆 ID';idInput.setAttribute('aria-label','按完整记忆ID读取详情');idInput.maxLength=180;const locate=control('打开 ID');locate.type='submit';idForm.append(idInput,locate);
  filterRegion.append(searchForm,filters,filterNote,chips);
  index.append(listState,list,pagination,idForm,node('div','fb-sea-readonly','只读浏览 · 打开详情不会强化记忆或恢复历史状态。'));
  const stageTop=node('div','fb-sea-stage-top');stageTop.append(node('h2','','识海'),node('p','','感受向内沉淀，经历在外圈相连'));
  const stageBottom=node('div','fb-sea-stage-bottom'),buttons=node('div','fb-sea-stage-commands','','ft-btns'),stageNote=node('div','fb-sea-stage-note','拖动旋转 · 滚轮缩放 · 点星查看 · Esc 返回。背景星云为装饰，不计入记忆。');stageBottom.append(buttons,stageNote);
  const stageState=node('div','fb-sea-stage-empty','','ft-stage-state');stageState.append(node('strong','','正在读取星图'),node('span','','所有数量以本机接口为准'));view.append(rendererFocus,stageTop,stageBottom,stageState);
  const tabs=node('div','fb-sea-inspector-tabs');tabs.setAttribute('role','tablist');tabs.setAttribute('aria-label','记忆检查器');
  const detail=node('article','fb-sea-detail','','ft-panel');detail.tabIndex=-1;const echo=node('section','','','ft-echo'),sources=node('section','','','ft-sources');
  const rightTabs=new Map<string,HTMLButtonElement>(),panels=new Map([['detail',detail],['echo',echo],['sources',sources]]);
  const showTab=(key:string):void=>{for(const [name,p]of panels)p.hidden=name!==key;for(const [name,b]of rightTabs){b.setAttribute('aria-selected',String(name===key));b.tabIndex=name===key?0:-1;}};
  for(const [key,label]of [['detail','记忆详情'],['echo','每日回声'],['sources','来源 / 治理']]){const b=node('button','fb-sea-tab',label);b.type='button';b.id='ft-tab-'+key;b.setAttribute('role','tab');b.setAttribute('aria-controls',panels.get(key)!.id);b.addEventListener('click',()=>showTab(key));b.addEventListener('keydown',event=>{const keys=[...rightTabs.keys()],i=keys.indexOf(key);if(event.key==='ArrowRight'||event.key==='ArrowLeft'){event.preventDefault();const to=keys[(i+(event.key==='ArrowRight'?1:keys.length-1))%keys.length];showTab(to);rightTabs.get(to)?.focus();}});rightTabs.set(key,b);tabs.append(b);}
  for(const [key,p]of panels){p.setAttribute('role','tabpanel');p.setAttribute('aria-labelledby','ft-tab-'+key);}
  const crumb=node('p','fb-sea-list-state','全景','ft-crumb'),stats=node('div','','','ft-stat'),caliber=node('p','fb-sea-filter-note','','ft-caliber'),bars=node('div','','','ft-bars'),legend=node('div','','','ft-legend'),selfcheck=node('p','fb-sea-filter-note','','ft-selfcheck');
  sources.append(sectionHead('来源与状态','PROVENANCE'),stats,caliber,bars,legend);
  const governance=node('section','fb-sea-governance');governance.append(node('h3','','治理信息 · 只读'),node('p','','偏好、约定和历史记录的当前状态以来源接口为准。未提供状态时显示“未知”。'),node('p','','当前接口未开放候选确认、更正、忽略或暂停操作。这些操作需要受信宿主身份、当前版本与幂等回执；浏览器文字不能授予权限。'));sources.append(governance,selfcheck);
  const disclosures=node('details','fb-sea-disclosure'),disclosureHead=node('summary','','星图图例与说明'),runtimeHost=node('div','fb-sea-disclosure-body','','ft-runtime-host');disclosures.append(disclosureHead,runtimeHost);
  side.append(sectionHead('记忆详情','INSPECTOR'),tabs,crumb,detail,echo,sources,disclosures);bottom.append(index,side);root.replaceChildren(style,header,filterRegion,summary,mobile,view,bottom);showTab('detail');
  detail.append(node('div','fb-sea-empty','从左侧索引或星图选择一条记忆。详情按稳定 ID 独立读取，不受当前列表页限制。'));
  let disposed=false,listRequest=0,detailRequest=0,selected='',region='',offset=0,total=0,allTotal=0,lastRead='',realm='',hasSnapshot=false,available=false,pageRows:StarRecord[]=[],regionCounts:Record<string,number>={};
  const pageSize=60;
  const query=():URLSearchParams=>{const q=new URLSearchParams();if(search.value.trim())q.set('q',search.value.trim());if(region)q.set('region',region);if(kind.value!=='all')q.set('kind',kind.value);if(day.value)q.set('day',day.value);return q;};
  const clearPrivate=(reason:string):void=>{listRequest++;detailRequest++;selected='';region='';offset=0;pageRows=[];total=0;allTotal=0;hasSnapshot=false;available=false;lastRead='';regionCounts={};realm='';list.replaceChildren();detail.replaceChildren(node('div','fb-sea-empty','读取权限或授权域已变化，旧详情已清除。'));echo.replaceChildren();chips.replaceChildren();search.value='';idInput.value='';crumb.textContent='授权状态变化';for(const metric of metrics.values())metric.textContent='未知';verified.textContent='来源核验状态未知';listState.textContent='权限已变化，旧索引已清除。';listState.dataset.tone='error';fresh.textContent='权限或授权域变化 · 旧内容已清除';fresh.dataset.tone='error';for(const p of [stats,bars,legend,caliber,selfcheck])p.replaceChildren();stageState.hidden=false;stageState.textContent='授权状态变化，旧星图已清除。';prev.disabled=next.disabled=true;options.onRevoke(reason);};
  const observeRealm=(value:Snapshot,acceptNew:boolean):boolean=>{const receivedScope=text(value.scope);if(receivedScope&&receivedScope!=='owner'){clearPrivate('STAR_SCOPE_UNAVAILABLE');return false;}const received=text(value.realmRef);if(realm&&received&&received!==realm){clearPrivate('STAR_REALM_CHANGED');if(!acceptNew)return false;}realm=received;return true;};
  const filtered=():StarRecord[]=>pageRows.filter(row=>{const status=recordState(row),verified=row.provenanceStatus==='verified-source',legacy=!!(row.legacyArchive||row.visualOnly);return(trust.value==='all'||trust.value==='verified'&&verified||trust.value==='legacy'&&legacy||trust.value==='unknown'&&!verified&&!legacy)&&(lifecycle.value==='all'||lifecycle.value==='terminal'&&terminal.has(status)||lifecycle.value==='unknown'&&!status||lifecycle.value===status);});
  const paintSelection=():void=>{for(const item of Array.from(list.children))item.setAttribute('aria-pressed',String((item as HTMLElement).dataset.id===selected));};
  const renderEcho=():void=>{echo.replaceChildren(sectionHead('每日回声','CURRENT PAGE'),node('p','fb-sea-filter-note','来自当前索引页的最近 6 条记录，未参与自动召回或新增记忆。'));for(const row of filtered().slice(0,6)){const b=node('button','fb-sea-echo');b.type='button';b.disabled=!available;b.append(node('time','',formatTime(row.t||row.time)),node('p','',displayBody(row)));b.addEventListener('click',()=>open(row.id,text(row.region)));echo.append(b);}if(!pageRows.length)echo.append(node('p','fb-sea-empty','当前页没有可展示的记录。'));};
  const renderList=():void=>{list.replaceChildren();const visible=filtered(),rowActions:HTMLButtonElement[]=[];for(const row of visible){const b=node('button','fb-sea-record');b.type='button';b.dataset.id=row.id;b.disabled=!available;b.setAttribute('role','listitem');b.setAttribute('aria-pressed',String(row.id===selected));const meta=node('div','fb-sea-record-meta');meta.append(node('span','',regions[text(row.region)]||text(row.region)||'未分类'),node('time','',formatTime(row.t||row.time)));const state=recordState(row);if(state)meta.append(node('span','',states[state]||state));b.append(meta,node('div','fb-sea-record-title',displayBody(row)),node('div','fb-sea-record-source',sourceLabel(row)+' · '+(sourceKinds[text(row.sourceCategory)]||text(row.sourceCategory)||'来源类型未知')));b.addEventListener('click',()=>open(row.id,text(row.region)));b.addEventListener('keydown',event=>{const i=rowActions.indexOf(b);if(event.key==='ArrowDown'||event.key==='ArrowUp'||event.key==='Home'||event.key==='End'){event.preventDefault();const nextIndex=event.key==='Home'?0:event.key==='End'?rowActions.length-1:Math.max(0,Math.min(rowActions.length-1,i+(event.key==='ArrowDown'?1:-1)));rowActions[nextIndex]?.focus();}});rowActions.push(b);list.append(b);}if(!visible.length&&available)list.append(node('div','fb-sea-empty',pageRows.length?'本页没有符合状态筛选的记录。':'没有符合条件的记忆。'));pageCount.textContent=total?`${offset+1}–${Math.min(offset+pageSize,total)} / ${total.toLocaleString('zh-CN')}`:'0 条';prev.disabled=!available||offset===0;next.disabled=!available||offset+pageSize>=total;renderEcho();};
  const paintChips=():void=>{chips.replaceChildren();for(const [key,count]of [['',allTotal],...Object.entries(regionCounts)] as Array<[string,number]>){const b=node('button','fb-sea-chip',(key?(regions[key]||key):'全部')+' '+count.toLocaleString('zh-CN'));b.type='button';b.dataset.region=key;b.setAttribute('aria-pressed',String(key===region));b.addEventListener('click',()=>{region=key;options.onFilter?.();return load(true);});chips.append(b);}};
  const unavailable=(error:unknown):void=>{if(isStarAccessError(error)){clearPrivate(text((error as Error)?.message)||'STAR_ACCESS_CHANGED');return;}available=false;detailRequest++;fresh.textContent=hasSnapshot?'暂时无法复验来源 · 显示 '+formatTime(lastRead)+' 的快照':'读取失败 · 尚无可用数据';fresh.dataset.tone='error';listState.textContent=hasSnapshot?'读取失败，保留上次 '+formatTime(lastRead)+' 的快照；当前不可打开详情。':'读取失败，请使用顶部刷新重试。';listState.dataset.tone='error';detail.replaceChildren(node('div','fb-sea-empty','来源暂时无法复验，详情已关闭。'));renderList();};
  async function load(reset=true):Promise<void>{
    if(disposed)return;const request=++listRequest;if(reset)offset=0;const requestedOffset=offset;listState.textContent='正在读取索引…';listState.dataset.tone='';list.setAttribute('aria-busy','true');const q=query();q.set('offset',String(requestedOffset));q.set('limit',String(pageSize));
    try{const value=await options.read('/api/memory?'+q.toString()) as MemoryPage;if(disposed||request!==listRequest)return;if(!value||!Array.isArray(value.items)||!Number.isFinite(value.total)||!Number.isFinite(value.all)||!value.regions)throw Error('STAR_PAGE_INVALID');if(!observeRealm(value,true))return;pageRows=value.items.filter(row=>row&&typeof row.id==='string'&&row.id);total=value.total;allTotal=value.all;regionCounts=value.regions;lastRead=value.snapshotAt||new Date().toISOString();hasSnapshot=true;available=true;listState.textContent='已读取 '+total.toLocaleString('zh-CN')+' 条匹配 · 列表每页最多 '+pageSize+' 条';listState.dataset.tone='';fresh.dataset.tone='';paintChips();renderList();}
    catch(error){if(!disposed&&request===listRequest)unavailable(error);}finally{if(!disposed&&(request===listRequest||!hasSnapshot))list.setAttribute('aria-busy','false');}
  }
  function renderDetail(row:StarRecord):void{
    detail.replaceChildren();const title=node('div','fb-sea-detail-head');title.append(node('h3','',regions[text(row.region)]||text(row.region)||'记忆详情'));const locate=control('定位星图');locate.addEventListener('click',()=>{options.onSelect(row.id,text(row.region));showPane('map');});title.append(locate);detail.append(title);
    const state=recordState(row),badge=node('span','fb-sea-badge',state?(states[state]||state):'生命周期未知');if(terminal.has(state))badge.dataset.tone='terminal';detail.append(badge);const source=node('span','fb-sea-badge',sourceLabel(row));if(row.visualOnly||row.legacyArchive)source.dataset.tone='warning';detail.append(source);
    if(row.visualOnly||row.legacyArchive)detail.append(node('p','fb-sea-callout','旧识海档案 · 仅可视。'+(row.provenanceNote||'原文引用未完全核对，不用于自动召回，不代表可信的主人原话。')));
    if(terminal.has(state))detail.append(node('p','fb-sea-callout','此记录为历史或终态，不能作为当前事实；打开不会恢复或强化它。'));
    if(row.displayRedacted)detail.append(node('p','fb-sea-callout','展示字段已遮蔽；此处不会从旧档案补回已遮蔽内容。'));
    detail.append(node('div','fb-sea-detail-text',displayBody(row)));
    const hidden=new Set(row.redactedFields??(row.displayRedacted?['feeling','thought','gist']:[]));for(const [key,label]of [['feeling','感受'],['thought','念头']]as const)if(row[key]&&!hidden.has(key))detail.append(node('p','fb-sea-filter-note',label+'：'+row[key]));
    const dl=node('dl','fb-sea-detail-meta');const item=(label:string,value:unknown):void=>{dl.append(node('dt','',label),node('dd','',text(value)||'未知'));};
    item('记忆 ID',row.id);item('记录时间',formatTime(row.t||row.time||row.ts));item('来源类型',sourceKinds[text(row.sourceCategory)]||row.sourceCategory);item('来源核验',row.provenanceStatus||row.sourceStatus);item('当前版本',row.version??row.expectedVersion);if(row.mood)item('情绪',row.mood);if(row.kind)item('记忆类型',row.kind);if(row.laili)item('来历',row.laili);if(Number.isFinite(row.depth))item('深度',row.depth);if(Number.isFinite(row.emotion))item('情绪强度',row.emotion);if(Number.isFinite(row.linkCount))item('真实连接',row.linkCount);item('生命周期',state?(states[state]||state):'未知');item('说话人',row.src?.senderName||row.src?.speaker);item('会话',row.src?.chat);item('原文路径',row.sourcePath||row.src?.file);if(row.src?.line)item('原文行号',row.src.line);detail.append(dl);
    if(row.moodAfter)detail.append(node('p','fb-sea-callout','事后情绪补标：'+text(row.moodAfter.mood)+' · '+text(row.moodAfter.by)+' · '+formatTime(row.moodAfter.ts)+(row.moodAfter.reason?' · '+row.moodAfter.reason:'')));if(row.pointers?.length)detail.append(node('p','fb-sea-filter-note','原文指针：'+row.pointers.join('、')));
    if(row.srcLine?.raw)detail.append(node('h3','','接口提供的原文'),node('blockquote','fb-sea-source-quote',row.srcLine.raw));else detail.append(node('p','fb-sea-filter-note','当前接口未提供可核对原文；不以摘要替代原话。'));detail.append(node('p','fb-sea-readonly','纯读取 · 无自动强化、状态恢复或写入。'));
  }
  async function open(id:string,entryRegion=''):Promise<void>{
    if(disposed||hasSnapshot&&!available)return;const safeId=id.trim();if(!safeId||safeId.length>180)return;const request=++detailRequest;selected=safeId;paintSelection();showTab('detail');showPane('detail');crumb.textContent='独立详情 / '+safeId;detail.replaceChildren(node('p','fb-sea-empty','正在复验来源并读取 '+safeId+'…'));options.onSelect(safeId,entryRegion);
    try{const value=await options.read('/api/entry?id='+encodeURIComponent(safeId));if(disposed||request!==detailRequest)return;if(!observeRealm(value,false))return;if(value?.error)throw Error(text(value.error));if(value?.id!==safeId)throw Error('STAR_ENTRY_ID_MISMATCH');renderDetail(value as StarRecord);}
    catch(error){if(disposed||request!==detailRequest)return;if(isStarAccessError(error))unavailable(error);else detail.replaceChildren(node('p','fb-sea-empty','详情读取失败，来源状态未知。请重新打开或刷新。'));}
  }
  const reloadFilters=():Promise<void>=>{options.onFilter?.();return load(true);};
  searchForm.addEventListener('submit',event=>{event.preventDefault();void reloadFilters();});
  for(const s of [kind,day])s.addEventListener('change',()=>void reloadFilters());for(const s of [trust,lifecycle])s.addEventListener('change',renderList);
  prev.addEventListener('click',()=>{offset=Math.max(0,offset-pageSize);return load(false);});next.addEventListener('click',()=>{offset+=pageSize;return load(false);});
  idForm.addEventListener('submit',event=>{event.preventDefault();void open(idInput.value);});
  root.addEventListener('keydown',event=>{root.dataset.keyboard='true';if(event.key==='Escape'&&root.dataset.pane!=='map'){showPane('map');if(doc.defaultView?.matchMedia('(max-width: 960px)').matches??true){event.preventDefault();paneButtons.get('map')?.focus();}}});root.addEventListener('pointerdown',()=>{root.dataset.keyboard='false';});
  return {view,side,index,detail,runtimeHost,reload,el:(id:string):HTMLElement=>{const elements:Record<string,HTMLElement>={'ft-fresh':fresh,'ft-crumb':crumb,'ft-stat':stats,'ft-caliber':caliber,'ft-bars':bars,'ft-legend':legend,'ft-btns':buttons,'ft-panel':detail,'ft-selfcheck':selfcheck};return elements[id];},
    load,open,unavailable,showPane,showTab,query,clear:clearPrivate,
    setRegion(value:string):void{region=value;paintChips();},
    setGraph(value:Snapshot&{memory:{total:number;points:unknown[]};stats:{points:number;archivePoints?:number;verifiedPoints?:number};samplingLimit?:number}):boolean{if(!observeRealm(value,true))return false;metrics.get('ft-total')!.textContent=Number.isFinite(value.memory.total)?value.memory.total.toLocaleString('zh-CN'):'未知';const totalLabel=metrics.get('ft-total-label');if(totalLabel)totalLabel.textContent=query().toString()?'匹配记录':'全部记录';metrics.get('ft-shown')!.textContent=value.memory.points.length.toLocaleString('zh-CN');metrics.get('ft-limit')!.textContent=Number.isFinite(value.samplingLimit)?value.samplingLimit!.toLocaleString('zh-CN'):'未知';const count=value.stats;verified.textContent='识海 '+count.points.toLocaleString('zh-CN')+' · 已核 '+(Number.isFinite(count.verifiedPoints)?count.verifiedPoints!.toLocaleString('zh-CN'):'未知')+' / 旧档 '+(Number.isFinite(count.archivePoints)?count.archivePoints!.toLocaleString('zh-CN'):'未知');stageState.hidden=!!(value.memory.points.length||count.points);if(!stageState.hidden)stageState.textContent='当前授权查询没有可展示的星点。';return true;},
    isAvailable():boolean{return available;},
    healthy(at=''):void{if(available){fresh.textContent='本机只读 · '+formatTime(at||new Date().toISOString())+' 已复验';fresh.dataset.tone='';}},
    dispose():void{disposed=true;listRequest++;detailRequest++;pageRows=[];},
  };
}
